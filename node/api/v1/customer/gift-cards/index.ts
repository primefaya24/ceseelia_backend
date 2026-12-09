import { Request, Response, Router } from "express";
import Stripe from "stripe";
import * as ULID from "ulid";
import { MAX_LENGTH } from "../../../../constants/input-limits";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { sendPublicError } from "../../../../layers/core/http/public-storefront";
import { createRateLimiter, RateLimiter } from "../../../../layers/core/http/rate-limit";
import { GIFT_CARD_MAX_DAYS_AHEAD, GiftCard, hasLink, isGiftCardAmount } from "../../../../layers/core/gift-cards";
import { commissionInEffect, feeFromCommission, normalizeStoreLifecycle } from "../../../../layers/core/interfaces/store";
import { mainCurrency } from "../../../../layers/core/fx";
import { getClientIp, isUlid } from "../../../../layers/core/utils";
import { isEmailOrEmpty } from "../../../../layers/core/utils/validation";
import { createPendingGiftCard, findGiftCardByCode } from "../../../../layers/aws/dynamodb/dynamo-entities/gift-card";
import { getStoreOverviewRow } from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import { getPublicStoreSettings, getStoreInventoryData } from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { createGiftCardCheckout, giftCardSessionParams } from "../../../../layers/payments/gift-card-sale";
import { expireOrderCheckout } from "../../../../layers/payments/order-checkout";
import { PaymentsNotConfiguredError } from "../../../../layers/payments/stripe";
import { log } from "../../../../layers/core/logger";

/*
 * Gift cards for shoppers (public; Stage X).
 *
 * POST /customer/gift-cards/buy { storeId, amountMinor, buyer: { name, email },
 *   recipient: { name, email }, message?, deliverAt? } → 200 { checkoutUrl }
 *   One of the store's own amounts, in its main currency; `deliverAt` (ms) up to a year ahead.
 *   409 GIFT_CARDS_OFF · 409 AMOUNT_UNAVAILABLE · 409 PAYMENTS_UNAVAILABLE · 400 MESSAGE_LINK ·
 *   502 STRIPE_ERROR · 503 PAYMENTS_NOT_CONFIGURED. 5 per IP per 10 minutes.
 * POST /customer/gift-cards/check { storeId, code } → 200 { last4, currency, balanceMinor }
 *   A POST so codes stay out of URLs and logs. 404 GIFT_CARD_NOT_FOUND for anything that can't be
 *   spent. 20 per IP per 10 minutes; with 80-bit codes guessing is hopeless, and a limit per store
 *   would only let someone block everyone's cards.
 */
export const giftCardLimits = {
  buy: createRateLimiter({ windowMs: 10 * 60_000, max: 5 }),
  check: createRateLimiter({ windowMs: 10 * 60_000, max: 20 }),
};

export default function registerRoute(router: Router): void {
  router.post("/gift-cards/buy", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, buyPure, buyValid, buy, false);
  });
  router.post("/gift-cards/check", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, (r) => typeof r.body?.code === "string", (r) => isUlid(r.body.storeId) && r.body.code.length <= 60, check, false);
  });
}

function limited(req: Request, res: Response, limit: RateLimiter): boolean {
  setCacheControl(res, CACHE_CONTROL.none);
  const r = limit.take(`ip:${getClientIp(req) ?? "unknown"}`);
  if (r.ok) return false;
  res.set("Retry-After", String(r.retryAfterSeconds));
  res.status(429).send({ code: "RATE_LIMITED", message: "Too many tries. Please try again in a few minutes." });
  return true;
}

const isPersonPure = (p: unknown) =>
  typeof p === "object" && p !== null && typeof (p as GiftCard["buyer"]).name === "string" && typeof (p as GiftCard["buyer"]).email === "string";
export const isPersonValid = (p: GiftCard["buyer"], nameNeeded: boolean) =>
  (!nameNeeded || p.name.trim().length > 0) &&
  p.name.trim().length <= MAX_LENGTH.personName * 2 &&
  p.email.trim().length > 0 &&
  p.email.trim().length <= MAX_LENGTH.email &&
  isEmailOrEmpty(p.email.trim());
export const cleanPerson = (p: GiftCard["buyer"]) => ({ name: p.name.trim().replace(/\s+/g, " "), email: p.email.trim() });

