import { NUMBER_RANGE } from "../../../constants/input-limits";
import type { StoreItem, StoreItemPrices, StoreParameter, StoreSettings } from "../interfaces/store";

/*
 * Made to order (progress.md Stage AA, owner 2026-12-09). Pure rules for three switches a store
 * turns on in Settings › Made to order; all off by default, and while a switch is off nothing of
 * it reaches shoppers (`toPublicInventory` applies them, so the quote and create-order follow):
 *
 *   - personalisation: TEXT parameters ("Name to embroider"): the shopper types a value, up to
 *     the parameter's max characters, no emoji; an optional flat extra price (`storeParamPrice`).
 *   - optionPrices: an extra price per option (`storeParamOptionPrices`, one map per option, in
 *     option order) on multiple choice, and on single choice without variants.
 *   - makingTime: how many business days an item takes before it ships: the store's default, or
 *     per item READY (in stock, ships now) or CUSTOM min–max. Orders get one estimate (the latest).
 *
 * Extras are never discounted: the item / category / store discount is on the item's price only.
 * Turning a switch off keeps what was saved; shoppers just stop seeing it.
 * The webapp mirrors these rules in `core/functions/made-to-order.functions.ts`.
 */

export interface MadeToOrderSettings {
  personalisation: boolean;
  optionPrices: boolean;
  makingTime: boolean;
  /** The store's default making time, in business days. */
  makingDaysMin: number;
  makingDaysMax: number;
}

export const DEFAULT_MAKING_DAYS = { min: 5, max: 7 };

export function madeToOrderSettings(general: Partial<StoreSettings["general"]> | undefined): MadeToOrderSettings {
  const m = general?.madeToOrder;
  return {
    personalisation: m?.personalisation === true,
    optionPrices: m?.optionPrices === true,
    makingTime: m?.makingTime === true,
    makingDaysMin: isMakingDay(m?.makingDaysMin) ? m!.makingDaysMin : DEFAULT_MAKING_DAYS.min,
    makingDaysMax: isMakingDay(m?.makingDaysMax) ? m!.makingDaysMax : DEFAULT_MAKING_DAYS.max,
  };
}

const isMakingDay = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= NUMBER_RANGE.makingDays.min && n <= NUMBER_RANGE.makingDays.max;

export function isMadeToOrderSettings(v: unknown): v is MadeToOrderSettings {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const m = v as MadeToOrderSettings;
  return (
    typeof m.personalisation === "boolean" &&
    typeof m.optionPrices === "boolean" &&
    typeof m.makingTime === "boolean" &&
    isMakingDay(m.makingDaysMin) &&
    isMakingDay(m.makingDaysMax) &&
    m.makingDaysMin <= m.makingDaysMax
  );
}

/* ---------- Making time ---------- */

export type MakingTime = { mode: "READY" } | { mode: "CUSTOM"; minDays: number; maxDays: number };

export function isMakingTime(v: unknown): v is MakingTime {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const m = v as { mode?: unknown; minDays?: unknown; maxDays?: unknown };
  if (m.mode === "READY") return Object.keys(m).length === 1;
  return m.mode === "CUSTOM" && isMakingDay(m.minDays) && isMakingDay(m.maxDays) && (m.minDays as number) <= (m.maxDays as number);
}

/** Business days before the item ships, or null when it's ready to ship (or making time is off). */
export function itemMakingDays(
  item: Pick<StoreItem, "storeItemMakingTime">,
  settings: MadeToOrderSettings
): { min: number; max: number } | null {
  if (!settings.makingTime) return null;
  const t = item.storeItemMakingTime;
  if (t?.mode === "READY") return null;
  if (t?.mode === "CUSTOM" && isMakingTime(t)) return { min: t.minDays, max: t.maxDays };
  return { min: settings.makingDaysMin, max: settings.makingDaysMax };
}

/** The latest of the lines' making times (AA.0: one estimate for the whole order). */
export function orderMakingDays(days: ({ min: number; max: number } | null)[]): { min: number; max: number } | null {
  const made = days.filter((d): d is { min: number; max: number } => d !== null);
  if (made.length === 0) return null;
  return { min: Math.max(...made.map((d) => d.min)), max: Math.max(...made.map((d) => d.max)) };
}

/** YYYY-MM-DD of `now` in `timeZone`. */
export function localDate(now: number, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

/** `date` (YYYY-MM-DD) plus `days` business days (Monday to Friday). 0 = the same day. */
export function addBusinessDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  let left = Math.max(0, Math.floor(days));
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return d.toISOString().slice(0, 10);
}

