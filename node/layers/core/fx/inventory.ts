/*
 * T.4d: an item's and a store's prices in every offered currency (set by hand, else converted;
 * rules in ./index.ts). Applied where prices are read for shoppers: `toPublicInventory` (the
 * storefront, the item link, Go Live's item count, the quote and create-order, which price from
 * it). The merchant's own reads keep the stored prices; the webapp shows the automatic ones with
 * the same rules.
 */
import { StoreItem, StoreItemPrices, StoreSettings } from "../interfaces/store";
import { variantTotals } from "../variants";
import { effectivePrices, FxRates } from ".";

type Currencies = StoreSettings["currencies"];

/** The item with prices (and its variant rows' prices) for every offered currency. */
export function withEffectiveItemPrices(source: StoreItem, currencies: Currencies, rates: FxRates | null): StoreItem {
  const item = withEffectiveParamPrices(source, currencies, rates);
  const rows = item.storeItemVariants ?? [];
  if (rows.length === 0) {
    return { ...item, storeItemPrices: effectivePrices(item.storeItemPrices, currencies, rates).prices as StoreItemPrices };
  }
  const filled = rows.map((v) => ({
    ...v,
    storeVariantPrices: effectivePrices(v.storeVariantPrices, currencies, rates).prices as StoreItemPrices,
  }));
  // The item's own prices are its sold rows' lowest, as on save (withVariantTotals).
  return { ...item, storeItemVariants: filled, storeItemPrices: variantTotals(filled).prices };
}

/** Settings with a delivery fee for every offered currency (a fee set by hand wins). */
export function withEffectiveDeliveryFees<S extends Pick<StoreSettings, "currencies"> & { general?: Partial<StoreSettings["general"]> }>(
  settings: S,
  rates: FxRates | null
): S {
  const g = settings.general;
  const filled = (m: StoreItemPrices) => effectivePrices(m, settings.currencies, rates).prices as StoreItemPrices;
  const has = (m: StoreItemPrices | undefined): m is StoreItemPrices => !!m && Object.keys(m).length > 0;
  const each = <T extends { fees: StoreItemPrices; freeOver?: StoreItemPrices }>(rows: T[]): T[] =>
    rows.map((b) => ({ ...b, fees: filled(b.fees), ...(has(b.freeOver) ? { freeOver: filled(b.freeOver) } : {}) }));
  const local = g?.localDelivery;
  if (!has(g?.deliveryFees) && !has(g?.shippingFreeOver) && !g?.shippingZones && !local) return settings;
  return {
    ...settings,
    general: {
      ...g,
      ...(has(g?.deliveryFees) ? { deliveryFees: filled(g.deliveryFees) } : {}),
      ...(has(g?.shippingFreeOver) ? { shippingFreeOver: filled(g.shippingFreeOver) } : {}),
      // W.4: each band's fee and "free over".
      ...(local ? { localDelivery: { ...local, bands: each(local.bands) } } : {}),
      ...(g?.shippingZones ? { shippingZones: each(g.shippingZones) } : {}),
    },
  };
}

/** Stage AA: the params' extra prices (option prices, a text field's price) in every offered currency. */
function withEffectiveParamPrices(item: StoreItem, currencies: Currencies, rates: FxRates | null): StoreItem {
  const params = item.storeItemCustomParams ?? [];
  if (!params.some((p) => p.storeParamOptionPrices || p.storeParamPrice)) return item;
  const fill = (m: StoreItemPrices): StoreItemPrices =>
    Object.keys(m).length === 0 ? {} : (effectivePrices(m, currencies, rates).prices as StoreItemPrices);
  return {
    ...item,
    storeItemCustomParams: params.map((p) => ({
      ...p,
      ...(p.storeParamOptionPrices ? { storeParamOptionPrices: p.storeParamOptionPrices.map(fill) } : {}),
      ...(p.storeParamPrice ? { storeParamPrice: fill(p.storeParamPrice) } : {}),
    })),
  };
}
