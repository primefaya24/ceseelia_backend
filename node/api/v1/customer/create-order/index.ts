import { Request, Response, Router } from "express";
import Stripe from "stripe";
import * as ULID from "ulid";
import { appConstants } from "../../../../constants";
import { MAX_LENGTH } from "../../../../constants/input-limits";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { sendPublicError } from "../../../../layers/core/http/public-storefront";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { Fulfilment, priceLines, Quote, QuoteLineInput } from "../../../../layers/core/pricing";
import { quoteShipEstimate } from "../../../../layers/core/made-to-order";
import { getClientIp, isUlid } from "../../../../layers/core/utils";
import { isEmailOrEmpty, isPhoneOrEmpty } from "../../../../layers/core/utils/validation";
import {
  commissionInEffect,
  feeFromCommission,
  fulfilmentSettings,
  normalizeStoreLifecycle,
  StoreOrder,
  StoreOrderAddress,
} from "../../../../layers/core/interfaces/store";
import {
  getPublicStoreSettings,
  getStoreInventoryData,
  toPublicInventory,
} from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { getStoreOverviewRow } from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import { cancelPendingOrder, createOrderRecords, GiftCardBalanceError, markOrderPaid, newStatusToken, OfferChangedError, RewardsBalanceError } from "../../../../layers/aws/dynamodb/dynamo-entities/order";
import { findGiftCardByCode, spendGiftCardItems } from "../../../../layers/aws/dynamodb/dynamo-entities/gift-card";
import { feeOnCharged, giftCardPays } from "../../../../layers/core/gift-cards";
import { notifyOrderPaid } from "../../../../layers/notifications/order-emails";
import { storeUrl } from "../../../../layers/core/store-url";
import { nextOrderCode } from "../../../../layers/aws/dynamodb/dynamo-entities/order-code";
import { getRewardsAccount, getSession, normEmail, spendInTransaction } from "../../../../layers/aws/dynamodb/dynamo-entities/rewards";
import { discountOf, RewardsProgram, rewardsProgram } from "../../../../layers/core/rewards";
import {
  createOrderCheckout,
  expireOrderCheckout,
  MIN_AFTER_GIFT_CARD_MINOR,
  MIN_CHARGE_MINOR,
  orderSessionParams,
} from "../../../../layers/payments/order-checkout";
import { PaymentsNotConfiguredError } from "../../../../layers/payments/stripe";
import { DELIVERY_COUNTRIES } from "../../../../layers/core/shipping-zones/regions";
import { inUnit } from "../../../../layers/core/local-delivery";
import { distanceForAddress } from "../../../../layers/core/local-delivery/for-address";
import { offerLines, offerStore, withoutFx } from "../../../../layers/core/offers";
import { claimOfferItem } from "../../../../layers/aws/dynamodb/dynamo-entities/offer";
import { settleOfferOrder } from "../../../../layers/payments/offer-payment";
import { cartLinesWithinLimits, cleanDeliveryAddress, isLinePure, isOfferRefPure, shopperOffer } from "../quote";
import { log } from "../../../../layers/core/logger";