/** When the order should ship: from–to dates (YYYY-MM-DD), counted from the order day in the store's time zone. */
export function shipEstimate(
  days: { min: number; max: number } | null,
  now: number,
  timeZone: string
): { from: string; to: string } | null {
  if (!days) return null;
  const today = localDate(now, timeZone);
  return { from: addBusinessDays(today, days.min), to: addBusinessDays(today, days.max) };
}

const CA_ZONES: Record<string, string> = {
  BC: "America/Vancouver",
  AB: "America/Edmonton",
  SK: "America/Regina",
  MB: "America/Winnipeg",
  ON: "America/Toronto",
  QC: "America/Toronto",
  NB: "America/Halifax",
  NS: "America/Halifax",
  PE: "America/Halifax",
  NL: "America/St_Johns",
  YT: "America/Whitehorse",
  NT: "America/Yellowknife",
  NU: "America/Iqaluit",
};
const US_PACIFIC = ["CA", "OR", "WA", "NV"];
const US_MOUNTAIN = ["AZ", "CO", "ID", "MT", "NM", "UT", "WY"];
const US_CENTRAL = ["AL", "AR", "IA", "IL", "KS", "LA", "MN", "MO", "MS", "ND", "NE", "OK", "SD", "TN", "TX", "WI"];
const AU_ZONES: Record<string, string> = {
  WA: "Australia/Perth",
  SA: "Australia/Adelaide",
  NT: "Australia/Darwin",
  QLD: "Australia/Brisbane",
  TAS: "Australia/Hobart",
  VIC: "Australia/Melbourne",
};

/**
 * The store's time zone, near enough to know which day an order was placed on: its home province
 * or state from the tax settings, else its main currency's country. Only counts days, so a store
 * an hour off is fine.
 */
export function storeTimeZone(settings: Pick<StoreSettings, "currencies"> & { general?: Partial<StoreSettings["general"]> }): string {
  const g = settings.general;
  const province = g?.canadaTax?.homeProvince;
  if (g?.taxMode === "CANADA" && province && CA_ZONES[province]) return CA_ZONES[province];
  const home = g?.homeTax;
  if (g?.taxMode === "HOME" && home?.country === "US") {
    if (home.region === "HI") return "Pacific/Honolulu";
    if (home.region === "AK") return "America/Anchorage";
    if (US_PACIFIC.includes(home.region)) return "America/Los_Angeles";
    if (US_MOUNTAIN.includes(home.region)) return home.region === "AZ" ? "America/Phoenix" : "America/Denver";
    if (US_CENTRAL.includes(home.region)) return "America/Chicago";
    return "America/New_York";
  }
  if (g?.taxMode === "HOME" && home?.country === "AU") return AU_ZONES[home.region] ?? "Australia/Sydney";
  const main = (settings.currencies.find((c) => c.currencyIsDefault) ?? settings.currencies[0])?.currencyCode;
  if (main === "AUD") return "Australia/Sydney";
  if (main === "USD") return "America/New_York";
  return "America/Toronto";
}

/* ---------- Personalisation text ---------- */

export const DEFAULT_TEXT_LENGTH = 20;

/** Emoji and pictographs, plus the joiners and selectors that build them. Machines can't stitch them. */
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u{FE0F}|\u{200D}|\u{20E3}/u;
/** Control characters (tabs, new lines, zero-width marks other than the joiner above). */
const CONTROL = /[\p{Cc}\p{Cf}]/u;

/** Characters as a person counts them (an accented letter is one). */
export const textLength = (s: string): number => [...s.normalize("NFC")].length;

export function textParamMax(p: Pick<StoreParameter, "storeParamMaxLength">): number {
  const n = p.storeParamMaxLength;
  return typeof n === "number" && Number.isInteger(n) && n >= NUMBER_RANGE.paramTextLength.min && n <= NUMBER_RANGE.paramTextLength.max
    ? n
    : DEFAULT_TEXT_LENGTH;
}

/** The shopper's text as kept: trimmed, inner runs of spaces made one, NFC. */
export const cleanText = (s: string): string => s.normalize("NFC").trim().replace(/\s+/g, " ");

