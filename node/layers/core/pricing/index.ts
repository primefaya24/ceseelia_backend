import { MAX_QUANTITY_PER_LINE } from "../../../constants/input-limits";
import { AppliedFx, appliedFx, currentFxRates } from "../fx";
import { DeliveryDistance, DeliveryOffer, deliveryOffer } from "../local-delivery";
import type { RewardsDiscount } from "../rewards";
import { regionOf, ShipTo } from "../shipping-zones";
import { postalMismatch } from "../shipping-zones/postal";
import { REGIONS } from "../shipping-zones/regions";
import { homeTaxPercent, isForeignPostalCode } from "../tax/home";
import {
  fulfilmentSettings,
  isItemHiddenByReview,
  isUnlimitedStock,
  StoreCategory,
  StoreItem,
  StoreParameter,
  StoreSettings,
} from "../interfaces/store";
import {
  CA_PROVINCE_NAMES,
  canadaTaxComponents,
  CaProvince,
  CaTaxCode,
  chargesAnyCanadaTax,
  provinceFromPostalCode,
  isLloydminsterSk,
  postalCodeInText,
} from "../tax/canada";
import { findVariant, hasVariants, isVariantParam, variantCombinations, variantKey } from "../variants";
import { cleanText, isTextParam, pickExtraMinor, textProblem } from "../made-to-order";

/*
 * The one pricing function (progress.md 4.1). `POST /customer/quote` (4.3) and order creation
 * (5.4) both call it, so the price a shopper sees is the price they're charged. It's pure: the
 * caller loads the store and passes it in. Money is whole minor units (cents) throughout.
 *
 * Rules:
 *   - Discount: the biggest of the item's, its category's and the store's (`general`) percent.
 *     They don't stack (decided 2026-11-09; the storefront badge shows the same number).
 *   - Rounding: a line's discount is worked out on the whole line (unit × qty) and rounded to
 *     the nearest cent, half up, so a line never drifts by a cent per unit.
 *   - A line with a problem gets an `error` and counts for nothing; the rest are still priced,
 *     so the cart can show what to fix. `ok` is true only when every line is fine.
 *   - Stock is shared: two lines of one item (different options) draw on the same stock, in
 *     line order. For an item with variants (2.7) the stock and the price are the picked
 *     combination's: lines of the same combination share its stock, other combinations have
 *     their own. A combination that isn't sold is OPTION_UNAVAILABLE.
 *   - Fulfilment (4.2): PICKUP or DELIVERY, whichever the store offers (pickup first by
 *     default). Delivery is charged only when some line can be bought. Its fee is the shipping fee,
 *     or with local delivery on (W.4) depends on how far the address is (`opts.distance`, worked
 *     out by the caller), or with shipping zones (W.5) on where it is (`opts.shipTo`); until then, the cheapest it could be, marked `estimated`.
 *   - Tax (4.2): `taxPercent` of the goods after discount plus delivery, rounded half up once on
 *     the whole cart. With `pricesIncludeTax` it is the part of that amount that is tax
 *     (amount × r / (100 + r)) and adds nothing; otherwise it is added to the total.
 *   - Canadian tax (4.4, `taxMode: "CANADA"`): the parts (GST/HST, PST/RST/QST) for the province
 *     the goods end up in: the store's home province for pickup. For delivery, the province of
 *     the delivery postal code (`opts.postalCode`, given at checkout) when there is one;
 *     otherwise an estimate (QA Q.23): the province the shopper's IP is in
 *     (`opts.locationProvince`), else the store's. An estimate is marked
 *     `taxRegion.estimated`; the order is charged on the delivery address. Each part is its own
 *     percent of the same taxable amount, rounded on its own, and added to the total. An invalid
 *     postal code gets no tax and `error: INVALID_POSTAL_CODE`. The rates and rules are in
 *     `layers/core/tax/canada.ts`; the client never sends anything about tax.
 *   - W.6: Canadian prices may include tax too: each part is then its share of the amount,
 *     amount × part / (100 + all parts). A delivery outside Canada isn't taxed. `taxMode: "HOME"`
 *     (US and Australian stores): `layers/core/tax/home.ts`; only orders that stay home are taxed.
 */

