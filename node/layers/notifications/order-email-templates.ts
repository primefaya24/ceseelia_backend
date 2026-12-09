import { StoreOrder, StoreOrderStatus } from "../core/interfaces/store";
import { pickText } from "../core/made-to-order";
import { trackingView } from "../core/tracking";
import { escapeHtml } from "../core/utils/validation";

/*
 * Order emails (progress.md 6.5), as pure functions: subject + HTML, no I/O. Sent by
 * `order-emails.ts`. Plain, table-free HTML with inline styles so it reads in every client.
 * Shopper emails come "from" the store (`<Store> via Ceseelia`, replies to the store's email);
 * the platform fee is never shown to shoppers (5.1).
 */

export interface EmailStore {
  storeName: string;
  /** The store's contact email (Reply-To for shopper emails), or "". */
  storeEmail: string;
  pickupAddress: string;
  /** The store's tax registration number for receipts, or "". */
  taxNumber?: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
}

const LOCALES: Record<string, string> = { CAD: "en-CA", USD: "en-US", AUD: "en-AU" };

/* What a tax registration number is called where the store sells (by the order's currency). */
export function taxNumberLabel(currency: string): string {
  if (currency === "CAD") return "GST/HST no.";
  if (currency === "AUD") return "ABN";
  return "Tax ID";
}

