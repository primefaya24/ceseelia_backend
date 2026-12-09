import type { StoreCategory, StoreInventoryData, StoreItem, StoreOrder } from "../interfaces/store";
import { PricingStore, Quote } from "../pricing";

/*
 * Custom orders (progress.md Stage Y). A shopper asks for something that isn't in the store, in a
 * conversation; the store answers with a price (an offer) that the shopper pays at the normal
 * checkout. Pure rules.
 *
 * An offer's order is priced by `priceLines` like any other: the offer becomes the only item of a
 * one-line cart (`offerStore`), so tax, delivery, gift cards, points and commission are the same.
 */
export const CUSTOM_ORDER_INTRO_MAX = 300;
export const OFFER_TITLE_MAX = 100;
export const OFFER_NOTE_MAX = 500;
export const OFFER_AMOUNT = { min: 1_00, max: 10_000_00 };
export const OFFER_DAYS = [3, 7, 14, 30] as const;
/** Newest offers shown in a conversation. */
export const OFFERS_SHOWN = 30;

/** `general.customOrders`; missing = off. */
export interface CustomOrderSettings {
  enabled: boolean;
  /** What the shopper reads before asking ("Tell me the date and size"). */
  intro: string;
}

export function isCustomOrderSettings(v: unknown): v is CustomOrderSettings {
  const s = v as CustomOrderSettings;
  return typeof v === "object" && v !== null && typeof s.enabled === "boolean" && typeof s.intro === "string" && s.intro.length <= CUSTOM_ORDER_INTRO_MAX;
}

export interface Offer {
  offerId: string;
  storeId: string;
  conversationId: string;
  title: string;
  note: string;
  currency: string;
  amountMinor: number;
  status: "OPEN" | "WITHDRAWN";
  byUserId: string;
  createdAt: number;
  expiresAt: number;
  /** The last order made to pay it. Whether it's paid is that order's business. */
  orderId?: string;
}

export type OfferState = "OPEN" | "EXPIRED" | "WITHDRAWN" | "PAID";
type PayingOrder = Pick<StoreOrder, "storeOrderId" | "storeOrderCode" | "storeOrderPaidAt"> | null;

export function offerState(o: Offer, order: PayingOrder, now: number): OfferState {
  if (typeof order?.storeOrderPaidAt === "number") return "PAID";
  if (o.status === "WITHDRAWN") return "WITHDRAWN";
  return o.expiresAt <= now ? "EXPIRED" : "OPEN";
}

/** What both sides see. */
export function offerView(o: Offer, order: PayingOrder, now: number) {
  const state = offerState(o, order, now);
  return {
    offerId: o.offerId,
    title: o.title,
    note: o.note,
    currency: o.currency,
    amountMinor: o.amountMinor,
    state,
    createdAt: o.createdAt,
    expiresAt: o.expiresAt,
    ...(state === "PAID" ? { orderId: order!.storeOrderId, orderCode: order!.storeOrderCode } : {}),
  };
}

export const OFFER_CLOSED_TEXT: Record<Exclude<OfferState, "OPEN">, string> = {
  EXPIRED: "This price has expired. Ask the store for a new one.",
  WITHDRAWN: "The store withdrew this price. Ask them for a new one.",
  PAID: "This has already been paid.",
};

/** The store as `priceLines` sees it when an offer is paid: only the offer, at its own price, no discounts. */
export function offerStore(store: StoreInventoryData, o: Offer): PricingStore {
  const category = { storeCategoriyId: "OFFER", storeCategoryName: "", storeCategoryIsActive: true, storeCategoryDiscountPercent: 0, storeCategoriyHashtags: [] };
  const item = {
    storeItemId: o.offerId,
    storeItemCategoryId: "OFFER",
    storeItemName: o.title,
    storeItemImageUris: [],
    storeItemStock: -1,
    storeItemPrices: { [o.currency]: o.amountMinor },
    storeItemDescription: "",
    storeItemIsActive: true,
    storeItemHashtagIds: [],
    storeItemDiscountPercent: 0,
    storeItemCustomParams: [],
  };
  return {
    settings: { ...store.settings, general: { ...store.settings.general, discountPercent: 0 } },
    categories: [category as unknown as StoreCategory],
    items: [item as StoreItem],
  };
}

export const offerLines = (o: Offer) => [{ itemId: o.offerId, quantity: 1, params: [] }];

/** The merchant typed this price in this currency: no exchange rate was used. */
export function withoutFx(quote: Quote): Quote {
  const { fx: _fx, ...rest } = quote;
  return rest;
}

