import { Request, Response, Router } from "express";
import { appConstants } from "../../../../constants";
import { getAuth, validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { cleanSignUpSource, SIGN_UP_SOURCE_FIELDS, SIGN_UP_SOURCE_WINDOW_MS } from "../../../../layers/core/sign-up-source";
import { fetchUserUUID, getMyProfile } from "../../../../layers/aws/dynamodb/dynamo-entities/user";
import { saveSignUpSource } from "../../../../layers/aws/dynamodb/dynamo-entities/sign-up-source";
import { log } from "../../../../layers/core/logger";
import { sendUserLookupError } from "../user-errors";

/*
 * POST /user/sign-up-source  { source?, medium?, campaign?, term?, content?, ref? }  (V.1)
 * The webapp calls it once, right after a new account's first sign-in. An empty body counts the
 * sign-up as "no campaign". → { saved }: false when the account already has a source or is more
 * than 7 days old.
 */
export default function registerRoute(router: Router): void {
  router.post("/sign-up-source", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      (r) =>
        typeof r.body === "object" &&
        r.body !== null &&
        SIGN_UP_SOURCE_FIELDS.every((f) => r.body[f] === undefined || typeof r.body[f] === "string"),
      () => true,
      executeRouteCore
    );
  });
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  try {
    const now = Date.now();
    const userId: string = await fetchUserUUID(getAuth(res).cognitoId);
    const createdAt = Number((await getMyProfile(userId)).info?.userCreatedAt);
    const isNew = createdAt > now - SIGN_UP_SOURCE_WINDOW_MS;
    res.send({ saved: isNew && (await saveSignUpSource(userId, cleanSignUpSource(req.body), now)) });
  } catch (e) {
    if (sendUserLookupError(e, res)) return;
    log.error({ err: e }, "In user/sign-up-source");
    res
      .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
      .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
  }
}