export interface QuoteLineInput {
  itemId: string;
  quantity: number;
  params: { label: string; values: string[] }[];
}

/** A checked pick (Stage AA: `text` for a typed value, `extraMinor` what it adds per unit). */
export interface PricedPick {
  label: string;
  values: string[];
  text?: true;
  extraMinor?: number;
}

export type LineErrorCode =
  | "ITEM_NOT_FOUND"
  | "NOT_SOLD_IN_CURRENCY"
  | "INVALID_QUANTITY"
  | "OUT_OF_STOCK"
  | "INSUFFICIENT_STOCK"
  | "MISSING_PARAM"
  | "INVALID_PARAM"
  | "OPTION_UNAVAILABLE";

export interface LineError {
  code: LineErrorCode;
  message: string;
  /** INSUFFICIENT_STOCK: how many are left for this line. */
  available?: number;
  /** MISSING_PARAM / INVALID_PARAM: the param's label. */
  param?: string;
}

export type DiscountSource = "ITEM" | "CATEGORY" | "STORE";

export interface PricedLine {
  index: number;
  itemId: string;
  itemName: string;
  quantity: number;
  /** The picks, in the item's param and option order. */
  params: PricedPick[];
  /** The item's own price per unit (the variant's, if any), without extras. */
  unitPriceMinor: number;
  /** Stage AA: the picks' extra prices per unit. Never discounted. */
  extrasMinor: number;
  discountPercent: number;
  discountSource: DiscountSource | null;
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
  error: LineError | null;
}

export type Fulfilment = "PICKUP" | "DELIVERY";

/** One tax part on the quote, e.g. HST 13%. FLAT stores have one "TAX" part. */
export interface TaxLine {
  code: CaTaxCode | "TAX";
  label: string;
  percent: number;
  minor: number;
}

export type QuoteErrorCode =
  | "CURRENCY_NOT_OFFERED"
  | "FULFILMENT_UNAVAILABLE"
  | "INVALID_POSTAL_CODE"
  | "OUT_OF_AREA"
  | "ADDRESS_NOT_FOUND"
  | "DISTANCE_UNAVAILABLE";

export interface Quote {
  currency: string;
  lines: PricedLine[];
  subtotalMinor: number;
  discountMinor: number;
  /** One rewards reward taken off the items (L.7), after `discountMinor`, before tax; 0 if none. */
  rewardsMinor: number;
  /** What the shopper can choose, with the fee in this currency. */
  /** W.4: `estimated`: the fee is the lowest it could be; `unavailable`: not to this address. */
  fulfilmentOptions: { method: Fulfilment; feeMinor: number; estimated?: true; unavailable?: true }[];
  /** The one priced (the shopper's choice, else the first option); null if none is available. */
  fulfilment: Fulfilment | null;
  deliveryMinor: number;
  /** W.4: how a delivery gets there and what free delivery takes; only when DELIVERY is priced. */
  delivery?: Pick<DeliveryOffer, "kind" | "estimated" | "problem" | "toFree">;
  /** The sum of the tax parts' percents. */
  taxPercent: number;
  pricesIncludeTax: boolean;
  /** The tax parts (4.4); empty when no tax is charged. Their `minor`s add up to `taxMinor`. */
  taxLines: TaxLine[];
  /**
   * Canada mode: the province taxed (null in FLAT mode, or when nothing is taxed). `estimated`:
   * a delivery taxed for a guessed province (the shopper's location, else the store's), not
   * for a delivery postal code; the final tax comes from the delivery address.
   */
  taxRegion: { province: string; name: string; estimated: boolean } | null;
  taxMinor: number;
  /** Goods after discounts and rewards + delivery, + tax unless prices include it. */
  totalMinor: number;
  ok: boolean;
  /**
   * Whole-quote problem. CURRENCY_NOT_OFFERED: nothing is priced (lines empty).
   * FULFILMENT_UNAVAILABLE: the lines are priced, but the chosen method isn't offered.
   * INVALID_POSTAL_CODE (4.4): a delivery postal code was given but isn't a Canadian one, or (W.7) isn't in the province / state picked;
   * everything else is priced, tax is 0.
   */
  error: { code: QuoteErrorCode; message: string } | null;
  /**
   * T.4e: in a currency other than the store's main one, the rate its automatic prices used
   * (absent in the main currency or without rates). Orders keep it (`storeOrderFx`).
   */
  fx?: AppliedFx;
}

