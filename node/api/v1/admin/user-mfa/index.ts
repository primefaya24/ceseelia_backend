import { Request, Response, Router } from "express";
import { getAuth, validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { loginHasMfa, turnOffLoginMfa } from "../../../../layers/aws/cognito";
import { fetchUserCognitoItems, getUserInfos } from "../../../../layers/aws/dynamodb/dynamo-entities/user";
import { forgetAdminMfa } from "../../../../layers/core/admin-mfa";
import { isUlid } from "../../../../layers/core/utils";
import { log } from "../../../../layers/core/logger";
import { sendMfaResetEmail } from "../../../../layers/notifications/security-emails";
import { sendServerError } from "../route-errors";

/*
 * Stage AC, Admin › Users › a person:
 *   GET  /admin/user-mfa/:userId        → { state: "on" | "off" | "google" }
 *   POST /admin/user-mfa/:userId/reset  → { reset: true, emailed }
 * Two-step verification of someone's password login ("google" = they have none; Google does its
 * own). Reset is for a lost phone, after checking it's really them: the password alone signs in
 * again, they're emailed, and an admin has to set it up again before the console opens. 409
 * MFA_NOT_ON when there's nothing to reset. Needs cognito-idp:AdminSetUserMFAPreference (iam/).
 */
export default function registerRoute(router: Router): void {
  const check = (r: Request) => isUlid(r.params.userId);
  router.get("/user-mfa/:userId", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, check, () => true, getState, true, /* admins only */ true);
  });
  router.post("/user-mfa/:userId/reset", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, check, () => true, reset, true, /* admins only */ true);
  });
}

/* Their password logins (normally one), and which of those have two-step verification on. */
async function passwordLogins(userId: string): Promise<{ all: string[]; on: string[] }> {
  const rows = (await fetchUserCognitoItems(userId)) as { userCognitoId?: string; userSocialProviderType?: string }[] | undefined;
  const all = (rows ?? []).filter((r) => r.userCognitoId && !r.userSocialProviderType).map((r) => String(r.userCognitoId));
  const has = await Promise.all(all.map((sub) => loginHasMfa(sub)));
  return { all, on: all.filter((_, i) => has[i]) };
}

async function getState(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  try {
    const { all, on } = await passwordLogins(String(req.params.userId));
    res.send({ state: all.length === 0 ? "google" : on.length > 0 ? "on" : "off" });
  } catch (e) {
    sendServerError(e, res, "In admin/user-mfa");
  }
}

async function reset(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  const userId = String(req.params.userId);
  try {
    const { on } = await passwordLogins(userId);
    if (on.length === 0) {
      res.status(409).send({ code: "MFA_NOT_ON", message: "Two-step verification is already off for this person." });
      return;
    }
    for (const sub of on) {
      await turnOffLoginMfa(sub);
      forgetAdminMfa(sub);
    }
    log.info({ userId, by: getAuth(res).cognitoId }, "Two-step verification reset");
    // It's off by now: a failed email is reported, not an error.
    let emailed = false;
    try {
      const to = (await getUserInfos([userId])).get(userId)?.email ?? "";
      emailed = to !== "" && (await sendMfaResetEmail(to));
    } catch (e) {
      log.error({ err: e }, "In admin/user-mfa/reset: email failed");
    }
    res.send({ reset: true, emailed });
  } catch (e) {
    sendServerError(e, res, "In admin/user-mfa/reset");
  }
}