function buyPure(req: Request): boolean {
  const b = req.body;
  return (
    isPersonPure(b?.buyer) &&
    isPersonPure(b.recipient) &&
    (b.message === undefined || typeof b.message === "string") &&
    (b.deliverAt === undefined || Number.isSafeInteger(b.deliverAt))
  );
}
function buyValid(req: Request): boolean {
  const b = req.body;
  return (
    isUlid(b.storeId) &&
    isGiftCardAmount(b.amountMinor) &&
    isPersonValid(b.buyer, true) &&
    isPersonValid(b.recipient, false) &&
    (b.message ?? "").trim().length <= MAX_LENGTH.giftCardMessage &&
    (b.deliverAt === undefined || b.deliverAt <= Date.now() + (GIFT_CARD_MAX_DAYS_AHEAD + 1) * 24 * 3600_000)
  );
}

async function buy(req: Request, res: Response): Promise<void> {
  if (limited(req, res, giftCardLimits.buy)) return;
  const conflict = (code: string, message: string) => void res.status(409).send({ code, message });
  const { storeId, amountMinor } = req.body as { storeId: string; amountMinor: number };
  const buyer = cleanPerson(req.body.buyer);
  const message = (req.body.message ?? "").trim();
  // We email these words to someone who didn't ask for them.
  if (hasLink(message) || hasLink(buyer.name)) {
    res.status(400).send({ code: "MESSAGE_LINK", message: "Names and messages can't have links." });
    return;
  }
  let account = "";
  let sessionId = "";
  try {
    await getPublicStoreSettings(storeId); // live and open, else the storefront's 404s
    const { settings } = await getStoreInventoryData(storeId);
    const offer = settings.general?.giftCards;
    const currency = mainCurrency(settings.currencies);
    if (!offer?.enabled || !currency) return conflict("GIFT_CARDS_OFF", "This store isn't selling gift cards right now.");
    if (!offer.amounts.includes(amountMinor)) return conflict("AMOUNT_UNAVAILABLE", "That amount isn't offered any more. Please pick another.");
    if (!settings.payments?.stripeAccountId || settings.payments.chargesEnabled !== true) {
      return conflict("PAYMENTS_UNAVAILABLE", "This store can't take payments right now.");
    }
    account = settings.payments.stripeAccountId;
    const now = Date.now();
    const overview = await getStoreOverviewRow(storeId);
    const card: GiftCard = {
      giftCardId: ULID.ulid(now),
      storeId,
      source: "SOLD",
      status: "PENDING",
      currency,
      startMinor: amountMinor,
      balanceMinor: 0,
      refundedMinor: 0,
      buyer,
      recipient: cleanPerson(req.body.recipient),
      message,
      deliverAt: Math.max(now, req.body.deliverAt ?? now),
      // The commission is taken here, and not on what the card later pays for.
      feeMinor: feeFromCommission(commissionInEffect(settings.admin, normalizeStoreLifecycle(settings.lifecycle).plan), {
        currency,
        subtotalMinor: amountMinor,
        discountMinor: 0,
        pricesIncludeTax: false,
        taxPercent: 0,
        totalMinor: amountMinor,
      }),
      createdAt: now,
      updatedAt: now,
    };
    const storeName = settings.storeInfo?.storeName?.trim() || String(overview?.storeName ?? "Store");
    const checkout = await createGiftCardCheckout(giftCardSessionParams(card, storeName, String(overview?.storeSlug ?? ""), now), account, card.giftCardId);
    sessionId = checkout.sessionId;
    await createPendingGiftCard({ ...card, stripe: { accountId: account, checkoutSessionId: sessionId, paymentIntentId: "" } });
    res.send({ checkoutUrl: checkout.url });
  } catch (e) {
    if (sessionId) await expireOrderCheckout(sessionId, account);
    if (e instanceof PaymentsNotConfiguredError) res.status(503).send({ code: "PAYMENTS_NOT_CONFIGURED", message: "Payments aren't available right now." });
    else if (e instanceof Stripe.errors.StripeError) {
      log.error({ err: e }, "In customer/gift-cards/buy: Stripe refused");
      res.status(502).send({ code: "STRIPE_ERROR", message: "We couldn't start the payment. Please try again." });
    } else sendPublicError(res, e);
  }
}

async function check(req: Request, res: Response): Promise<void> {
  if (limited(req, res, giftCardLimits.check)) return;
  try {
    await getPublicStoreSettings(req.body.storeId);
    const card = await findGiftCardByCode(req.body.storeId, req.body.code);
    if (!card || card.status !== "ACTIVE") {
      res.status(404).send({ code: "GIFT_CARD_NOT_FOUND", message: "We couldn't find that gift card. Check the code in the newest email." });
      return;
    }
    res.send({ last4: card.last4, currency: card.currency, balanceMinor: card.balanceMinor });
  } catch (e) {
    sendPublicError(res, e);
  }
}
