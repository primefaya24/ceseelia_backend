import { Request, Response, Router } from "express";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { resetSignUpViews } from "../../../../layers/aws/dynamodb/dynamo-entities/sign-up-source";
import { clearAdminUsersCache } from "../get-users/index";
import { sendServerError } from "../route-errors";
import { log } from "../../../../layers/core/logger";

/*
 * POST /admin/sign-up-steps/reset  (admins; owner, 2026-12-09) → { deleted, resetAt }
 * Sets the sign-up form views and steps in Admin › Users back to zero, e.g. after testing. Only
 * those counters: sign-ups, stores and payments come from real accounts and are kept.
 */
export default function registerRoute(router: Router): void {
  router.post("/sign-up-steps/reset", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, () => true, () => true, executeRouteCore, true, /* admins only */ true);
  });
}

async function executeRouteCore(_req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  try {
    const resetAt = Date.now();
    const deleted = await resetSignUpViews(resetAt);
    clearAdminUsersCache();
    log.info({ deleted }, "Sign-up steps reset");
    res.send({ deleted, resetAt });
  } catch (e) {
    sendServerError(e, res, "admin/sign-up-steps/reset");
  }
}
