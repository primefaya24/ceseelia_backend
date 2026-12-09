import Stripe from "stripe";
import { storeUrl } from "../core/store-url";
import { Quote } from "../core/pricing";
import { getStripe } from "./stripe";
import { allocate } from "../core/rewards";
import { pickText } from "../core/made-to-order";

/*
 * The shopper's Checkout Session for an order (5.4c): a **direct charge on the store's connected
 * account** (Stripe Connect Standard), with the platform fee taken from the merchant as
 * `application_fee_amount`. The amounts are exactly the server's quote:
 *   - one Stripe line per order line, quantity 1, for the line's total after discount (a line's
 *     discount is rounded per line, so total ÷ quantity isn't always whole cents);
 *   - delivery as its own line;
 *   - each tax part as its own line, unless the prices already include tax.
 * So the session's total is the quote's total. **Never** `automatic_tax` or `tax_id_collection`:
 * the merchant may have Stripe Tax on their own account, and it would tax the shopper twice.
 */
type LineItem = Stripe.Checkout.SessionCreateParams.LineItem;

const line = (currency: string, name: string, amount: number): LineItem => ({
  quantity: 1,
  price_data: { currency: currency.toLowerCase(), unit_amount: amount, product_data: { name: name.slice(0, 250) } },
});

export function checkoutLineItems(quote: Quote): LineItem[] {
  // L.7: Stripe has no negative lines, so a rewards discount is spread over the items to the cent.
  const off = allocate(quote.rewardsMinor ?? 0, quote.lines.map((l) => l.totalMinor));
  const items: LineItem[] = quote.lines.map((l, i) => {
    const picks = l.params.map(pickText).filter(Boolean).join(" · ");
    const name = `${l.itemName}${picks ? ` (${picks})` : ""}${l.quantity > 1 ? ` × ${l.quantity}` : ""}${off[i] ? " (rewards applied)" : ""}`;
    return line(quote.currency, name, l.totalMinor - off[i]);
  });
  if (quote.deliveryMinor > 0) items.push(line(quote.currency, "Delivery", quote.deliveryMinor));
  if (!quote.pricesIncludeTax) {
    for (const t of quote.taxLines) if (t.minor > 0) items.push(line(quote.currency, `${t.label} ${t.percent}%`, t.minor));
  }
  return items;
}

export const sumLineItems = (items: LineItem[]) =>
  items.reduce((sum, i) => sum + (i.price_data?.unit_amount ?? 0) * (i.quantity ?? 1), 0);

/** Stripe's lowest charge (≈ 0.50 in CAD, USD, AUD). */
export const MIN_CHARGE_MINOR = 50;
/**
 * Stage X: the least a gift card leaves to pay by bank card. Stripe's 0.50 counts after converting to
 * the account's own currency (0.50 AUD is 0.47 CAD: refused), so 1.00 leaves room. The webapp mirrors it.
 */
export const MIN_AFTER_GIFT_CARD_MINOR = 100;
/** How long the shopper has to pay (Stripe's minimum is 30 minutes). */
export const ORDER_CHECKOUT_LIFETIME_S = 30 * 60;

export function orderSessionParams(input: {
  orderId: string;
  storeId: string;
  storeSlug: string;
  quote: Quote;
  feeMinor: number;
  customerEmail: string;
  /** Stage X: what a gift card already paid of the total. */
  giftCard?: { orderCode: string; amountMinor: number };
  /** Stage Y: paying a price from a conversation, so "back" returns to it. */
  offer?: { offerId: string; conversationId: string };
  now?: number;
}): Stripe.Checkout.SessionCreateParams {
  const metadata = { orderId: input.orderId, storeId: input.storeId };
  return {
    mode: "payment",
    // With a gift card, one line for what's left: Stripe has no negative lines, and spreading the
    // card over items and tax would show prices and tax that aren't the order's.
    line_items: input.giftCard
      ? [line(input.quote.currency, `Order ${input.giftCard.orderCode} (rest after gift card)`, input.quote.totalMinor - input.giftCard.amountMinor)]
      : checkoutLineItems(input.quote),
    customer_email: input.customerEmail,
    client_reference_id: input.orderId,
    metadata,
    // No fee (Lumina, or a custom 0 deal): leave the field out rather than send 0 (Q.3b).
    payment_intent_data: input.feeMinor > 0 ? { application_fee_amount: input.feeMinor, metadata } : { metadata },
    // The status token stays in the shopper's browser; it never goes to Stripe.
    // The store's own address (9.8 phase 1); an old one after a rename still finds the order.
    success_url: storeUrl(input.storeSlug, `/order/${input.orderId}?paid=1`),
    cancel_url: storeUrl(input.storeSlug, `/checkout?cancelled=${input.orderId}${input.offer ? `&offer=${input.offer.offerId}&c=${input.offer.conversationId}` : ""}`),
    expires_at: Math.floor((input.now ?? Date.now()) / 1000) + ORDER_CHECKOUT_LIFETIME_S,
  };
}

export async function createOrderCheckout(
  params: Stripe.Checkout.SessionCreateParams,
  stripeAccount: string,
  orderId: string
): Promise<{ sessionId: string; url: string }> {
  const stripe = await getStripe();
  const session = await stripe.checkout.sessions.create(params, {
    stripeAccount,
    idempotencyKey: `ceseelia-order-${orderId}`,
  });
  if (!session.url) throw new Error("Checkout returned no URL");
  return { sessionId: session.id, url: session.url };
}

/* Best effort: close a session whose order couldn't be saved, so it can't be paid. */
export async function expireOrderCheckout(sessionId: string, stripeAccount: string): Promise<void> {
  try {
    const stripe = await getStripe();
    await stripe.checkout.sessions.expire(sessionId, {}, { stripeAccount });
  } catch {
    // already expired or completed: the webhook finds no order and leaves it
  }
}