export function money(minor: number, currency: string): string {
  try {
    return new Intl.NumberFormat(LOCALES[currency] ?? "en-CA", { style: "currency", currency }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

const e = escapeHtml;
export const p = (html: string) => `<p style="margin:0 0 12px">${html}</p>`;
export const button = (href: string, label: string) =>
  `<p style="margin:20px 0"><a href="${e(href)}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#111827;color:#ffffff;text-decoration:none;font-weight:600">${e(label)}</a></p>`;

export function layout(title: string, body: string, footer: string): string {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px">
<h1 style="margin:0 0 16px;font-size:20px">${title}</h1>
${body}
</div>
<p style="max-width:560px;margin:12px auto 0;font-size:12px;color:#6b7280">${footer}</p>
</body></html>`;
}

export const shopperFooter = (store: EmailStore) =>
  `${e(store.storeName)} uses Ceseelia for online orders.${store.storeEmail ? " Reply to this email to reach the store." : ""}`;

function linesTable(o: StoreOrder, withTotals: boolean): string {
  const c = o.storeOrderCurrency;
  const row = (left: string, right: string, strong = false) =>
    `<tr><td style="padding:4px 0;${strong ? "font-weight:700" : ""}">${left}</td><td style="padding:4px 0;text-align:right;white-space:nowrap;${strong ? "font-weight:700" : ""}">${right}</td></tr>`;
  const items = o.storeOrderLines
    .map((l) => {
      const picks = l.params.map(pickText).filter(Boolean).join(" · ");
      return row(`${l.quantity} × ${e(l.itemName)}${picks ? `<br><span style="color:#6b7280;font-size:13px">${e(picks)}</span>` : ""}`, money(l.totalMinor, c));
    })
    .join("");
  let totals = "";
  if (withTotals) {
    // The lines are after their discounts, so the subtotal is too; the saving is shown apart.
    totals += row("Subtotal", money(o.storeOrderSubtotalMinor - o.storeOrderDiscountMinor, c));
    if (o.storeOrderDiscountMinor > 0) totals += row(`<span style="color:#047857">You saved</span>`, `<span style="color:#047857">${money(o.storeOrderDiscountMinor, c)}</span>`);
    const rewards = o.storeOrderRewards?.rewardsMinor ?? 0;
    if (rewards > 0) totals += row(`<span style="color:#047857">Rewards</span>`, `<span style="color:#047857">−${money(rewards, c)}</span>`);
    if (o.storeOrderDeliveryMinor > 0) totals += row("Delivery", money(o.storeOrderDeliveryMinor, c));
    for (const t of o.storeOrderTaxLines ?? []) {
      if (t.minor > 0) totals += row(`${e(t.label)} ${t.percent}%${o.storeOrderPricesIncludeTax ? " (included)" : ""}`, money(t.minor, c));
    }
    totals += row("Total", money(o.storeOrderTotalMinor, c), true);
    const gift = o.storeOrderGiftCard; // Stage X
    if (gift) totals += row(`Paid with gift card ending ${e(gift.last4)}`, money(gift.amountMinor, c));
    if (gift && o.storeOrderTotalMinor > gift.amountMinor) totals += row("Paid by card", money(o.storeOrderTotalMinor - gift.amountMinor, c));
  }
  return `<table style="width:100%;border-collapse:collapse;margin:0 0 16px;font-size:14px">${items}${
    totals ? `<tr><td colspan="2" style="border-top:1px solid #e5e7eb;padding-top:4px"></td></tr>${totals}` : ""
  }</table>`;
}

function fulfilment(o: StoreOrder, store: EmailStore): string {
  if (o.storeOrderType === "DELIVERY" && o.storeOrderAddress) {
    const a = o.storeOrderAddress;
    return p(`<strong>Delivering to:</strong><br>${e(a.line1)}${a.line2 ? `, ${e(a.line2)}` : ""}<br>${e(a.city)}, ${e(a.region)} ${e(a.postalCode)}<br>${e(a.country)}`);
  }
  return p(`<strong>Pickup</strong>${store.pickupAddress ? ` at ${e(store.pickupAddress)}` : ""}. The store will let you know when it's ready.`);
}

/** Stage AA: "Tue, Dec 16" for a YYYY-MM-DD date. */
export function shipDate(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime())
    ? date
    : d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

/** Stage AA: "Tue, Dec 16 – Thu, Dec 18" (one date when both are the same). */
export function shipRange(r: { from: string; to: string }): string {
  return r.from === r.to ? shipDate(r.to) : `${shipDate(r.from)} – ${shipDate(r.to)}`;
}

/* The shopper's receipt, once the order is paid. */
export function receiptEmail(o: StoreOrder, store: EmailStore, orderUrl: string): RenderedEmail {
  return {
    subject: `Your order ${o.storeOrderCode} from ${store.storeName}`,
    html: layout(
      `Thanks for your order, ${e(o.storeOrderCustomer.name.split(" ")[0] || "there")}!`,
      [
        p(`<strong>${e(store.storeName)}</strong> has your order <strong>${e(o.storeOrderCode)}</strong>, and your payment went through.`),
        linesTable(o, true),
        o.storeOrderShipBy ? p(`<strong>Made to order:</strong> estimated to ${o.storeOrderType === "DELIVERY" ? "ship" : "be ready"} ${e(shipRange(o.storeOrderShipBy))}.`) : "",
        fulfilment(o, store),
        o.storeOrderNote ? p(`<strong>Your note:</strong> ${e(o.storeOrderNote)}`) : "",
        store.taxNumber ? p(`<span style="color:#6b7280;font-size:13px">${e(store.storeName)} ${taxNumberLabel(o.storeOrderCurrency)} ${e(store.taxNumber)}</span>`) : "",
        button(orderUrl, "View your order"),
        p(`<span style="color:#6b7280;font-size:13px">Your receipt is attached as a PDF. Keep this email: the link shows your order on any device. Don't share it.</span>`),
      ].join(""),
      shopperFooter(store)
    ),
  };
}

/* W.3: the parcel's carrier, number and link, when the store gave them. */
function trackingBlock(o: StoreOrder): string {
  const t = trackingView(o.storeOrderTracking);
  if (!t) return "";
  return (
    p(`<strong>${e(t.carrierName)}</strong> tracking number: <strong>${e(t.number)}</strong>`) +
    (t.url ? p(`<a href="${e(t.url)}">Track your package</a>. It can take a day for the first update to show.`) : "")
  );
}

/* Which merchant steps the shopper hears about (6.5): pickup ready, delivery on its way. */
export function statusEmailFor(o: Pick<StoreOrder, "storeOrderType">, to: StoreOrderStatus): "READY" | "SHIPPED" | null {
  if (to === "READY" && o.storeOrderType === "PICKUP") return "READY";
  if (to === "SHIPPED" && o.storeOrderType === "DELIVERY") return "SHIPPED";
  return null;
}

export function statusEmail(o: StoreOrder, store: EmailStore, kind: "READY" | "SHIPPED", orderUrl: string): RenderedEmail {
  const ready = kind === "READY";
  // W.4: a delivery the merchant drops off.
  const way = o.storeOrderDeliveryKind === "LOCAL" ? "out for delivery" : "on its way";
  return {
    subject: ready ? `Your order ${o.storeOrderCode} is ready for pickup` : `Your order ${o.storeOrderCode} is ${way}`,
    html: layout(
      ready ? "Your order is ready for pickup" : `Your order is ${way}`,
      [
        p(
          ready
            ? `<strong>${e(store.storeName)}</strong> has order <strong>${e(o.storeOrderCode)}</strong> ready for you${store.pickupAddress ? ` at ${e(store.pickupAddress)}` : ""}. Mention the code when you pick it up.`
            : `<strong>${e(store.storeName)}</strong> ${o.storeOrderDeliveryKind === "LOCAL" ? "is on the way with" : "has sent"} order <strong>${e(o.storeOrderCode)}</strong>.`
        ),
        ready ? "" : trackingBlock(o),
        linesTable(o, false),
        button(orderUrl, "View your order"),
        // L.7: the same link is how a buyer reviews the order (it proves they bought it).
        p(`Once you have it, you can review your order from that page. Only customers can review ${e(store.storeName)}.`),
      ].join(""),
      shopperFooter(store)
    ),
  };
}

/* A refund reached the order (ours or from the store's Stripe dashboard). */
export function refundEmail(o: StoreOrder, store: EmailStore, amountMinor: number, full: boolean, orderUrl: string): RenderedEmail {
  const c = o.storeOrderCurrency;
  const refunded = o.storeOrderRefundedMinor ?? amountMinor;
  return {
    subject: full ? `Your order ${o.storeOrderCode} was refunded` : `A refund of ${money(amountMinor, c)} for order ${o.storeOrderCode}`,
    html: layout(
      full ? "Your order was refunded" : "You've been refunded part of your order",
      [
        p(`<strong>${e(store.storeName)}</strong> refunded <strong>${money(amountMinor, c)}</strong> for order <strong>${e(o.storeOrderCode)}</strong>${
          full ? "" : `, ${money(refunded, c)} of ${money(o.storeOrderTotalMinor, c)} so far`
        }.`),
        o.storeOrderGiftCard
          ? p(
              o.storeOrderGiftCard.amountMinor >= o.storeOrderTotalMinor
                ? `It's back on your gift card ending ${e(o.storeOrderGiftCard.last4)}, ready to use.`
                : `What you paid by card is refunded first, and banks usually take 5–10 business days to show it. ${
                    o.storeOrderGiftCard.refundedMinor > 0 ? `${money(o.storeOrderGiftCard.refundedMinor, c)} is back on` : "Anything more goes back on"
                  } your gift card ending ${e(o.storeOrderGiftCard.last4)}.`
            )
          : p(`It goes back to the card or account you paid with. Banks usually take 5–10 business days to show it.`),
        button(orderUrl, "View your order"),
      ].join(""),
      shopperFooter(store)
    ),
  };
}

/* The store's new-order alert, to each member. No shopper link; the dashboard has it all. */
export function newOrderEmail(o: StoreOrder, store: EmailStore, dashboardUrl: string): RenderedEmail {
  const c = o.storeOrderCurrency;
  return {
    subject: `New order ${o.storeOrderCode}: ${money(o.storeOrderTotalMinor, c)} (${o.storeOrderType === "DELIVERY" ? "delivery" : "pickup"})`,
    html: layout(
      `New order ${e(o.storeOrderCode)}`,
      [
        p(`<strong>${e(o.storeOrderCustomer.name)}</strong> paid <strong>${money(o.storeOrderTotalMinor, c)}</strong> for a ${o.storeOrderType === "DELIVERY" ? "delivery" : "pickup"} order at ${e(store.storeName)}.`),
        o.storeOrderStockShortfall
          ? p(`<strong style="color:#b91c1c">Something in this order ran out of stock</strong> before the payment landed. Restock and fulfil it, or refund the customer.`)
          : "",
        linesTable(o, true),
        o.storeOrderShipBy ? p(`<strong>${o.storeOrderType === "DELIVERY" ? "Ship" : "Ready"} by ${e(shipDate(o.storeOrderShipBy.to))}</strong> (the latest date the customer was given).`) : "",
        o.storeOrderNote ? p(`<strong>Note:</strong> ${e(o.storeOrderNote)}`) : "",
        button(dashboardUrl, "Open the order"),
      ].join(""),
      `You get this because you're a member of ${e(store.storeName)} on Ceseelia.`
    ),
  };
}

/* An admin's review decision on Go Live (P.8), to the store's admins. */
export function reviewDecisionEmail(storeName: string, approved: boolean, message: string, storefrontUrl: string): RenderedEmail {
  return {
    subject: approved ? `${storeName} was approved: you can go live` : `${storeName} needs changes before it can go live`,
    html: layout(
      approved ? "Your store was approved" : "Your store needs some changes",
      [
        approved
          ? p(`We reviewed <strong>${e(storeName)}</strong> and it's good to go. Press <strong>Go live</strong> again to choose your plan and open the store.`)
          : p(`We reviewed <strong>${e(storeName)}</strong> and it can't go live yet.`),
        message ? p(`<strong>From the Ceseelia team:</strong><br><span style="white-space:pre-wrap">${e(message)}</span>`) : "",
        !approved ? p(`Make the changes, then press <strong>Go live</strong> again.`) : "",
        button(storefrontUrl, "Open your store"),
      ].join(""),
      "Reply to this email if you have questions."
    ),
  };
}

/*
 * Stage U.4: the yearly plan renews soon, to the person who pays for it. The amount is the
 * upcoming invoice's total (tax included).
 */
export function renewalReminderEmail(r: {
  storeName: string;
  planName: string;
  totalMinor: number;
  currency: string;
  renewsOn: string | null;
  billingUrl: string;
}): RenderedEmail {
  const store = r.storeName || "your store";
  const when = r.renewsOn ? `on <strong>${e(r.renewsOn)}</strong>` : "soon";
  return {
    subject: `Your Ceseelia ${r.planName} plan renews ${r.renewsOn ? `on ${r.renewsOn}` : "soon"}`,
    html: layout(
      "Your yearly plan renews soon",
      [
        p(`The <strong>${e(r.planName)}</strong> plan for <strong>${e(store)}</strong> renews ${when}.`),
        p(`We'll charge <strong>${money(r.totalMinor, r.currency)} ${e(r.currency)}</strong> for the next year, taxes included, to the card on file.`),
        p(`Nothing to do if you'd like to keep selling. To change plans or stop the renewal, open <strong>Plan &amp; billing</strong> before that date. If you cancel, your store stays live until the paid year ends. Fees already paid aren't refunded.`),
        button(r.billingUrl, "Open Plan & billing"),
      ].join(""),
      "You're getting this because you pay for a Ceseelia plan. Reply to this email if you have questions."
    ),
  };
}

/* L.7: the code that proves a shopper owns their rewards email. No link, so it can't be phished into a login page. */
export function rewardsCodeEmail(storeName: string, code: string, minutes: number): RenderedEmail {
  return {
    subject: `${code} is your ${storeName} rewards code`,
    html: layout(
      "Your rewards code",
      [
        p(`Enter this code at <strong>${e(storeName)}</strong> to see and use your rewards points:`),
        `<p style="margin:0 0 16px;font-size:32px;font-weight:700;letter-spacing:6px">${e(code)}</p>`,
        p(`It works once, for ${minutes} minutes. Never share it: ${e(storeName)} and Ceseelia will never ask you for it.`),
        p(`If you didn't ask for a code, ignore this email. Nobody can use your points without it.`),
      ].join(""),
      `Sent by Ceseelia for ${e(storeName)}.`
    ),
  };
}

/* L.10: messages. No message text in any of these (it stays on Ceseelia, behind the link). */
const about = (orderCode: string | null) => (orderCode ? ` about order #${orderCode}` : "");

/** The shopper started a conversation from Contact us: their link to it. */
export function inquiryStartedEmail(store: EmailStore, link: string, custom = false): RenderedEmail {
  return {
    subject: custom ? `Your custom order request to ${store.storeName}` : `Your message to ${store.storeName}`,
    html: layout(
      custom ? "Your request was sent" : "Your message was sent",
      [
        p(`We've passed your ${custom ? "custom order request" : "message"} to <strong>${e(store.storeName)}</strong>. We'll email you when they reply.`),
        p(`You can see the conversation and add to it any time:`),
        button(link, "Open the conversation"),
        p(`<span style="color:#6b7280;font-size:13px">Keep this email: the button is your private link. Don't forward it.</span>`),
      ].join(""),
      `Sent by Ceseelia for ${e(store.storeName)}. If you didn't write to this store, ignore this email.`
    ),
  };
}

/** Stage Y: the store sent a price for a custom order. */
export function offerEmail(store: EmailStore, offer: { title: string; note: string; amountMinor: number; currency: string; expiresAt: number }, link: string): RenderedEmail {
  const until = new Date(offer.expiresAt).toLocaleDateString("en-CA", { month: "long", day: "numeric", timeZone: "UTC" });
  return {
    subject: `${store.storeName} sent you a price: ${money(offer.amountMinor, offer.currency)}`,
    html: layout(
      "Your price is ready",
      [
        p(`<strong>${e(store.storeName)}</strong> sent you a price for your order.`),
        p(`<strong>${e(offer.title)}</strong><br>${money(offer.amountMinor, offer.currency)} ${e(offer.currency)}`),
        offer.note ? p(e(offer.note).replace(/\n/g, "<br>")) : "",
        p(`Delivery and tax, if any, are worked out at checkout. You can pay until ${until}.`),
        button(link, "See it and pay"),
        p(`<span style="color:#6b7280;font-size:13px">The button is your private link to this conversation. Don't forward it.</span>`),
      ].join(""),
      `Sent by Ceseelia for ${e(store.storeName)}. Reply on the conversation page: replies to this email aren't read.`
    ),
  };
}

/** The store replied (one email until the shopper has read it). */
export function messageReplyEmail(store: EmailStore, orderCode: string | null, link: string): RenderedEmail {
  return {
    subject: `${store.storeName} replied to you${about(orderCode)}`,
    html: layout(
      "You have a new message",
      [
        p(`<strong>${e(store.storeName)}</strong> sent you a message${e(about(orderCode))}.`),
        button(link, "Read and reply"),
        p(`<span style="color:#6b7280;font-size:13px">The button is your private link to this conversation. Don't forward it.</span>`),
      ].join(""),
      `Sent by Ceseelia for ${e(store.storeName)}. Reply on the conversation page: replies to this email aren't read.`
    ),
  };
}

/** Stage Y: a custom order request came in. */
export function customRequestEmail(storeName: string, customerName: string, link: string): RenderedEmail {
  return {
    subject: `New custom order request from ${customerName}`,
    html: layout(
      "You have a custom order request",
      [
        p(`<strong>${e(customerName)}</strong> asked <strong>${e(storeName)}</strong> for a custom order. Reply with questions, or send a price they can pay.`),
        button(link, "See the request"),
        p(`<span style="color:#6b7280;font-size:13px">You can turn message emails off in Store front › Settings.</span>`),
      ].join(""),
      "Sent by Ceseelia."
    ),
  };
}

/** A shopper's message nobody at the store has read for 30 minutes. */
export function storeMessageAlertEmail(storeName: string, customerName: string, orderCode: string | null, link: string): RenderedEmail {
  return {
    subject: `New message from ${customerName}${about(orderCode)}`,
    html: layout(
      "A customer is waiting for a reply",
      [
        p(`<strong>${e(customerName)}</strong> sent <strong>${e(storeName)}</strong> a message${e(about(orderCode))} that nobody has read yet.`),
        button(link, "Open messages"),
        p(`<span style="color:#6b7280;font-size:13px">You can turn these emails off in Store front › Settings.</span>`),
      ].join(""),
      "Sent by Ceseelia."
    ),
  };
}
