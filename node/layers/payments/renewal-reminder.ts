import Stripe from "stripe";
import { WEBAPP_URL } from "../../config";
import { PLANS, StorePlan } from "../core/plans";
import { isPaying } from "../core/billing";
import { log } from "../core/logger";
import { markEventProcessed, wasEventProcessed } from "../aws/dynamodb/dynamo-entities/order";
import { renewalReminderEmail } from "../notifications/order-email-templates";
import { send, storeFor } from "../notifications/order-emails";
import { retrieveSubscriptionSnapshot } from "./billing";
import { getStripe } from "./stripe";

/*
 * The yearly renewal reminder (Stage U.4, owner 2026-12-02). Stripe sends `invoice.upcoming` a set
 * number of days before a subscription renews (Dashboard › Billing › Subscriptions and emails ›
 * "Upcoming renewal events": 30 days). We email the person who pays for the plan: which plan,
 * how much with tax, when, and that cancelling before then stops the renewal (fees already paid
 * aren't refunded).
 *
 * Not sent for a subscription that is cancelling, isn't paying, or isn't one of our plans. Once
 * per event (`STRIPE_EVENT#<id>`, kept after the email goes); a failed send throws so the webhook
 * answers 500 and Stripe retries.
 */
export type ReminderOutcome = "SENT" | "DUPLICATE" | "NOT_A_PLAN" | "CANCELLING" | "NOT_PAYING" | "NO_EMAIL";

const subscriptionOfInvoice = (invoice: Stripe.Invoice): string | null => {
  const sub = (invoice as unknown as { parent?: { subscription_details?: { subscription?: unknown } } | null }).parent
    ?.subscription_details?.subscription;
  return typeof sub === "string" ? sub : sub && typeof (sub as { id?: unknown }).id === "string" ? (sub as { id: string }).id : null;
};

/** The renewal date as merchants read it ("January 5, 2027"). */
export function renewalDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }).format(ms);
}

export async function sendRenewalReminder(event: Stripe.Event): Promise<ReminderOutcome> {
  const invoice = event.data.object as Stripe.Invoice;
  const subscriptionId = subscriptionOfInvoice(invoice);
  if (!subscriptionId) return "NOT_A_PLAN";
  if (await wasEventProcessed(event.id)) return "DUPLICATE";

  const snap = await retrieveSubscriptionSnapshot(subscriptionId);
  const storeId = snap?.metadata.storeId;
  if (!snap || !snap.plan || !storeId) return "NOT_A_PLAN";
  if (snap.cancelAtPeriodEnd) return "CANCELLING";
  if (!isPaying(snap.status)) return "NOT_PAYING";

  let to = invoice.customer_email?.trim() ?? "";
  if (!to && typeof invoice.customer === "string") {
    const stripe = await getStripe();
    const customer = await stripe.customers.retrieve(invoice.customer);
    to = (!("deleted" in customer && customer.deleted) && (customer as Stripe.Customer).email?.trim()) || "";
  }
  if (!to) {
    log.error({ storeId, subscriptionId }, "[renewal reminder] no email on the billing customer");
    return "NO_EMAIL";
  }

  const renewsAt = snap.currentPeriodEnd ?? (invoice.next_payment_attempt ? invoice.next_payment_attempt * 1000 : null);
  // A downgrade waiting for the renewal (Q.4) is what the renewal charges.
  const plan: StorePlan = snap.pending && renewsAt && snap.pending.at <= renewsAt ? snap.pending.plan : snap.plan;
  const store = await storeFor(storeId);
  const email = renewalReminderEmail({
    storeName: store.storeName,
    planName: PLANS[plan].name,
    totalMinor: invoice.total ?? invoice.amount_due ?? 0,
    currency: (invoice.currency || snap.currency).toUpperCase(),
    renewsOn: renewsAt ? renewalDate(renewsAt) : null,
    billingUrl: `${WEBAPP_URL.replace(/\/$/, "")}/store/storefront/${storeId}?tab=0&card=plan-billing`,
  });
  const sent = await send(to, "Ceseelia", email);
  if (!sent) throw new Error(`renewal reminder for ${subscriptionId} wasn't sent`);
  await markEventProcessed(event.id, event.type);
  return "SENT";
}