/*
 * POST /customer/create-order (public, guest checkout; progress.md 5.4)
 * Body {
 *   storeId, currency, fulfilment: "PICKUP" | "DELIVERY",
 *   lines: [{ itemId, quantity, params? }],          // as for /customer/quote
 *   expectedTotalMinor,                               // the total the shopper was shown
 *   customer: { name, email, phone? },
 *   address?: { line1, line2?, city, region, postalCode, country },   // DELIVERY only
 *   note?
 * }
 * → 200 { orderId, orderCode, checkoutUrl, statusToken, totalMinor, currency }
 *
 * The server prices the cart again (`priceLines`, 4.2) and never trusts the client's numbers. A
 * delivery is taxed on its own postal code (QA Q.23), never on the geo-IP estimate; pickup on the
 * store's province. Then it opens a Checkout Session on the store's connected account (direct
 * charge, fee from the merchant: `layers/payments/order-checkout`) and saves the order as
 * PENDING_PAYMENT with the session id. The webhook (5.5) takes it from there.
 * `statusToken` is returned once (the order keeps its hash): the shopper's browser keeps it to
 * follow the order (6.4).
 *
 *   - 409 PAYMENTS_UNAVAILABLE: the store can't take payments (no Stripe account or charges off).
 *   - 409 CART_INVALID { quote }: a line can't be bought, or the fulfilment / currency / postal
 *     code isn't accepted, or the store doesn't deliver to the address (W.4) (the quote says what).
 *   - 409 PRICE_CHANGED { quote }: the server's total differs from `expectedTotalMinor`; the
 *     shopper sees the new total before paying.
 *   - 409 BELOW_MINIMUM: Stripe can't charge under 0.50, counted in the account's own currency.
 *   - 404 STORE_NOT_FOUND / STORE_UNAVAILABLE / STORE_NOT_LIVE. 400 malformed.
 *   - L.7 `redeemRewards: true` (+ header X-Rewards-Token): one rewards reward off. 401
 *     REWARDS_SIGNED_OUT (no session), 409 REWARDS_EMAIL (checkout email isn't the rewards
 *     email), 409 REWARDS_OFF, 409 REWARDS_BALANCE (not enough points, checked again inside the
 *     order's own transaction so two tabs can't spend the same points).
 *   - Stage X `giftCardCode` + `expectedGiftCardMinor` (what the shopper was shown it pays): the
 *     card pays that part, held from its balance in the order's own transaction, and Stripe the
 *     rest. When it pays everything there's no Stripe step: the order is paid, `paid: true`, and
 *     `checkoutUrl` is its page. 409 GIFT_CARD_INVALID, GIFT_CARD_CURRENCY, GIFT_CARD_CHANGED
 *     { balanceMinor }.
 *   - Stage Y `offer` { conversationId, offerId } + X-Conversation-Token: pays a price the store sent in
 *     that conversation; `lines` are ignored and the currency is the offer's. An earlier unfinished
 *     checkout for it is closed first. 404 OFFER_NOT_FOUND, 409 OFFER_CLOSED, OFFER_PAYING.
 *   - 503 PAYMENTS_NOT_CONFIGURED · 502 STRIPE_ERROR. 10 orders per IP per 10 minutes → 429.
 */
export const createOrderLimit = createRateLimiter({ windowMs: 10 * 60_000, max: 10 });

export default function registerRoute(router: Router): void {
  router.post("/create-order", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, pureRequestParams, validRequestParams, executeRouteCore, false);
  });
}

const isString = (v: unknown): v is string => typeof v === "string";
const isOptString = (v: unknown) => v === undefined || typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function pureRequestParams(req: Request): boolean {
  const b = req.body;
  const c = b?.customer;
  const a = b?.address;
  return (
    isString(b?.storeId) &&
    isString(b?.currency) &&
    (b.fulfilment === "PICKUP" || b.fulfilment === "DELIVERY") &&
    Array.isArray(b.lines) &&
    b.lines.every(isLinePure) &&
    Number.isInteger(b.expectedTotalMinor) &&
    isOfferRefPure(b.offer) &&
    isObj(c) &&
    isString(c.name) &&
    isString(c.email) &&
    isOptString(c.phone) &&
    isOptString(b.note) &&
    (b.redeemRewards === undefined || typeof b.redeemRewards === "boolean") &&
    (b.giftCardCode === undefined || (isString(b.giftCardCode) && Number.isSafeInteger(b.expectedGiftCardMinor))) &&
    (a === undefined ||
      a === null ||
      (isObj(a) &&
        isString(a.line1) &&
        isOptString(a.line2) &&
        isString(a.city) &&
        isString(a.region) &&
        isString(a.postalCode) &&
        isString(a.country)))
  );
}

const within = (v: string, max: number, required = true) => {
  const t = v.trim();
  return t.length <= max && (!required || t.length > 0);
};

function validRequestParams(req: Request): boolean {
  const b = req.body;
  const c = b.customer;
  const lines = b.lines as QuoteLineInput[];
  if (!isUlid(b.storeId) || b.currency.length > 3 || lines.length === 0 || !cartLinesWithinLimits(lines)) return false;
  if (!within(c.name, MAX_LENGTH.personName * 2) || !within(c.email, MAX_LENGTH.email) || !isEmailOrEmpty(c.email)) return false;
  if (c.phone !== undefined && (!within(c.phone, MAX_LENGTH.phone, false) || !isPhoneOrEmpty(c.phone))) return false;
  if (b.note !== undefined && !within(b.note, MAX_LENGTH.orderNote, false)) return false;
  if (b.fulfilment === "PICKUP") return b.address === undefined || b.address === null;
  const a = b.address;
  return (
    isObj(a) &&
    within(a.line1 as string, MAX_LENGTH.addressLine) &&
    (a.line2 === undefined || within(a.line2 as string, MAX_LENGTH.addressLine, false)) &&
    within(a.city as string, MAX_LENGTH.city) &&
    within(a.region as string, MAX_LENGTH.region) &&
    within(a.postalCode as string, MAX_LENGTH.postalCode) &&
    (DELIVERY_COUNTRIES as readonly string[]).includes(a.country as string)
  );
}