/** Why a typed value can't be used, or null when it's fine. `value` already cleaned. */
export function textProblem(p: Pick<StoreParameter, "storeParamLabel" | "storeParamMaxLength">, value: string): string | null {
  if (EMOJI.test(value)) return `${p.storeParamLabel} can't have emoji.`;
  if (CONTROL.test(value)) return `${p.storeParamLabel} has a character that can't be used.`;
  const max = textParamMax(p);
  if (textLength(value) > max) return `${p.storeParamLabel}: use up to ${max} characters.`;
  return null;
}

export const isTextParam = (p: Pick<StoreParameter, "storeParamType">): boolean => p.storeParamType === "TEXT";

/* ---------- Extras ---------- */

/** An option's extra price map (in option order), or undefined when it's free. */
export function optionPriceMap(p: StoreParameter, option: string): StoreItemPrices | undefined {
  const i = (p.storeParamOptions ?? []).map((o) => o.trim()).indexOf(option);
  const m = i >= 0 ? p.storeParamOptionPrices?.[i] : undefined;
  return m && Object.keys(m).length > 0 ? m : undefined;
}

/**
 * What one param's picks add to the unit price in `currency`: the text field's price when
 * something was typed, or the picked options' prices. `null` when an extra has no price in
 * this currency (the line can't be sold in it). 0 = free.
 */
export function pickExtraMinor(p: StoreParameter, values: string[], currency: string): number | null {
  const maps: StoreItemPrices[] = [];
  if (isTextParam(p)) {
    if (values.length > 0 && p.storeParamPrice && Object.keys(p.storeParamPrice).length > 0) maps.push(p.storeParamPrice);
  } else {
    for (const v of values) {
      const m = optionPriceMap(p, v);
      if (m) maps.push(m);
    }
  }
  let sum = 0;
  for (const m of maps) {
    const minor = m[currency as keyof StoreItemPrices];
    if (!Number.isInteger(minor) || (minor as number) < 0) return null;
    sum += minor as number;
  }
  return sum;
}

/** Whether option prices may sit on this param (not on variant params, which price per row). */
export const canHaveOptionPrices = (p: Pick<StoreParameter, "storeParamType" | "storeParamHasVariants">): boolean =>
  p.storeParamType === "MULTI_SELECT" || (p.storeParamType === "SINGLE_SELECT" && p.storeParamHasVariants === false);

/**
 * An item as shoppers get it: TEXT params only with personalisation on (their price kept), option
 * prices only with option prices on, its making time only with making time on.
 */
export function applyMadeToOrder(item: StoreItem, settings: MadeToOrderSettings): StoreItem {
  const params = (item.storeItemCustomParams ?? [])
    .filter((p) => settings.personalisation || !isTextParam(p))
    .map((p) => {
      if (isTextParam(p) || (settings.optionPrices && canHaveOptionPrices(p))) return p;
      if (p.storeParamOptionPrices === undefined) return p;
      const { storeParamOptionPrices: _drop, ...rest } = p;
      return rest;
    });
  const { storeItemMakingTime, ...rest } = item;
  return {
    ...rest,
    storeItemCustomParams: params,
    ...(settings.makingTime && storeItemMakingTime ? { storeItemMakingTime } : {}),
  };
}

/**
 * How a pick reads on receipts, emails and Stripe: a typed value with its label in quotes
 * (`Name: "Amelia"`), options as they are ("M", "Gift wrap, Card").
 */
export function pickText(p: { label: string; values: string[]; text?: boolean }): string {
  if (p.text) return p.values[0] ? `${p.label}: "${p.values[0]}"` : "";
  return p.values.join(", ");
}

/**
 * The order's ship estimate from its priced lines (lines with an error don't count): the latest
 * making time of their items, from today in the store's time zone. Null when nothing is made to
 * order, or making time is off.
 */
export function quoteShipEstimate(
  store: { settings: Pick<StoreSettings, "currencies"> & { general?: Partial<StoreSettings["general"]> }; items: StoreItem[] },
  lines: { itemId: string; error: unknown }[],
  now: number
): { from: string; to: string } | null {
  const settings = madeToOrderSettings(store.settings.general);
  if (!settings.makingTime) return null;
  const items = new Map(store.items.map((i) => [i.storeItemId, i]));
  const days = lines
    .filter((l) => !l.error)
    .map((l) => items.get(l.itemId))
    .filter((i): i is StoreItem => i !== undefined)
    .map((i) => itemMakingDays(i, settings));
  return shipEstimate(orderMakingDays(days), now, storeTimeZone(store.settings));
}
