// Imports
import { Request, Response, Router } from "express";
import geoip from "geoip-lite";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { MAX_COUNT, MAX_LENGTH } from "../../../../constants/input-limits";
import { getPublicStoreSettings, getStoreInventoryData, toPublicInventory } from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { sendPublicError } from "../../../../layers/core/http/public-storefront";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { Fulfilment, priceLines, QuoteLineInput } from "../../../../layers/core/pricing";
import { distanceForAddress } from "../../../../layers/core/local-delivery/for-address";
import { discountOf, pointsFor, rewardsProgram } from "../../../../layers/core/rewards";
import { AddressInput } from "../../../../layers/aws/location";
import { getClientIp, isUlid, resolveCaProvinceFromGeo } from "../../../../layers/core/utils";

/*
 * POST /customer/quote (public, no auth; progress.md 4.3 / WA 4.4)
 * Body { storeId, currency, fulfilment?: "PICKUP" | "DELIVERY",
 *        lines: [{ itemId, quantity, params: [{ label, values }] }], postalCode? }.
 * `postalCode` (checkout, 5.1): a delivery taxed on it, exactly as create-order will.
 * `address` { line1, city, region, postalCode, country } (checkout, W.4): for a delivery from a store
 * with local delivery, how far it is decides the fee. Looked up, never stored or logged.
 * `shipTo` { country, region? } (checkout, W.5): the shipping zone, with `postalCode` in Canada.
 * Canadian tax on a delivery (QA Q.23) is an estimate for the province the shopper's IP is in
 * (geo-IP, never stored or logged), else the store's own; `taxRegion.estimated` says so. A VPN
 * only changes this estimate: the order is taxed on its delivery address at checkout (Stage 5).
 * Without `fulfilment` the store's first option (pickup, else delivery) is priced (4.2).
 * Prices the cart with `priceLines` (4.1) against the store's public data, so hidden items,
 * hidden categories and currencies the store doesn't offer are never priced. Always 200 with
 * the quote: line problems are in `lines[i].error`, a currency the store doesn't offer is
 * `error: CURRENCY_NOT_OFFERED`, and `ok` is true only when every line can be bought.
 *   - 400 for a malformed body (more than 50 lines, oversized params, wrong types).
 *   - The store's 404s (STORE_NOT_FOUND / STORE_UNAVAILABLE).
 *   - 60 quotes per IP per minute (the cart re-quotes on every change) → 429 RATE_LIMITED.
 */
export const quoteLimit = createRateLimiter({ windowMs: 60_000, max: 60 });

export default function registerRoute(router: Router): void {
  router.post("/quote", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, pureRequestParams, validRequestParams, executeRouteCore, false);
  });
}

const isString = (v: unknown): v is string => typeof v === "string";

/* A cart line's types (shared with create-order, 5.4). */
export function isLinePure(l: unknown): boolean {
  const line = l as QuoteLineInput;
  return (
    typeof line === "object" &&
    line !== null &&
    isString(line.itemId) &&
    typeof line.quantity === "number" &&
    (line.params === undefined ||
      (Array.isArray(line.params) &&
        line.params.every(
          (p) =>
            typeof p === "object" &&
            p !== null &&
            isString(p.label) &&
            Array.isArray(p.values) &&
            p.values.every(isString)
        )))
  );
}

function pureRequestParams(req: Request): boolean {
  const b = req.body;
  return (
    isString(b?.storeId) &&
    isString(b?.currency) &&
    (b.fulfilment === undefined || b.fulfilment === "PICKUP" || b.fulfilment === "DELIVERY") &&
    Array.isArray(b?.lines) &&
    b.lines.every(isLinePure) &&
    (b.postalCode === undefined || isString(b.postalCode)) &&
    (b.address === undefined || isAddressPure(b.address)) &&
    (b.shipTo === undefined ||
      (typeof b.shipTo === "object" && b.shipTo !== null && isString(b.shipTo.country) && (b.shipTo.region === undefined || isString(b.shipTo.region)))) &&
    (b.redeemRewards === undefined || typeof b.redeemRewards === "boolean")
  );
}