function cleanAddress(a: Record<string, string>): StoreOrderAddress {
  return {
    line1: a.line1.trim(),
    line2: (a.line2 ?? "").trim(),
    city: a.city.trim(),
    region: a.region.trim(),
    postalCode: a.postalCode.trim().toUpperCase(),
    country: a.country,
  };
}

const distanceIn = (km: number, unit: "km" | "mi") => ({ value: inUnit(km, unit), unit });

const conflict = (res: Response, code: string, message: string, extra: object = {}) =>
  res.status(appConstants.HTTP_STATUS_CODE_CONFLICT).send({ code, message, ...extra });

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  const ip = getClientIp(req);
  const limited = createOrderLimit.take(`ip:${ip ?? "unknown"}`);
  if (!limited.ok) {
    res.set("Retry-After", String(limited.retryAfterSeconds));
    res.status(429).send({ code: "RATE_LIMITED", message: "Too many orders. Please try again shortly." });
    return;
  }
  const storeId: string = req.body.storeId;
  const fulfilment = req.body.fulfilment as Fulfilment;
  const address = fulfilment === "DELIVERY" ? cleanAddress(req.body.address) : null;

  let stripeAccount = "";
  let sessionId = "";
  try {
    // Live, not suspended (throws the storefront's 404s), then the full data for pricing.
    await getPublicStoreSettings(storeId);
    const raw = await getStoreInventoryData(storeId);
    const payments = raw.settings.payments;
    if (!payments?.stripeAccountId || payments.chargesEnabled !== true) {
      conflict(res, "PAYMENTS_UNAVAILABLE", "This store can't take payments right now.");
      return;
    }
    stripeAccount = payments.stripeAccountId;

    // A Canadian store delivers in Canada, and to the other countries it set shipping fees for (W.6).
    const ful = fulfilmentSettings(raw.settings.general);
    const abroad = ful.deliveryEnabled && ful.shippingZones.some((z) => z.country === address?.country);
    if (address && ful.taxMode === "CANADA" && address.country !== "CA" && !abroad) {
      conflict(res, "DELIVERY_COUNTRY", "This store delivers in Canada only.");
      return;
    }

    // Stage Y: one offer, one payment. An earlier try that wasn't finished is closed (and gives back what it held).
    const custom = req.body.offer ? await shopperOffer(req, res) : null;
    if (req.body.offer && !custom) return;
    if (custom && (await settleOfferOrder(custom.offer)) !== "FREE") {
      conflict(res, "OFFER_PAYING", "This is already being paid. Check your email for the receipt.");
      return;
    }

    // L.7: a reward needs a live session for this store, for the checkout email, with the points.
    let spend: { customerId: string; points: number; program: RewardsProgram } | null = null;
    if (req.body.redeemRewards === true) {
      const program = rewardsProgram(raw.settings);
      if (!program) {
        conflict(res, "REWARDS_OFF", "This store has no rewards right now.");
        return;
      }
      const session = await getSession(storeId, req.header("x-rewards-token") ?? "", Date.now());
      if (!session) {
        res.status(401).send({ code: "REWARDS_SIGNED_OUT", message: "Confirm your email again to use your points." });
        return;
      }
      if (session.email !== normEmail(req.body.customer.email)) {
        conflict(res, "REWARDS_EMAIL", "Use the email your points are on to spend them.");
        return;
      }
      const account = await getRewardsAccount(storeId, session.customerId);
      if (!account || account.balance < program.cost) {
        conflict(res, "REWARDS_BALANCE", "You don't have enough points for this reward.");
        return;
      }
      spend = { customerId: session.customerId, points: program.cost, program };
    }

    // W.4: with local delivery on, the address decides between it (and its fee) and shipping.
    const distance = address ? await distanceForAddress(raw.settings.general, cleanDeliveryAddress(address), ip) : undefined;
    const store = toPublicInventory(raw);
    const priced: Quote = priceLines(
      custom ? offerStore(store, custom.offer) : store,
      custom ? offerLines(custom.offer) : (req.body.lines as QuoteLineInput[]).map((l) => ({ itemId: l.itemId, quantity: l.quantity, params: l.params ?? [] })),
      custom?.offer.currency ?? String(req.body.currency).toUpperCase(),
      { fulfilment, ...(address ? { postalCode: address.postalCode, shipTo: address } : {}), ...(distance ? { distance } : {}), rewards: spend ? discountOf(spend.program) : null }
    );
    const quote = custom ? withoutFx(priced) : priced;
    if (!quote.ok || quote.error || quote.fulfilment !== fulfilment) {
      conflict(res, "CART_INVALID", quote.error?.message ?? "Some items in your cart can't be ordered.", { quote });
      return;
    }
    // W.5 / W.6: a fee or tax that's still a guess is never charged (a state we don't know).
    if (address && (quote.delivery?.kind === null || quote.taxRegion?.estimated)) {
      conflict(res, "CART_INVALID", "Check the province or state in your address.", { quote });
      return;
    }
    if (quote.totalMinor !== req.body.expectedTotalMinor) {
      conflict(res, "PRICE_CHANGED", "The total has changed. Please check it before paying.", { quote });
      return;
    }
    // Stage X: the gift card is a payment, so it comes after the price, tax included.
    const card = req.body.giftCardCode === undefined ? null : await findGiftCardByCode(storeId, req.body.giftCardCode);
    if (req.body.giftCardCode !== undefined) {
      if (!card || card.status !== "ACTIVE") {
        conflict(res, "GIFT_CARD_INVALID", "This gift card can't be used.");
        return;
      }
      if (card.currency !== quote.currency) {
        conflict(res, "GIFT_CARD_CURRENCY", `This gift card works when you pay in ${card.currency}.`);
        return;
      }
    }
    const giftMinor = card ? giftCardPays(quote.totalMinor, card.balanceMinor, MIN_AFTER_GIFT_CARD_MINOR) : 0;
    if (card && (giftMinor <= 0 || giftMinor !== req.body.expectedGiftCardMinor)) {
      conflict(res, "GIFT_CARD_CHANGED", "Your gift card's balance has changed. Please check it before paying.", { balanceMinor: card.balanceMinor });
      return;
    }
    const chargedMinor = quote.totalMinor - giftMinor;
    if (chargedMinor < MIN_CHARGE_MINOR && !(giftMinor > 0 && chargedMinor === 0)) {
      conflict(res, "BELOW_MINIMUM", "The order total is too small to pay online.");
      return;
    }

    // The commission in effect now is copied onto the order (P.6 / 5.1b).
    const lifecycle = normalizeStoreLifecycle(raw.settings.lifecycle);
    const commission = commissionInEffect(raw.settings.admin, lifecycle.plan);
    const feeMinor = feeOnCharged(feeFromCommission(commission, quote), quote.totalMinor, chargedMinor);
    const overview = await getStoreOverviewRow(storeId);
    const storeSlug = String(overview?.storeSlug ?? "");

    // UX-B: "PB-1001", unique on the platform. Taken before the checkout so a failure here leaves no session.
    const orderCode = await nextOrderCode(storeId, String(overview?.storeName || raw.settings.storeInfo?.storeName || storeSlug));

    const orderId = ULID.ulid();
    const now = Date.now();
    const email = req.body.customer.email.trim();
    const checkout =
      chargedMinor === 0
        ? { sessionId: "", url: storeUrl(storeSlug, `/order/${orderId}?paid=1`) }
        : await createOrderCheckout(
            orderSessionParams({
              orderId,
              storeId,
              storeSlug,
              quote,
              feeMinor,
              customerEmail: email,
              ...(giftMinor > 0 ? { giftCard: { orderCode, amountMinor: giftMinor } } : {}),
              ...(custom ? { offer: custom.offer } : {}),
              now,
            }),
            stripeAccount,
            orderId
          );
    sessionId = checkout.sessionId;

    const { token, hash } = newStatusToken();
    // Stage AA: the latest making time of its items (custom orders have their own timing).
    const shipBy = custom ? null : quoteShipEstimate(store, quote.lines, now);
    const order: StoreOrder = {
      storeOrderId: orderId,
      storeId,
      storeOrderCode: orderCode,
      storeOrderStatus: "PENDING_PAYMENT",
      storeOrderType: fulfilment,
      storeOrderCurrency: quote.currency,
      storeOrderCustomer: {
        name: req.body.customer.name.trim(),
        email,
        phone: (req.body.customer.phone ?? "").trim(),
      },
      storeOrderAddress: address,
      storeOrderNote: (req.body.note ?? "").trim(),
      storeOrderLines: quote.lines.map((l) => ({
        itemId: l.itemId,
        itemName: l.itemName,
        quantity: l.quantity,
        params: l.params,
        unitPriceMinor: l.unitPriceMinor,
        ...(l.extrasMinor > 0 ? { extrasMinor: l.extrasMinor } : {}),
        discountPercent: l.discountPercent,
        subtotalMinor: l.subtotalMinor,
        discountMinor: l.discountMinor,
        totalMinor: l.totalMinor,
      })),
      storeOrderSubtotalMinor: quote.subtotalMinor,
      storeOrderDiscountMinor: quote.discountMinor,
      ...(spend
        ? {
            storeOrderRewards: {
              customerId: spend.customerId,
              points: spend.points,
              rewardsMinor: quote.rewardsMinor,
              kind: spend.program.kind,
              value: spend.program.value,
              returned: false,
            },
          }
        : {}),
      storeOrderDeliveryMinor: quote.deliveryMinor,
      ...(quote.delivery?.kind ? { storeOrderDeliveryKind: quote.delivery.kind } : {}),
      ...(quote.delivery?.kind === "LOCAL" && distance && "km" in distance
        ? { storeOrderDistance: distanceIn(distance.km, raw.settings.general.localDelivery?.unit ?? "km") }
        : {}),
      storeOrderTaxMinor: quote.taxMinor,
      storeOrderTaxLines: quote.taxLines,
      storeOrderTaxRegion: quote.taxRegion,
      storeOrderPricesIncludeTax: quote.pricesIncludeTax,
      storeOrderTotalMinor: quote.totalMinor,
      ...(card ? { storeOrderGiftCard: { giftCardId: card.giftCardId, last4: card.last4 ?? "", amountMinor: giftMinor, refundedMinor: 0 } } : {}),
      ...(shipBy ? { storeOrderShipBy: shipBy } : {}),
      ...(custom ? { storeOrderOffer: { offerId: custom.offer.offerId, conversationId: custom.offer.conversationId, note: custom.offer.note } } : {}),
      ...(quote.fx ? { storeOrderFx: quote.fx } : {}),
      storeOrderCommission: commission,
      storeOrderPlatformFeeMinor: feeMinor,
      storeOrderStripe: { accountId: stripeAccount, checkoutSessionId: sessionId, paymentIntentId: "" },
      storeOrderStatusTokenHash: hash,
      storeOrderCreatedAt: now,
      storeOrderUpdatedAt: now,
    };
    await createOrderRecords(
      order,
      spend ? [spendInTransaction(storeId, spend.customerId, spend.points, now)] : [],
      card ? spendGiftCardItems(card, giftMinor, { orderId, orderCode }, now) : [],
      custom ? [claimOfferItem(custom.offer, orderId)] : []
    );
    if (chargedMinor === 0) {
      try {
        await markOrderPaid(order, "");
      } catch (e) {
        // Give the money back, unless the order was marked paid after all.
        if (await cancelPendingOrder(order, "PAYMENT_FAILED")) throw e;
      }
      void notifyOrderPaid(orderId);
    }

    res.send({
      orderId,
      orderCode: order.storeOrderCode,
      checkoutUrl: checkout.url,
      ...(chargedMinor === 0 ? { paid: true } : {}),
      statusToken: token,
      totalMinor: quote.totalMinor,
      currency: quote.currency,
    });
  } catch (e) {
    // A session whose order wasn't saved mustn't be payable.
    if (sessionId) await expireOrderCheckout(sessionId, stripeAccount);
    if (e instanceof GiftCardBalanceError) {
      conflict(res, "GIFT_CARD_CHANGED", "Your gift card's balance has changed. Please check it before paying.");
      return;
    }
    if (e instanceof OfferChangedError) {
      conflict(res, "OFFER_PAYING", "This price just changed. Go back to your conversation and try again.");
      return;
    }
    if (e instanceof RewardsBalanceError) {
      conflict(res, "REWARDS_BALANCE", "You don't have enough points for this reward.");
      return;
    }
    if (e instanceof PaymentsNotConfiguredError) {
      log.error({ err: e }, "In customer/create-order");
      res.status(503).send({ code: "PAYMENTS_NOT_CONFIGURED", message: "Payments aren't available right now." });
      return;
    }
    if (e instanceof Stripe.errors.StripeError && e.code === "amount_too_small") {
      conflict(res, "BELOW_MINIMUM", "The order total is too small to pay online.");
      return;
    }
    if (e instanceof Stripe.errors.StripeError) {
      log.error({ err: e }, "In customer/create-order: Stripe refused");
      res.status(502).send({ code: "STRIPE_ERROR", message: "We couldn't start the payment. Please try again." });
      return;
    }
    if (!sessionId) {
      sendPublicError(res, e);
      return;
    }
    log.error({ err: e }, "In customer/create-order (saving the order)");
    res
      .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
      .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
  }
}
