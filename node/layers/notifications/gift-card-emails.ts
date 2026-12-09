import { formatGiftCode, GiftCard } from "../core/gift-cards";
import { storeUrl } from "../core/store-url";
import { getStorageImageUrl } from "../core/utils";
import { escapeHtml as e } from "../core/utils/validation";
import { claimGiftCardDue, clearGiftCardDue, deleteGiftCardRow, getGiftCard, listDueGiftCards, markGiftCardSent, rotateGiftCode } from "../aws/dynamodb/dynamo-entities/gift-card";
import { getPublicStoreSettings } from "../aws/dynamodb/dynamo-entities/store";
import { log } from "../core/logger";
import { send, shopperFrom, storeFor, StoreForEmail } from "./order-emails";
import { button, layout, money, p, RenderedEmail, shopperFooter } from "./order-email-templates";

/*
 * Gift card emails (Stage X): the card to whoever it's for, with a fresh code each time (only its
 * hash is kept, so an email can't be repeated), and the buyer's receipt, which never has the code.
 */
const MAX_TRIES = 12;
const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { dateStyle: "long", timeZone: "America/Edmonton" }).format(new Date(ms));

export function giftCardEmail(card: GiftCard, store: StoreForEmail, code: string, logoUrl: string): RenderedEmail {
  const from = card.source === "SOLD" && card.buyer.email.toLowerCase() !== card.recipient.email.toLowerCase() ? card.buyer.name : "";
  // After the first spend, an emailed-again card shows what's left.
  const amount = money(card.balanceMinor, card.currency);
  return {
    subject: from ? `${from} sent you a ${store.storeName} gift card` : `Your ${store.storeName} gift card`,
    html: layout(
      from ? `${e(from)} sent you a gift card` : "Here's your gift card",
      [
        `<div style="margin:0 0 20px;padding:24px;border-radius:16px;background:#111827;color:#ffffff;text-align:center">`,
        logoUrl ? `<img src="${e(logoUrl)}" alt="" width="56" height="56" style="border-radius:12px;background:#ffffff;object-fit:contain">` : "",
        `<p style="margin:8px 0 0;font-size:16px;font-weight:600">${e(store.storeName)}</p>`,
        `<p style="margin:12px 0;font-size:36px;font-weight:700">${amount} <span style="font-size:14px">${e(card.currency)}</span></p>`,
        `<p style="margin:0;padding:10px;border-radius:10px;background:#ffffff;color:#111827;font-family:Menlo,Consolas,monospace;font-size:18px;font-weight:700;letter-spacing:1px">${formatGiftCode(code)}</p></div>`,
        card.message ? p(`<span style="white-space:pre-wrap">“${e(card.message)}”</span>`) : "",
        p(`Enter the code at checkout, or show it at the store. Use it all at once or a bit at a time: it doesn't expire.`),
        store.storeSlug ? button(storeUrl(store.storeSlug), `Shop at ${store.storeName}`) : "",
        p(`<span style="color:#6b7280;font-size:13px">Anyone with this code can spend the card, so don't share it. It works only at ${e(store.storeName)}, when you pay in ${e(card.currency)}, and can't be exchanged for cash except where the law requires it. If you were sent this card before, only this newest code works.</span>`),
      ].join(""),
      shopperFooter(store)
    ),
  };
}

export function giftCardReceiptEmail(card: GiftCard, store: StoreForEmail, now: number): RenderedEmail {
  const later = card.deliverAt > now;
  return {
    subject: `Your gift card from ${store.storeName}`,
    html: layout(
      "Thanks, your payment went through",
      [
        p(`You bought a <strong>${money(card.startMinor, card.currency)} ${e(card.currency)}</strong> gift card for <strong>${e(store.storeName)}</strong>. No tax is charged on a gift card: it's charged when the card is spent.`),
        p(later ? `We'll email it to <strong>${e(card.recipient.email)}</strong> on ${day(card.deliverAt)}.` : `We've emailed it to <strong>${e(card.recipient.email)}</strong>.`),
        p(`Wrong address, or it didn't arrive? Contact ${e(store.storeName)} and they can send it again.`),
        p(`<span style="color:#6b7280;font-size:13px">Paid ${day(card.paidAt ?? now)}. Reference ${e(card.giftCardId)}.</span>`),
      ].join(""),
      shopperFooter(store)
    ),
  };
}

async function logoOf(storeId: string): Promise<string> {
  try {
    const { storeInfo } = await getPublicStoreSettings(storeId);
    return storeInfo?.logoUri ? getStorageImageUrl(storeInfo.logoUri) : "";
  } catch {
    return ""; // a suspended or draft store: the name is enough
  }
}

/** Emails the card with a new code (the one before stops working). False when it wasn't sent. */
export async function emailGiftCard(card: GiftCard, by?: string): Promise<boolean> {
  const [store, logoUrl] = await Promise.all([storeFor(card.storeId), logoOf(card.storeId)]);
  const code = await rotateGiftCode(card, Date.now());
  if (!code) return false;
  if (!(await send(card.recipient.email, shopperFrom(store), giftCardEmail(card, store, code, logoUrl), store.storeEmail))) return false;
  await markGiftCardSent(card, Date.now(), by);
  return true;
}

/** The card's first email, when it's due. One sender at a time; kept for the sweeper if it fails. */
export async function deliverGiftCard(storeId: string, cardId: string, now = Date.now()): Promise<"sent" | "kept" | "cleared"> {
  const card = await getGiftCard(storeId, cardId);
  if (!card) return "cleared";
  if (card.sentAt || card.status === "CANCELLED") {
    await clearGiftCardDue(card);
    return "cleared";
  }
  if (card.status !== "ACTIVE" || card.deliverAt > now) return "kept";
  const tries = await claimGiftCardDue(card, now);
  if (!tries) return "kept";
  const sent = await emailGiftCard(card).catch((err) => {
    log.error({ err, cardId }, "[gift cards] card email failed");
    return false;
  });
  if (!sent && tries < MAX_TRIES) return "kept";
  if (!sent) log.error({ cardId, storeId }, "[gift cards] gave up emailing a card; the store can send it again");
  await clearGiftCardDue(card);
  return sent ? "sent" : "cleared";
}

export async function notifyGiftCardSold(card: GiftCard, now = Date.now()): Promise<void> {
  try {
    const store = await storeFor(card.storeId);
    await send(card.buyer.email, shopperFrom(store), giftCardReceiptEmail({ ...card, paidAt: now }, store, now), store.storeEmail);
  } catch (err) {
    log.error({ err, cardId: card.giftCardId }, "[gift cards] receipt failed");
  }
}

/** Cards whose day has come, and ones whose email failed (index.ts, every minute). */
export async function sweepDueGiftCards(now = Date.now()): Promise<{ sent: number; failed: number }> {
  const r = { sent: 0, failed: 0 };
  for (const row of await listDueGiftCards(now)) {
    try {
      const outcome = await deliverGiftCard(row.storeId, row.giftCardId, now);
      if (outcome === "sent") r.sent++;
      if (outcome === "cleared") await deleteGiftCardRow(row);
    } catch (err) {
      r.failed++;
      log.error({ err, cardId: row.giftCardId }, "[gift cards] due card failed");
    }
  }
  return r;
}
