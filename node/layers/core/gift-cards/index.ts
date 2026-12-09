import { createHash, randomInt } from "crypto";

/*
 * Gift cards (progress.md Stage X). Pure rules. A card is sold (or issued) by one store and works
 * only there: the buyer pays the store's own Stripe account and the store owes the balance. No
 * expiry, no fees, no tax on selling one. It pays part or all of an order's total, tax and delivery
 * included, in the card's own currency only.
 */
export const GIFT_CARD_AMOUNT = { min: 10_00, max: 200_00 };
export const GIFT_CARD_MAX_AMOUNTS = 6;
/** Cards a store makes by hand, a month: they carry no commission, so they can't replace selling. */
export const GIFT_CARD_ISSUE_MONTH_MINOR = 250_00;
export const GIFT_CARD_MAX_DAYS_AHEAD = 365;

export interface GiftCardSettings {
  enabled: boolean;
  /** Minor units of the store's main currency, whole dollars. */
  amounts: number[];
}

export const isGiftCardAmount = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= GIFT_CARD_AMOUNT.min && (v as number) <= GIFT_CARD_AMOUNT.max && (v as number) % 100 === 0;

export function isGiftCardSettings(v: unknown): v is GiftCardSettings {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const s = v as GiftCardSettings;
  return (
    typeof s.enabled === "boolean" &&
    Array.isArray(s.amounts) &&
    s.amounts.length <= GIFT_CARD_MAX_AMOUNTS &&
    s.amounts.every(isGiftCardAmount) &&
    new Set(s.amounts).size === s.amounts.length &&
    (!s.enabled || s.amounts.length > 0)
  );
}

/** PENDING: being bought, not paid yet. FROZEN: its payment is disputed. CANCELLED: refunded, lost to a dispute, or an issued one taken back. */
export type GiftCardStatus = "PENDING" | "ACTIVE" | "FROZEN" | "CANCELLED";
export interface GiftCardPerson {
  name: string;
  email: string;
}

export interface GiftCard {
  giftCardId: string;
  storeId: string;
  source: "SOLD" | "ISSUED";
  status: GiftCardStatus;
  currency: string;
  startMinor: number;
  balanceMinor: number;
  /** Of the buyer's payment, given back through Stripe. */
  refundedMinor: number;
  /** The code is made when the card is emailed and only its hash is kept; a new email makes a new code. */
  codeHash?: string;
  last4?: string;
  buyer: GiftCardPerson;
  recipient: GiftCardPerson;
  message: string;
  deliverAt: number;
  sentAt?: number;
  /** ISSUED: the member's userId, or "ADMIN". */
  issuedBy?: string;
  feeMinor: number;
  stripe?: { accountId: string; checkoutSessionId: string; paymentIntentId: string };
  disputeStatus?: string;
  createdAt: number;
  paidAt?: number;
  updatedAt: number;
}

export type GiftCardLogKind =
  | "SOLD" | "ISSUED" | "SENT" | "SPENT" | "RELEASED" | "ORDER_REFUND" | "IN_PERSON" | "UNDONE" | "REFUNDED" | "REFUND_FAILED" | "FROZEN" | "UNFROZEN" | "CANCELLED";

export interface GiftCardLog {
  id: string;
  giftCardId: string;
  kind: GiftCardLogKind;
  /** What it did to the balance (0 for a status change). */
  amountMinor: number;
  at: number;
  by?: string;
  orderId?: string;
  orderCode?: string;
  /** IN_PERSON: taken back. */
  undone?: boolean;
}

/* Codes: 16 characters nobody mixes up (no 0/O, 1/I), 80 bits. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newGiftCode(): string {
  return Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}
export const formatGiftCode = (code: string) => code.replace(/(.{4})(?=.)/g, "$1-");
/** As typed ("abcd-efgh …"), or null when it can't be a code. */
export function normalizeGiftCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 60) return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return code.length === 16 && Array.from(code).every((c) => ALPHABET.includes(c)) ? code : null;
}
export const hashGiftCode = (storeId: string, code: string) => createHash("sha256").update(`${storeId}:${code}`).digest("hex");

/**
 * How much of `totalMinor` a card pays. What's left for Stripe is nothing or at least its minimum
 * charge, so the card may pay a little less than it could.
 */
export function giftCardPays(totalMinor: number, balanceMinor: number, minChargeMinor: number): number {
  const most = Math.max(0, Math.min(totalMinor, balanceMinor));
  const left = totalMinor - most;
  return left > 0 && left < minChargeMinor ? Math.max(0, totalMinor - minChargeMinor) : most;
}

/** The commission on the part paid through Stripe (the card's own sale already paid it on the rest). */
export function feeOnCharged(feeMinor: number, totalMinor: number, chargedMinor: number): number {
  return totalMinor > 0 && chargedMinor > 0 ? Math.min(chargedMinor, Math.round((feeMinor * chargedMinor) / totalMinor)) : 0;
}

/** A refund goes to the bank card first, then back onto the gift card. */
export function splitRefund(amountMinor: number, o: { totalMinor: number; giftMinor: number; refundedMinor: number; giftRefundedMinor: number }) {
  const bankLeft = Math.max(0, o.totalMinor - o.giftMinor - (o.refundedMinor - o.giftRefundedMinor));
  const bankMinor = Math.min(amountMinor, bankLeft);
  return { bankMinor, giftMinor: amountMinor - bankMinor };
}

/** What the store sees: never the code's hash or Stripe's ids. */
export function giftCardView(c: GiftCard) {
  const { codeHash: _hash, stripe: _stripe, ...rest } = c;
  return rest;
}

/** No links in a message we email for someone. */
export const hasLink = (s: string) => /https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|ca|au|ru|xyz|info|biz|link|shop|site|top|app|me|ly)\b/i.test(s);
