import { Request, Response, Router } from "express";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { getClientIp } from "../../../../layers/core/utils";
import {
  cleanSignUpSource,
  SIGN_UP_EVENTS,
  SIGN_UP_SOURCE_FIELDS,
  SignUpEvent,
  signUpViewKey,
} from "../../../../layers/core/sign-up-source";
import { countSignUpView } from "../../../../layers/aws/dynamodb/dynamo-entities/sign-up-source";
import { log } from "../../../../layers/core/logger";

/*
 * POST /user/sign-up-view  { step?, source?, medium?, campaign?, term?, content?, ref? }  (public)
 * A step on the way to an account (owner, 2026-12-09): `step` is "opened" (the default: the form
 * was opened), "started", "submitted", "error", "codeSent", "confirmed" or "google". Adds one to
 * that step for the source and campaign, shown in Admin › Users. The webapp sends each step once
 * per browser tab. Nothing about the person is kept. 30 per IP per hour (one person sends up to 7);
 * past that (or on any error) it answers 204 anyway and counts nothing.
 */
export const signUpViewLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 30 });

export default function registerRoute(router: Router): void {
  router.post("/sign-up-view", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      (r) =>
        SIGN_UP_SOURCE_FIELDS.every((f) => r.body[f] === undefined || typeof r.body[f] === "string") &&
        (r.body.step === undefined || typeof r.body.step === "string"),
      (r) => r.body.step === undefined || (SIGN_UP_EVENTS as readonly string[]).includes(r.body.step),
      executeRouteCore,
      false
    );
  });
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  try {
    if (signUpViewLimit.take(getClientIp(req) ?? "unknown").ok) {
      await countSignUpView(signUpViewKey(cleanSignUpSource(req.body)), (req.body.step ?? "opened") as SignUpEvent);
    }
  } catch (e) {
    log.error({ err: e }, "In user/sign-up-view");
  }
  res.status(204).end();
}