export interface PricingStore {
  settings: { currencies: StoreSettings["currencies"]; general?: Partial<StoreSettings["general"]> };
  categories: StoreCategory[];
  items: StoreItem[];
}

const paramOptions = (p: StoreParameter) =>
  (p.storeParamOptions ?? []).map((o) => o.trim()).filter((o) => o.length > 0);

/** The best discount and where it comes from; ties go to the most specific (item, then category). */
export function bestDiscount(
  item: Pick<StoreItem, "storeItemDiscountPercent">,
  category: Pick<StoreCategory, "storeCategoryDiscountPercent"> | undefined,
  storePercent: number | undefined
): { percent: number; source: DiscountSource | null } {
  const candidates: [number, DiscountSource][] = [
    [item.storeItemDiscountPercent, "ITEM"],
    [category?.storeCategoryDiscountPercent ?? 0, "CATEGORY"],
    [storePercent ?? 0, "STORE"],
  ];
  let best: { percent: number; source: DiscountSource | null } = { percent: 0, source: null };
  for (const [raw, source] of candidates) {
    const percent = Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0;
    if (percent > best.percent) best = { percent, source };
  }
  return best;
}

/** The tax inside an amount that already includes it: amount × r / (100 + r), half up. */
export function includedTaxOf(amountMinor: number, percent: number): number {
  return includedPartOf(amountMinor, percent, percent);
}

/** One part's share (`percent` of `all`) of the tax inside an amount, half up; as exact as percentOf. */
export function includedPartOf(amountMinor: number, percent: number, all: number): number {
  const part = BigInt(Math.round(percent * 1000));
  if (part <= BigInt(0)) return 0;
  const den = BigInt(100_000) + BigInt(Math.round(all * 1000));
  return Number((BigInt(2) * BigInt(amountMinor) * part + den) / (BigInt(2) * den));
}

/** `amount × percent / 100`, rounded half up to a whole cent. */
export function percentOf(amountMinor: number, percent: number): number {
  // Thousandths of a percent as integers (Quebec's QST is 9.975%), in BigInt so a large cart
  // can't lose precision, and so 12.5% of 2 cents isn't lost to float error either.
  const milli = BigInt(Math.round(percent * 1000));
  if (milli <= BigInt(0)) return 0;
  return Number((BigInt(amountMinor) * milli + BigInt(50_000)) / BigInt(100_000));
}

/*
 * Can a variant item be bought at all? Public data (what the quote and create-order price) leaves
 * out rows that aren't sold, so "every combination has a row" (`variantsReady`, which public data
 * already applied) isn't asked again here: that made any item with one unsold option unbuyable
 * (found in Stage R.14). A combination with no row is OPTION_UNAVAILABLE below. Here only: a
 * table over the cap, or no rows at all (saved before 2.7, or nothing for sale).
 */
function variantsBuyable(item: StoreItem): boolean {
  if (!hasVariants(item)) return true;
  return variantCombinations(item.storeItemCustomParams).length > 0 && (item.storeItemVariants ?? []).length > 0;
}

/**
 * Check one line's picks against the item's params. Returns the picks in the item's order, or
 * the first problem: an unknown param or option, two picks on a single choice, a duplicate, or a
 * mandatory param with nothing picked.
 */
