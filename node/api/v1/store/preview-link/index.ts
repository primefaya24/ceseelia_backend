import { Request, Response, Router } from "express";
import { appConstants } from "../../../../constants";
import { storeMember, validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { log } from "../../../../layers/core/logger";
import { storeUrl } from "../../../../layers/core/store-url";
import { getStoreOverviewRow } from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import {
  getPublicStoreSettings,
  StoreNotLiveError,
  StoreRecordNotFoundError,
  StoreUnavailableError,
} from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { openPreviewLink } from "../../../../layers/aws/dynamodb/dynamo-entities/store-preview";

/*
 * POST /store/preview-link { storeId, renew? } (store members, Stage AD)
 * → { url, expiresAt }: the private link to try a store that isn't live, for 24 hours. The same
 * link until it ends; `renew: true` replaces it. The token is after `#`, so it's never sent to a
 * web server or kept in its logs. See `layers/core/http/store-preview`.
 * 409 ALREADY_LIVE (its address just works) / STORE_SUSPENDED · 404 STORE_NOT_FOUND ·
 * 20 new links per store per hour → 429.
 */
export const renewLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 20 });

export default function registerRoute(router: Router): void {
  router.post("/preview-link", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      (req) => req.body.renew === undefined || typeof req.body.renew === "boolean",
      () => true,
      executeRouteCore,
      true,
      storeMember((req) => req.body.storeId)
    );
  });
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  const storeId = String(req.body.storeId);
  const conflict = (code: string, message: string) => void res.status(appConstants.HTTP_STATUS_CODE_CONFLICT).send({ code, message });
  try {
    try {
      await getPublicStoreSettings(storeId);
      return conflict("ALREADY_LIVE", "This store is live: open its address.");
    } catch (e) {
      if (e instanceof StoreUnavailableError) return conflict("STORE_SUSPENDED", "This store is suspended. Contact support.");
      if (!(e instanceof StoreNotLiveError)) throw e;
    }
    const slug = String((await getStoreOverviewRow(storeId))?.storeSlug ?? "");
    if (!slug) throw new StoreRecordNotFoundError("Store");
    const renew = req.body.renew === true;
    if (renew) {
      const allowed = renewLimit.take(`store:${storeId}`);
      if (!allowed.ok) {
        res.set("Retry-After", String(allowed.retryAfterSeconds));
        return void res.status(429).send({ code: "RATE_LIMITED", message: "Too many new links. Please try again later." });
      }
    }
    const link = await openPreviewLink(storeId, Date.now(), renew);
    res.send({ url: `${storeUrl(slug)}#preview=${link.token}`, expiresAt: link.expiresAt });
  } catch (e) {
    if (e instanceof StoreRecordNotFoundError) {
      return void res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ code: "STORE_NOT_FOUND", message: "Store not found" });
    }
    log.error({ err: e }, "In store/preview-link");
    res
      .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
      .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
  }
}
