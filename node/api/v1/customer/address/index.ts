import { Request, Response, Router } from "express";
import geoip from "geoip-lite";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { getClientIp } from "../../../../layers/core/utils";
import { addressOfPlace, Position, suggestAddresses } from "../../../../layers/aws/location";
import { log } from "../../../../layers/core/logger";

/*
 * Address suggestions (public; progress.md W.4), for checkout and the merchant's start address.
 *   POST /customer/address/suggest { text (4–120), country?: "CA" | "US" | "AU" } → { suggestions: [{ id, label }] }
 *   POST /customer/address/details { id } → { address: { line1, city, region, postalCode, country } | null }
 * POST so addresses stay out of URLs and logs. Nearest to the caller's IP first. Only a help: any
 * failure answers with nothing and the address is typed by hand. 60 / 20 per IP per 5 minutes → 429.
 */
export const suggestLimit = createRateLimiter({ windowMs: 5 * 60_000, max: 60 });
export const detailsLimit = createRateLimiter({ windowMs: 5 * 60_000, max: 20 });

export default function registerRoute(router: Router): void {
  router.post("/address/suggest", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, suggestPure, suggestValid, suggest, false);
  });
  router.post("/address/details", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, detailsPure, detailsValid, details, false);
  });
}

const suggestPure = (req: Request) =>
  typeof req.body?.text === "string" && (req.body.country === undefined || typeof req.body.country === "string");
const suggestValid = (req: Request) => {
  const n = req.body.text.trim().length;
  return n >= 4 && n <= 120 && (req.body.country === undefined || ["CA", "US", "AU"].includes(req.body.country));
};
const detailsPure = (req: Request) => typeof req.body?.id === "string";
const detailsValid = (req: Request) => /^[A-Za-z0-9_=-]{1,500}$/.test(req.body.id);

function limited(req: Request, res: Response, limiter: typeof suggestLimit): boolean {
  setCacheControl(res, CACHE_CONTROL.none);
  const check = limiter.take(`ip:${getClientIp(req) ?? "unknown"}`);
  if (check.ok) return false;
  res.set("Retry-After", String(check.retryAfterSeconds));
  res.status(429).send({ code: "RATE_LIMITED", message: "Too many requests. Please try again shortly." });
  return true;
}

async function suggest(req: Request, res: Response): Promise<void> {
  if (limited(req, res, suggestLimit)) return;
  try {
    const ip = getClientIp(req);
    const ll = ip ? geoip.lookup(ip)?.ll : undefined;
    const near: Position | undefined = ll && ll.length === 2 ? [ll[1], ll[0]] : undefined;
    res.send({ suggestions: await suggestAddresses(req.body.text.trim(), { country: req.body.country, near }) });
  } catch (e) {
    log.error({ err: { name: (e as Error)?.name } }, "In customer/address/suggest");
    res.send({ suggestions: [] });
  }
}

async function details(req: Request, res: Response): Promise<void> {
  if (limited(req, res, detailsLimit)) return;
  try {
    res.send({ address: await addressOfPlace(req.body.id) });
  } catch (e) {
    log.error({ err: { name: (e as Error)?.name } }, "In customer/address/details");
    res.send({ address: null });
  }
}