export function checkParams(
  itemParams: StoreParameter[],
  picks: QuoteLineInput["params"]
): { params: PricedPick[] } | { error: LineError } {
  const textLabels = new Set(itemParams.filter(isTextParam).map((p) => p.storeParamLabel));
  const byLabel = new Map<string, string[]>();
  for (const pick of picks) {
    const values = pick.values.map((v) => (textLabels.has(pick.label) ? cleanText(v) : v.trim())).filter((v) => v.length > 0);
    if (values.length === 0) continue;
    if (byLabel.has(pick.label)) {
      return { error: { code: "INVALID_PARAM", message: `"${pick.label}" was given twice.`, param: pick.label } };
    }
    byLabel.set(pick.label, values);
  }
  const known = new Set(itemParams.map((p) => p.storeParamLabel));
  for (const label of byLabel.keys()) {
    if (!known.has(label)) {
      return { error: { code: "INVALID_PARAM", message: `This item has no "${label}" option.`, param: label } };
    }
  }
  const params: PricedPick[] = [];
  for (const p of itemParams) {
    const options = paramOptions(p);
    const picked = byLabel.get(p.storeParamLabel) ?? [];
    // Stage AA: a typed value (one), checked for length and characters.
    if (isTextParam(p)) {
      if (picked.length === 0) {
        if (p.storeParamIsMandatory) {
          return { error: { code: "MISSING_PARAM", message: `Enter ${p.storeParamLabel}.`, param: p.storeParamLabel } };
        }
        continue;
      }
      if (picked.length > 1) {
        return { error: { code: "INVALID_PARAM", message: `Enter one ${p.storeParamLabel}.`, param: p.storeParamLabel } };
      }
      const problem = textProblem(p, picked[0]);
      if (problem) return { error: { code: "INVALID_PARAM", message: problem, param: p.storeParamLabel } };
      params.push({ label: p.storeParamLabel, values: picked, text: true });
      continue;
    }
    if (picked.length === 0) {
      if (p.storeParamIsMandatory && options.length > 0) {
        return { error: { code: "MISSING_PARAM", message: `Choose ${p.storeParamLabel}.`, param: p.storeParamLabel } };
      }
      continue;
    }
    if (new Set(picked).size !== picked.length) {
      return { error: { code: "INVALID_PARAM", message: `"${p.storeParamLabel}" has a repeated choice.`, param: p.storeParamLabel } };
    }
    if (p.storeParamType !== "MULTI_SELECT" && picked.length > 1) {
      return { error: { code: "INVALID_PARAM", message: `Choose one ${p.storeParamLabel}.`, param: p.storeParamLabel } };
    }
    const unknown = picked.find((v) => !options.includes(v));
    if (unknown !== undefined) {
      return {
        error: { code: "INVALID_PARAM", message: `"${unknown}" isn't a ${p.storeParamLabel} option.`, param: p.storeParamLabel },
      };
    }
    params.push({ label: p.storeParamLabel, values: options.filter((o) => picked.includes(o)) });
  }
  return { params };
}