const ADDRESS_MAX = {
  line1: MAX_LENGTH.addressLine,
  city: MAX_LENGTH.city,
  region: MAX_LENGTH.region,
  postalCode: MAX_LENGTH.postalCode,
  country: 2,
} as const;
const ADDRESS_KEYS = Object.keys(ADDRESS_MAX) as (keyof typeof ADDRESS_MAX)[];
const isAddressPure = (a: unknown): a is AddressInput =>
  typeof a === "object" && a !== null && ADDRESS_KEYS.every((k) => isString((a as Record<string, unknown>)[k]));
const isAddressValid = (a: AddressInput) => ADDRESS_KEYS.every((k) => a[k].trim().length > 0 && a[k].trim().length <= ADDRESS_MAX[k]);

/* Sizes only; what the items allow is priceLines' job (it answers per line). */
function validRequestParams(req: Request): boolean {
  return (
    isUlid(req.body.storeId) &&
    req.body.currency.length <= 3 &&
    cartLinesWithinLimits(req.body.lines) &&
    (req.body.postalCode === undefined || req.body.postalCode.trim().length <= MAX_LENGTH.postalCode) &&
    (req.body.address === undefined || isAddressValid(req.body.address)) &&
    (req.body.shipTo === undefined || (req.body.shipTo.country.length === 2 && (req.body.shipTo.region ?? "").length <= MAX_LENGTH.region))
  );
}

/* The same text for the quote and the order, so both get the same distance. */
export const cleanDeliveryAddress = (a: AddressInput): AddressInput => ({
  line1: a.line1.trim(),
  city: a.city.trim(),
  region: a.region.trim(),
  postalCode: a.postalCode.trim().toUpperCase(),
  country: a.country,
});

/* A cart's sizes (shared with create-order, 5.4). */
export function cartLinesWithinLimits(lines: QuoteLineInput[]): boolean {
  return (
    lines.length <= MAX_COUNT.cartLines &&
    lines.every(
      (l) =>
        l.itemId.length <= 26 &&
        (l.params ?? []).length <= MAX_COUNT.itemParams &&
        (l.params ?? []).every(
          (p) =>
            p.label.length <= MAX_LENGTH.paramLabel &&
            p.values.length <= MAX_COUNT.paramOptions &&
            p.values.every((v) => v.length <= MAX_LENGTH.paramOption)
        )
    )
  );
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  const ip = getClientIp(req);
  const check = quoteLimit.take(`ip:${ip ?? "unknown"}`);
  if (!check.ok) {
    res.set("Retry-After", String(check.retryAfterSeconds));
    res.status(429).send({
      code: "RATE_LIMITED",
      message: "Too many requests. Please try again shortly.",
      retryAfter: check.retryAfterSeconds,
    });
    return;
  }
  try {
    const storeId = String(req.body.storeId);
    await getPublicStoreSettings(storeId); // live and open, else the storefront's 404s
    const raw = await getStoreInventoryData(storeId);
    const store = toPublicInventory(raw);
    const a = req.body.fulfilment === "DELIVERY" ? (req.body.address as AddressInput | undefined) : undefined;
    const distance = a ? await distanceForAddress(raw.settings.general, cleanDeliveryAddress(a), ip) : undefined;
    const to = a ?? (req.body.shipTo as { country: string; region?: string } | undefined);
    const postalCode = a?.postalCode ?? req.body.postalCode;
    const lines = (req.body.lines as QuoteLineInput[]).map((l) => ({
      itemId: l.itemId,
      quantity: l.quantity,
      params: l.params ?? [],
    }));
    // L.7: with `redeemRewards`, the price with one reward off (a preview: create-order checks
    // the shopper's session and balance); `rewardsPoints` = what this order would earn.
    const program = rewardsProgram(store.settings);
    const quote = priceLines(store, lines, String(req.body.currency).toUpperCase(), {
      fulfilment: req.body.fulfilment as Fulfilment | undefined,
      locationProvince: ip ? resolveCaProvinceFromGeo(geoip.lookup(ip)) : null,
      ...(req.body.postalCode?.trim() ? { postalCode: req.body.postalCode.trim().toUpperCase() } : {}),
      ...(distance ? { distance } : {}),
      ...(to ? { shipTo: { country: to.country, region: to.region, postalCode } } : {}),
      rewards: program && req.body.redeemRewards === true ? discountOf(program) : null,
    });
    res.send({ ...quote, rewardsPoints: program ? pointsFor(quote.subtotalMinor - quote.discountMinor - quote.rewardsMinor, program.pointsPerUnit) : 0 });
  } catch (e) {
    sendPublicError(res, e);
  }
}
