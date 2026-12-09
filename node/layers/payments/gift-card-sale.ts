import Stripe from "stripe";
import { GiftCard } from "../core/gift-cards";
import { storeUrl } from "../core/store-url";
import {
  activateGiftCard,
  cancelDisputedGiftCard,
  closeGiftCard,
  deleteGiftCardRow,
  deletePendingGiftCard,
  freezeGiftCard,
  getGiftCard,
  listStalePendingGiftCards,
  recordGiftCardStripeRefunds,
  restoreGiftCardRefund,
  unfreezeGiftCard,
} from "../aws/dynamodb/dynamo-entities/gift-card";
import { deliverGiftCard, notifyGiftCardSold } from "../notifications/gift-card-emails";
import { log } from "../core/logger";
import { ORDER_CHECKOUT_LIFETIME_S } from "./order-checkout";
import { REFUND_APPLICATION_FEE } from "./order-refund";
import { getStripe } from "./stripe";

/*
 * Selling gift cards (Stage X): a direct charge on the store's connected account, like an order,
 * with the store's commission as the application fee. The session and payment carry
 * `metadata.giftCardId` (never `orderId`), which is how the Connect webhook tells them apart.
 */
const idOf = (v: unknown): string =>
  typeof v === "string" ? v : v && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : "";

export function giftCardSessionParams(card: GiftCard, storeName: string, storeSlug: string, now: number): Stripe.Checkout.SessionCreateParams {
  const metadata = { giftCardId: card.giftCardId, storeId: card.storeId };
  return {
    mode: "payment",
    line_items: [
      {
        quantity: 1,
        price_data: { currency: card.currency.toLowerCase(), unit_amount: card.startMinor, product_data: { name: `${storeName} gift card`.slice(0, 250) } },
      },
    ],
    customer_email: card.buyer.email,
    metadata,
    payment_intent_data: card.feeMinor > 0 ? { application_fee_amount: card.feeMinor, metadata } : { metadata },
    success_url: storeUrl(storeSlug, "/gift-cards?bought=1"),
    cancel_url: storeUrl(storeSlug, "/gift-cards"),
    expires_at: Math.floor(now / 1000) + ORDER_CHECKOUT_LIFETIME_S,
  };
}

export async function createGiftCardCheckout(params: Stripe.Checkout.SessionCreateParams, stripeAccount: string, cardId: string) {
  const session = await (await getStripe()).checkout.sessions.create(params, { stripeAccount, idempotencyKey: `ceseelia-giftcard-${cardId}` });
  if (!session.url) throw new Error("Checkout returned no URL");
  return { sessionId: session.id, url: session.url };
}

/** Paid: the card works, the buyer gets a receipt and the card goes out (now, or on its day). Once. */
export async function giftCardPaid(card: GiftCard, paymentIntentId: string): Promise<void> {
  const now = Date.now();
  if (!(await activateGiftCard(card, paymentIntentId, now))) return;
  await notifyGiftCardSold(card, now);
  await deliverGiftCard(card.storeId, card.giftCardId, now).catch((err) => log.error({ err, cardId: card.giftCardId }, "[gift cards] the sweeper will send it"));
}

/* ---------------- Connect webhook ---------------- */

async function cardOf(event: Stripe.Event, metadata: Stripe.Metadata | null | undefined, matches: (c: GiftCard) => boolean): Promise<GiftCard | null> {
  if (!metadata?.giftCardId || !metadata.storeId) return null;
  const card = await getGiftCard(metadata.storeId, metadata.giftCardId);
  if (!card) return null;
  if (card.stripe?.accountId !== event.account || !matches(card)) {
    log.warn(`[connect webhook] ${event.id} doesn't match gift card ${card.giftCardId}`);
    return null;
  }
  return card;
}

export async function handleGiftCardSession(event: Stripe.Event, session: Stripe.Checkout.Session): Promise<void> {
  const card = await cardOf(event, session.metadata, (c) => c.stripe?.checkoutSessionId === session.id);
  if (!card) return;
  if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") await deletePendingGiftCard(card);
  else if (session.payment_status === "paid") await giftCardPaid(card, idOf(session.payment_intent));
}

const COUNTS = ["succeeded", "pending", "requires_action"];

async function refundsOf(card: GiftCard): Promise<Stripe.Refund[]> {
  const out: Stripe.Refund[] = [];
  for await (const r of (await getStripe()).refunds.list({ payment_intent: card.stripe!.paymentIntentId, limit: 100 }, { stripeAccount: card.stripe!.accountId })) out.push(r);
  return out;
}