export function priceLines(
  store: PricingStore,
  lines: QuoteLineInput[],
  currency: string,
  opts: {
    fulfilment?: Fulfilment;
    /** The delivery postal code (checkout). Wins over `locationProvince`. */
    postalCode?: string;
    /** Where the shopper seems to be (geo-IP), for an estimate before there's an address. */
    locationProvince?: CaProvince | null;
    /** A rewards reward to take off (L.7); the caller checks the shopper may spend it. */
    rewards?: RewardsDiscount | null;
    /** W.4: how far the delivery address is; undefined = no address yet. */
    distance?: DeliveryDistance;
    /** W.5: where a delivery goes, for the shipping zone; undefined = not known yet. */
    shipTo?: ShipTo;
  } = {}
): Quote {
  const f = fulfilmentSettings(store.settings.general);
  if (!store.settings.currencies.some((c) => c.currencyCode === currency)) {
    return {
      currency,
      lines: [],
      subtotalMinor: 0,
      discountMinor: 0,
      rewardsMinor: 0,
      fulfilmentOptions: [],
      fulfilment: null,
      deliveryMinor: 0,
      taxPercent: f.taxMode === "FLAT" ? f.taxPercent : 0,
      pricesIncludeTax: f.taxMode === "FLAT" ? f.pricesIncludeTax : false,
      taxLines: [],
      taxRegion: null,
      taxMinor: 0,
      totalMinor: 0,
      ok: false,
      error: { code: "CURRENCY_NOT_OFFERED", message: `This store doesn't sell in ${currency}.` },
    };
  }
  const items = new Map(store.items.map((i) => [i.storeItemId, i]));
  const categories = new Map(store.categories.map((c) => [c.storeCategoriyId, c]));
  /** Tracked stock left per item (or per item combination, 2.7) as lines draw on it. */
  const stockLeft = new Map<string, number>();

  const priced = lines.map((line, index): PricedLine => {
    const item = items.get(line.itemId);
    const category = item ? categories.get(item.storeItemCategoryId) : undefined;
    const base: PricedLine = {
      index,
      itemId: line.itemId,
      itemName: item?.storeItemName ?? "",
      quantity: line.quantity,
      params: [],
      unitPriceMinor: 0,
      extrasMinor: 0,
      discountPercent: 0,
      discountSource: null,
      subtotalMinor: 0,
      discountMinor: 0,
      totalMinor: 0,
      error: null,
    };
    const fail = (error: LineError): PricedLine => ({ ...base, error });

    if (
      !item ||
      !item.storeItemIsActive ||
      isItemHiddenByReview(item) ||
      !category ||
      !category.storeCategoryIsActive ||
      !variantsBuyable(item)
    ) {
      return fail({ code: "ITEM_NOT_FOUND", message: "This item is no longer available." });
    }
    const unit = item.storeItemPrices?.[currency as keyof typeof item.storeItemPrices];
    if (!Number.isInteger(unit) || (unit as number) < 0) {
      return fail({ code: "NOT_SOLD_IN_CURRENCY", message: `This item isn't sold in ${currency}.` });
    }
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY_PER_LINE) {
      return fail({ code: "INVALID_QUANTITY", message: `Choose a quantity from 1 to ${MAX_QUANTITY_PER_LINE}.` });
    }
    const variantItem = hasVariants(item);
    // Variant params are always required, also on items saved before that rule (2.7). A
    // single-choice param with variants off (Stage R) keeps its own required flag.
    const itemParams = (item.storeItemCustomParams ?? []).map((p) =>
      isVariantParam(p) ? { ...p, storeParamIsMandatory: true } : p
    );
    const checked = checkParams(itemParams, line.params ?? []);
    if ("error" in checked) return fail(checked.error);

    let unitMinor = unit as number;
    let stock = item.storeItemStock;
    let stockKey = item.storeItemId;
    if (variantItem) {
      const picked = Object.fromEntries(checked.params.map((p) => [p.label, p.values[0] ?? ""]));
      const variant = findVariant(item, picked);
      if (!variant || !variant.storeVariantIsActive) {
        return fail({ code: "OPTION_UNAVAILABLE", message: "This combination isn't available." });
      }
      const variantUnit = variant.storeVariantPrices?.[currency as keyof typeof variant.storeVariantPrices];
      if (!Number.isInteger(variantUnit) || (variantUnit as number) < 0) {
        return fail({ code: "NOT_SOLD_IN_CURRENCY", message: `This option isn't sold in ${currency}.` });
      }
      unitMinor = variantUnit as number;
      stock = variant.storeVariantStock;
      stockKey = `${item.storeItemId}|${variantKey(item.storeItemCustomParams, picked)}`;
    }

    if (!isUnlimitedStock(stock)) {
      const left = stockLeft.get(stockKey) ?? Math.max(0, stock);
      if (left === 0) {
        return fail({ code: "OUT_OF_STOCK", message: "Sold out.", available: 0 });
      }
      if (line.quantity > left) {
        return fail({ code: "INSUFFICIENT_STOCK", message: `Only ${left} left.`, available: left });
      }
      stockLeft.set(stockKey, left - line.quantity);
    }

    // Stage AA: extras per unit (public data only carries the ones the store has turned on).
    const byLabel = new Map(itemParams.map((p) => [p.storeParamLabel, p]));
    let extrasMinor = 0;
    const picks: PricedPick[] = [];
    for (const pick of checked.params) {
      const extra = pickExtraMinor(byLabel.get(pick.label)!, pick.values, currency);
      if (extra === null) {
        return fail({ code: "NOT_SOLD_IN_CURRENCY", message: `${pick.label} isn't sold in ${currency}.`, param: pick.label });
      }
      extrasMinor += extra;
      picks.push(extra > 0 ? { ...pick, extraMinor: extra } : pick);
    }

    const { percent, source } = bestDiscount(item, category, store.settings.general?.discountPercent);
    // AA.0: the discount is on the item only; extras are full price.
    const subtotalMinor = (unitMinor + extrasMinor) * line.quantity;
    const discountMinor = percentOf(unitMinor * line.quantity, percent);
    return {
      ...base,
      params: picks,
      unitPriceMinor: unitMinor,
      extrasMinor,
      discountPercent: percent,
      discountSource: source,
      subtotalMinor,
      discountMinor,
      totalMinor: subtotalMinor - discountMinor,
    };
  });

  const valid = priced.filter((l) => !l.error);
  const subtotalMinor = valid.reduce((n, l) => n + l.subtotalMinor, 0);
  const discountMinor = valid.reduce((n, l) => n + l.discountMinor, 0);

  const goods = subtotalMinor - discountMinor;
  const offer = deliveryOffer(f, currency, goods, opts.distance, opts.shipTo);
  const fulfilmentOptions: Quote["fulfilmentOptions"] = [];
  if (f.pickupEnabled) fulfilmentOptions.push({ method: "PICKUP", feeMinor: 0 });
  if (offer) {
    fulfilmentOptions.push({
      method: "DELIVERY",
      feeMinor: offer.feeMinor,
      ...(offer.estimated ? { estimated: true as const } : {}),
      ...(offer.error ? { unavailable: true as const } : {}),
    });
  }

  const wanted = opts.fulfilment ?? fulfilmentOptions[0]?.method;
  const chosen = fulfilmentOptions.find((o) => o.method === wanted) ?? null;
  const deliveryMinor = chosen && valid.length > 0 ? chosen.feeMinor : 0;
  const delivering = chosen?.method === "DELIVERY" ? offer : null;
  // L.7: never more than the items; the percent is of the items after their discounts.
  const rewardsMinor = !opts.rewards || valid.length === 0
    ? 0
    : Math.min(goods, opts.rewards.kind === "MONEY" ? Math.max(0, Math.floor(opts.rewards.minor)) : percentOf(goods, opts.rewards.percent));
  const taxable = goods - rewardsMinor + deliveryMinor;
  // W.9: where a pickup is handed over, for Lloydminster's no-PST side.
  const storePostal = postalCodeInText(store.settings.general?.pickupAddress) ?? postalCodeInText(f.localDelivery?.startAddress);
  const tax = taxFor(f, chosen?.method ?? null, taxable, opts.postalCode, opts.locationProvince ?? null, opts.shipTo, storePostal);
  // W.7: the postal code must be in the province / state picked.
  const mismatch = delivering && opts.shipTo ? postalMismatch(opts.shipTo) : null;
  const error: Quote["error"] = chosen
    ? (tax.error ?? (mismatch ? { code: "INVALID_POSTAL_CODE" as const, message: mismatch } : null) ?? delivering?.error ?? null)
    : {
        code: "FULFILMENT_UNAVAILABLE",
        message: wanted === "DELIVERY" ? `This store doesn't deliver in ${currency}.` : "This store doesn't offer pickup.",
      };
  return {
    currency,
    lines: priced,
    subtotalMinor,
    discountMinor,
    rewardsMinor,
    fulfilmentOptions,
    fulfilment: chosen?.method ?? null,
    deliveryMinor,
    ...(delivering
      ? {
          delivery: {
            kind: delivering.kind,
            estimated: delivering.estimated,
            ...(delivering.problem ? { problem: delivering.problem } : {}),
            ...(delivering.toFree && valid.length > 0 ? { toFree: delivering.toFree } : {}),
          },
        }
      : {}),
    taxPercent: tax.percent,
    pricesIncludeTax: tax.included,
    taxLines: tax.lines,
    taxRegion: tax.region,
    taxMinor: tax.minor,
    totalMinor: taxable + (tax.included ? 0 : tax.minor),
    ok: lines.length > 0 && valid.length === lines.length && !!chosen && !error,
    error,
    ...withFx(store.settings.currencies, currency),
  };
}

