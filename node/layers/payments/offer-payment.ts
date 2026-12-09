import { Offer } from "../core/offers";
import { cancelPendingOrder, getOrderById } from "../aws/dynamodb/dynamo-entities/order";
import { getStripe } from "./stripe";

/*
 * Stage Y: an offer is paid once. Before a new checkout for it (or withdrawing it), the order from an
 * earlier try is settled: its Stripe page is closed first, so it can't be paid later.
 *   FREE: nothing can pay it any more. PAID: it's paid. PAYING: the payment is going through now.
 */
export async function settleOfferOrder(offer: Offer): Promise<"FREE" | "PAID" | "PAYING"> {
  const order = offer.orderId ? await getOrderById(offer.orderId) : null;
  if (!order) return "FREE";
  if (typeof order.storeOrderPaidAt === "number") return "PAID";
  if (order.storeOrderStatus !== "PENDING_PAYMENT") return "FREE";
  const { accountId, checkoutSessionId } = order.storeOrderStripe;
  if (!checkoutSessionId) return "PAYING"; // a gift card is paying all of it
  const sessions = (await getStripe()).checkout.sessions;
  try {
    await sessions.expire(checkoutSessionId, {}, { stripeAccount: accountId });
  } catch {
    // Already paid, or already expired.
    const session = await sessions.retrieve(checkoutSessionId, {}, { stripeAccount: accountId });
    if (session.status !== "expired") return "PAYING";
  }
  await cancelPendingOrder(order, "PAYMENT_EXPIRED");
  return "FREE";
}
