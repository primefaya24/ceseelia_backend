import { Request, Response, Router } from "express";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { getClientIp } from "../../../../layers/core/utils";
import { cleanSignUpSource, SIGN_UP_SOURCE_FIELDS, signUpViewKey } from "../../../../layers/core/sign-up-source";
import { countSignUpView } from "../../../../layers/aws/dynamodb/dynamo-entities/sign-up-source";
import { log } from "../../../../layers/core/logger";

/*
 * POST /user/sign-up-view  { source?, medium?, campaign?, term?, content?, ref? }  (public, no auth)
 * The sign-up form was opened (owner, 2026-12-09): adds one to that source and campaign's count,
 * shown beside sign-ups in Admin › Users. The webapp sends it once per browser tab. Nothing about
 * the person is kept. 10 per IP per hour; past that (or on any error) it answers 204 anyway and
 * counts nothing, since the page has nothing to do with the answer.
 */
export const signUpViewLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 10 });

export default function registerRoute(router: Router): void {
  router.post("/sign-up-view", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      (r) => SIGN_UP_SOURCE_FIELDS.every((f) => r.body[f] === undefined || typeof r.body[f] === "string"),
      () => true,
      executeRouteCore,
      false
    );
  });
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  try {
    if (signUpViewLimit.take(getClientIp(req) ?? "unknown").ok) {
      await countSignUpView(signUpViewKey(cleanSignUpSource(req.body)));
    }
  } catch (e) {
    log.error({ err: e }, "In user/sign-up-view");
  }
  res.status(204).end();
}