function withFx(currencies: StoreSettings["currencies"], currency: string): { fx?: AppliedFx } {
  const fx = appliedFx(currencies, currency, currentFxRates());
  return fx ? { fx } : {};
}

/** The tax on `taxable` for this store and fulfilment (4.2 flat rate, or 4.4 Canada). */
function taxFor(
  f: ReturnType<typeof fulfilmentSettings>,
  method: Fulfilment | null,
  taxable: number,
  postalCode: string | undefined,
  locationProvince: CaProvince | null,
  to: ShipTo | undefined,
  storePostal: string | null = null
): {
  lines: TaxLine[];
  minor: number;
  percent: number;
  included: boolean;
  region: Quote["taxRegion"];
  error: Quote["error"];
} {
  const none = { lines: [], minor: 0, percent: 0, included: false, region: null, error: null };
  const badCode = (message: string) => ({ ...none, error: { code: "INVALID_POSTAL_CODE" as const, message } });
  const foreign = method === "DELIVERY" && to && to.country !== "CA" ? to.country : null;
  if (f.taxMode !== "FLAT" && foreign && postalCode && !isForeignPostalCode(foreign, postalCode)) {
    return badCode(foreign === "US" ? "Check the ZIP code." : "Check the postcode.");
  }
  if (f.taxMode === "HOME") {
    const home = f.homeTax;
    const percent = home ? homeTaxPercent(home) : 0;
    if (!home || !method || percent <= 0) return none;
    const state = method === "DELIVERY" && to?.country === home.country ? regionOf(to) : home.region;
    // Australia is one rate; in the US only the store's own state.
    if (method === "DELIVERY" && to && (to.country !== home.country || (home.country === "US" && state !== null && state !== home.region))) return none;
    const minor = f.pricesIncludeTax ? includedTaxOf(taxable, percent) : percentOf(taxable, percent);
    return {
      ...none,
      lines: [home.country === "AU" ? { code: "GST", label: "GST", percent, minor } : { code: "TAX", label: "Sales tax", percent, minor }],
      minor,
      percent,
      included: f.pricesIncludeTax,
      region: {
        province: home.region,
        name: home.country === "AU" ? "Australia" : REGIONS.US[home.region],
        estimated: method === "DELIVERY" && (!to || (home.country === "US" && state === null)),
      },
    };
  }
  if (f.taxMode !== "CANADA") {
    const minor = f.pricesIncludeTax ? includedTaxOf(taxable, f.taxPercent) : percentOf(taxable, f.taxPercent);
    const lines: TaxLine[] = f.taxPercent > 0 ? [{ code: "TAX", label: "Tax", percent: f.taxPercent, minor }] : [];
    return { ...none, lines, minor, percent: f.taxPercent, included: f.pricesIncludeTax };
  }
  const settings = f.canadaTax;
  // Saved settings are validated, but don't trust a half-written record: no settings, no tax.
  if (!settings || !method || !chargesAnyCanadaTax(settings)) return none;
  // Goods the store sends out of Canada are zero-rated.
  if (foreign) return none;
  let province: CaProvince = settings.homeProvince;
  let estimated = false;
  if (method === "DELIVERY") {
    if (postalCode) {
      const fromCode = provinceFromPostalCode(postalCode);
      if (!fromCode) {
        return badCode("Enter a Canadian postal code, like K1A 0B1.");
      }
      province = fromCode;
    } else {
      province = locationProvince ?? settings.homeProvince;
      estimated = true;
    }
  }
  // W.9: Lloydminster's Saskatchewan side pays GST only. Delivery: the shopper's postal code;
  // pickup: the store's pickup address (else the address local deliveries start from).
  const where = method === "DELIVERY" ? postalCode : storePostal;
  const parts = canadaTaxComponents(province, settings, { noProvincial: province === "SK" && isLloydminsterSk(where) });
  const all = parts.reduce((n, c) => n + c.percent, 0);
  const included = f.pricesIncludeTax && all > 0;
  const lines: TaxLine[] = parts.map((c) => ({
    ...c,
    minor: included ? includedPartOf(taxable, c.percent, all) : percentOf(taxable, c.percent),
  }));
  return {
    lines,
    minor: lines.reduce((n, l) => n + l.minor, 0),
    // Round away float noise (5 + 9.975)
    percent: Math.round(all * 1000) / 1000,
    included,
    region: { province, name: CA_PROVINCE_NAMES[province], estimated },
    error: null,
  };
}