/** A refund or dispute on a card's payment. True when the payment was a gift card's. */
export async function handleGiftCardPayment(event: Stripe.Event, pi: Stripe.PaymentIntent): Promise<boolean> {
  if (!pi.metadata?.giftCardId) return false;
  const find = () => cardOf(event, pi.metadata, (c) => c.stripe?.paymentIntentId === pi.id);
  const card = await find();
  if (!card) return true;
  const now = Date.now();
  if (event.type.startsWith("charge.dispute.")) {
    const { status } = event.data.object as Stripe.Dispute;
    if (status === "won" || status === "warning_closed") await unfreezeGiftCard(card, status, now);
    else if (status === "lost") {
      if (card.disputeStatus !== "lost" && !(await cancelDisputedGiftCard(card, now))) throw new Error(`Gift card ${card.giftCardId} changed; retry`);
    } else await freezeGiftCard(card, status, now);
    return true;
  }
  const live = await refundsOf(card);
  const counted = live.filter((r) => COUNTS.includes(r.status ?? "")).reduce((n, r) => n + r.amount, 0);
  if (counted > card.refundedMinor) {
    // Made in the store's Stripe dashboard. Stripe sends the event again when the card just changed.
    if (!(await recordGiftCardStripeRefunds(card, counted, now))) throw new Error(`Gift card ${card.giftCardId} changed; retry`);
    return true;
  }
  let over = card.refundedMinor - counted;
  for (const r of live.filter((x) => x.status === "failed" || x.status === "canceled")) {
    if (over >= r.amount && (await restoreGiftCardRefund(card, r.amount, r.id, now))) over -= r.amount;
  }
  return true;
}

/* ---------------- Refunding a sold card ---------------- */

/**
 * Gives what's left on a sold card back to its buyer. The card closes first, so it can't be spent
 * meanwhile; if Stripe refuses, the balance returns. "UNKNOWN": Stripe couldn't be asked whether the
 * refund went through, so the card stays closed.
 */
export async function refundGiftCard(card: GiftCard, by: string): Promise<"OK" | "CHANGED" | "REFUSED" | "UNKNOWN"> {
  const amount = card.balanceMinor;
  const key = `ceseelia-giftcard-refund-${card.giftCardId}-${card.refundedMinor}-${card.updatedAt}`;
  const stripe = await getStripe();
  if (!(await closeGiftCard(card, by, Date.now()))) return "CHANGED";
  try {
    await stripe.refunds.create(
      {
        payment_intent: card.stripe!.paymentIntentId,
        amount,
        refund_application_fee: REFUND_APPLICATION_FEE,
        metadata: { giftCardId: card.giftCardId, storeId: card.storeId, by, key },
      },
      { stripeAccount: card.stripe!.accountId, idempotencyKey: key }
    );
    return "OK";
  } catch (err) {
    log.error({ err, cardId: card.giftCardId }, "[gift cards] Stripe refused a refund");
    try {
      if ((await refundsOf(card)).some((r) => r.metadata?.key === key && COUNTS.includes(r.status ?? ""))) return "OK";
    } catch (e) {
      // A disconnected account can't have made it either.
      if (!(err instanceof Stripe.errors.StripeInvalidRequestError || err instanceof Stripe.errors.StripePermissionError)) {
        log.error({ err: e, cardId: card.giftCardId }, "[gift cards] refund not confirmed: check it in Stripe");
        return "UNKNOWN";
      }
    }
    await restoreGiftCardRefund(card, amount, key, Date.now());
    return "REFUSED";
  }
}

/* ---------------- Sweeper: webhooks that never came ---------------- */

const MARGIN_MS = 15 * 60_000;
export async function sweepPendingGiftCards(now = Date.now()): Promise<{ paid: number; failed: number }> {
  const r = { paid: 0, failed: 0 };
  const rows = await listStalePendingGiftCards(now - ORDER_CHECKOUT_LIFETIME_S * 1000 - MARGIN_MS);
  if (rows.length === 0) return r;
  const stripe = await getStripe();
  for (const row of rows) {
    try {
      const card = await getGiftCard(row.storeId, row.giftCardId);
      if (card?.status === "PENDING") {
        const opts = { stripeAccount: card.stripe!.accountId };
        const session = await stripe.checkout.sessions.retrieve(card.stripe!.checkoutSessionId, {}, opts).catch((e) => {
          if (e?.code === "resource_missing") return null;
          throw e;
        });
        if (session?.status === "open") {
          await stripe.checkout.sessions.expire(session.id, {}, opts);
          await deletePendingGiftCard(card);
        } else if (session?.status === "complete") {
          const pi = await stripe.paymentIntents.retrieve(idOf(session.payment_intent), {}, opts);
          if (pi.status === "succeeded") {
            log.warn(`[gift cards] card ${card.giftCardId} was paid but its webhook never came`);
            await giftCardPaid(card, pi.id);
            r.paid++;
          } else if (pi.status === "canceled" || pi.status === "requires_payment_method") await deletePendingGiftCard(card);
          else continue; // a bank debit on its way
        } else await deletePendingGiftCard(card);
      }
      await deleteGiftCardRow(row);
    } catch (err) {
      r.failed++;
      log.error({ err, cardId: row.giftCardId }, "[gift cards] pending card couldn't be checked");
    }
  }
  return r;
}
