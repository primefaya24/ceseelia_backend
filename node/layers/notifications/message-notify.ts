import { WEBAPP_URL } from "../../config";
import { storeUrl } from "../core/store-url";
import { log } from "../core/logger";
import { addOrderLinkTokenHash, getOrderById, newStatusToken } from "../aws/dynamodb/dynamo-entities/order";
import { listStoreMembers } from "../aws/dynamodb/dynamo-entities/membership";
import {
  Conversation,
  addConversationToken,
  claimCustomerEmail,
  deleteDueStoreEmail,
  firstStoreEmailSk,
  getConversation,
  listDueStoreEmails,
  newConversationToken,
} from "../aws/dynamodb/dynamo-entities/conversation";
import { Offer } from "../core/offers";
import { customRequestEmail, inquiryStartedEmail, RenderedEmail, messageReplyEmail, offerEmail, storeMessageAlertEmail } from "./order-email-templates";
import { send, shopperFrom, storeFor } from "./order-emails";
import { pushToUser } from "./web-push";

/*
 * Message notifications (progress.md L.10). Best effort: nothing here throws.
 *   shopper writes → web push to the store's members now; an email to the store if it's still
 *     unread after 30 minutes (the sweep below; Settings can turn it off).
 *   store writes   → an email to the shopper with a fresh private link, once until they've read it.
 *   inquiry starts → the shopper gets their link by email (also proves the address is theirs).
 *   custom order request (Stage Y) → the store's email goes out at once; the 30-minute one stays
 *     queued only if that fails.
 *   store sends a price (Stage Y) → always an email, with the price.
 * Other emails carry no message text.
 */
const base = () => WEBAPP_URL.replace(/\/$/, "");

/** Where the merchant reads a conversation. */
export const storeMessagesUrl = (storeId: string, conversationId: string) =>
  `${base()}/store/messages/${storeId}?c=${conversationId}`;

/* A fresh private link to the conversation for the shopper (the order page for an order's). */
export async function shopperConversationLink(c: Conversation, storeSlug: string): Promise<string> {
  if (c.kind === "ORDER" && c.orderId) {
    const order = await getOrderById(c.orderId);
    if (!order) throw new Error("Order not found");
    const { token, hash } = newStatusToken();
    await addOrderLinkTokenHash(order, hash);
    return `${storeUrl(storeSlug, `/order/${c.orderId}?messages=1`)}#t=${token}`;
  }
  const { token, hash } = newConversationToken();
  await addConversationToken(c.storeId, c.conversationId, hash);
  return `${storeUrl(storeSlug, `/messages/${c.conversationId}`)}#t=${token}`;
}

/** A shopper wrote: push to the members' browsers. */
export async function notifyStoreOfMessage(c: Conversation, storeName: string): Promise<void> {
  try {
    const members = await listStoreMembers(c.storeId);
    const payload = {
      title: [c.custom && c.messageCount <= 2 ? "Custom order request" : "New message", storeName].filter(Boolean).join(" · "),
      body: `${c.customerName}${c.orderCode ? ` · order #${c.orderCode}` : ""}: ${c.preview}`.slice(0, 160),
      url: `/store/messages/${c.storeId}?c=${c.conversationId}`,
      tag: `convo-${c.conversationId}`,
    };
    await Promise.all(members.map((m) => pushToUser(m.userId, payload)));
  } catch (e) {
    log.error({ err: e, storeId: c.storeId, conversationId: c.conversationId }, "[messages] push failed");
  }
}

/** The store wrote: email the shopper, unless they already have an unread notice. */
export async function notifyShopperOfReply(c: Conversation, now = Date.now()): Promise<void> {
  try {
    if (!c.customerEmail || c.status === "BLOCKED") return;
    if (!(await claimCustomerEmail(c.storeId, c.conversationId, now))) return;
    const store = await storeFor(c.storeId);
    const link = await shopperConversationLink(c, store.storeSlug);
    await send(c.customerEmail, shopperFrom(store), messageReplyEmail(store, c.orderCode, link));
  } catch (e) {
    log.error({ err: e, storeId: c.storeId, conversationId: c.conversationId }, "[messages] reply email failed");
  }
}

/** Stage Y: a price is always emailed, even with an earlier message still unread. */
export async function notifyShopperOfOffer(c: Conversation, offer: Offer, now = Date.now()): Promise<void> {
  try {
    if (!c.customerEmail || c.status === "BLOCKED") return;
    await claimCustomerEmail(c.storeId, c.conversationId, now);
    const store = await storeFor(c.storeId);
    const link = await shopperConversationLink(c, store.storeSlug);
    await send(c.customerEmail, shopperFrom(store), offerEmail(store, offer, link));
  } catch (e) {
    log.error({ err: e, storeId: c.storeId, conversationId: c.conversationId }, "[messages] offer email failed");
  }
}

/* The members and the store's own address, each once. True when at least one went out. */
async function emailStore(c: Conversation, store: Awaited<ReturnType<typeof storeFor>>, email: RenderedEmail): Promise<boolean> {
  const members = await listStoreMembers(c.storeId);
  const to = [...new Set([...members.map((m) => m.email), store.storeEmail].map((a) => a.trim().toLowerCase()).filter(Boolean))];
  return (await Promise.all(to.map((a) => send(a, "Ceseelia", email)))).some(Boolean);
}

/** Stage Y: a new custom order request is a sale waiting, so the store hears at once. */
export async function emailStoreOfRequest(c: Conversation): Promise<void> {
  try {
    const store = await storeFor(c.storeId);
    if (!store.emailMessageAlerts) return;
    const sent = await emailStore(c, store, customRequestEmail(store.storeName, c.customerName, storeMessagesUrl(c.storeId, c.conversationId)));
    if (sent) await deleteDueStoreEmail(firstStoreEmailSk(c));
  } catch (e) {
    log.error({ err: e, storeId: c.storeId, conversationId: c.conversationId }, "[messages] request email failed");
  }
}

/** An inquiry was started: the shopper's link, by email. */
export async function sendInquiryLink(c: Conversation): Promise<void> {
  try {
    const store = await storeFor(c.storeId);
    const link = await shopperConversationLink(c, store.storeSlug);
    await send(c.customerEmail, shopperFrom(store), inquiryStartedEmail(store, link, c.custom));
  } catch (e) {
    log.error({ err: e, storeId: c.storeId, conversationId: c.conversationId }, "[messages] inquiry email failed");
  }
}

/*
 * Every minute: conversations whose first unread shopper message is 30 minutes old. Still
 * unread → email the members and the store's contact email (unless Settings turned it off).
 */
export async function sweepMessageEmails(now = Date.now()): Promise<{ sent: number; skipped: number; failed: number }> {
  const r = { sent: 0, skipped: 0, failed: 0 };
  for (const due of await listDueStoreEmails(now)) {
    try {
      const c = await getConversation(due.storeId, due.conversationId);
      const store = c && c.storeUnread > 0 && c.status === "OPEN" ? await storeFor(c.storeId) : null;
      if (!c || !store || !store.emailMessageAlerts) {
        r.skipped++;
      } else {
        await emailStore(c, store, storeMessageAlertEmail(store.storeName, c.customerName, c.orderCode, storeMessagesUrl(c.storeId, c.conversationId)));
        r.sent++;
      }
      await deleteDueStoreEmail(due.sk);
    } catch (e) {
      r.failed++;
      log.error({ err: e, storeId: due.storeId, conversationId: due.conversationId }, "[messages] store email failed");
    }
  }
  return r;
}
