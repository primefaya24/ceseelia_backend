import { Request, Response, Router } from "express";
import { MAX_LENGTH } from "../../../../constants/input-limits";
import { storeMember, validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { unitForCountry } from "../../../../layers/core/local-delivery";
import { regionOf } from "../../../../layers/core/shipping-zones";
import { isUlid } from "../../../../layers/core/utils";
import { locateAddress } from "../../../../layers/aws/location";
import { log } from "../../../../layers/core/logger";

/*
 * POST /store/delivery/locate (store members; progress.md W.4) { storeId, address }
 *   → 200 { address, position: [lng, lat], unit: "km" | "mi", country, region }   // region: province / state code
 * Finds the store's address: local deliveries start there and its tax goes by it (W.6). Nothing is saved here: the editor puts it in
 * `general.localDelivery` and it's saved with the rest of the settings.
 * 404 ADDRESS_NOT_FOUND · 503 LOCATION_UNAVAILABLE · 30 per store per hour → 429.
 */
export const locateLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 30 });

export default function registerRoute(router: Router): void {
  router.post("/delivery/locate", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      (r) => typeof r.body?.storeId === "string" && typeof r.body.address === "string",
      (r) => isUlid(r.body.storeId) && r.body.address.trim().length >= 4 && r.body.address.length <= MAX_LENGTH.pickupAddress,
      executeRouteCore,
      true,
      storeMember((r) => r.body.storeId)
    );
  });
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  const check = locateLimit.take(req.body.storeId);
  if (!check.ok) {
    res.set("Retry-After", String(check.retryAfterSeconds));
    res.status(429).send({ code: "RATE_LIMITED", message: "Too many address checks. Please try again later." });
    return;
  }
  try {
    const found = await locateAddress(req.body.address.trim(), { keep: true });
    const region = found ? regionOf({ country: found.country, region: found.region }) : null;
    if (!found || !region) {
      res.status(404).send({ code: "ADDRESS_NOT_FOUND", message: "We couldn't find that address. Include the street number, city and postal code." });
      return;
    }
    res.send({ address: found.label.slice(0, MAX_LENGTH.pickupAddress), position: found.position, unit: unitForCountry(found.country), country: found.country, region });
  } catch (e) {
    log.error({ err: { name: (e as Error)?.name, message: (e as Error)?.message } }, "In store/delivery/locate");
    res.status(503).send({ code: "LOCATION_UNAVAILABLE", message: "Address lookup isn't available right now. Please try again." });
  }
}
