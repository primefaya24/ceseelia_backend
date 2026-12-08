import { MAX_COUNT } from "../../../constants/input-limits";
import type { StoreItemPrices } from "../interfaces/store";
import { isMoneyMap } from "../local-delivery";
import { normalizePostalCode, provinceFromPostalCode } from "../tax/canada";
import { COUNTRY_NAMES, DeliveryCountry, isDeliveryCountry, REGIONS } from "./regions";

/*
 * Shipping zones (progress.md W.5). Pure. A zone is some provinces / states of a country, or (with
 * no `regions`) everywhere in it that no other zone names. A place in no zone isn't shipped to.
 * Stores with no zones (saved before W.5) keep one flat fee everywhere: `deliveryFees` and
 * `shippingFreeOver`. With Canadian tax a store ships in Canada only, so its other zones wait.
 */
export interface ShippingZone {
  country: DeliveryCountry;
  regions: string[];
  fees: StoreItemPrices;
  freeOver?: StoreItemPrices;
}

/** Where a parcel goes, as far as the shopper has typed it. */
export interface ShipTo {
  country: string;
  region?: string;
  postalCode?: string;
}

export const zonesInUse = (zones: ShippingZone[], taxMode: string | undefined) =>
  taxMode === "CANADA" ? zones.filter((z) => z.country === "CA") : zones;

/* The shape always; when shipping is on, also a main-currency fee each and one zone in use. */
export function areShippingZonesValid(v: unknown, opts: { enabled: boolean; main: string | undefined; taxMode: string }): v is ShippingZone[] {
  if (!Array.isArray(v) || v.length > MAX_COUNT.shippingZones) return false;
  const seen = new Set<string>();
  for (const z of v as ShippingZone[]) {
    if (typeof z !== "object" || z === null || !isDeliveryCountry(z.country) || !Array.isArray(z.regions)) return false;
    if (!isMoneyMap(z.fees) || (z.freeOver !== undefined && !isMoneyMap(z.freeOver))) return false;
    for (const r of z.regions.length > 0 ? z.regions : ["*"]) {
      if (typeof r !== "string" || (z.regions.length > 0 && !Object.keys(REGIONS[z.country]).includes(r))) return false;
      if (seen.has(`${z.country}-${r}`)) return false;
      seen.add(`${z.country}-${r}`);
    }
  }
  if (!opts.enabled || v.length === 0) return true;
  const used = zonesInUse(v, opts.taxMode);
  return used.length > 0 && used.every((z) => Number.isInteger(z.fees[opts.main as keyof StoreItemPrices]));
}

/*
 * The province / state: in Canada from the postal code (as tax is), so a wrong pick can't change
 * the fee; elsewhere the one picked, by code or name. Null when it can't be told.
 */
export function regionOf(to: ShipTo): string | null {
  if (!isDeliveryCountry(to.country)) return null;
  if (to.country === "CA") {
    const code = normalizePostalCode(to.postalCode);
    // Tax treats all of X as NT (same tax); Nunavut is X0A to X0C.
    if (code && /^X0[ABC]/.test(code)) return "NU";
    const province = provinceFromPostalCode(to.postalCode);
    if (province) return province;
  }
  const typed = (to.region ?? "").trim().toLowerCase();
  const found = Object.entries(REGIONS[to.country]).find(([code, name]) => typed === code.toLowerCase() || typed === name.toLowerCase());
  return found ? found[0] : null;
}

/** The one zone for this place; the ones it could still be; or (none) why it isn't shipped to. */
export function zonesFor<Z extends Pick<ShippingZone, "country" | "regions">>(zones: Z[], to: ShipTo | undefined): { zones: Z[]; sure: boolean; refused?: string } {
  if (!to) return { zones, sure: zones.length === 1 && zones[0].regions.length === 0 };
  const here = zones.filter((z) => z.country === to.country);
  if (here.length === 0) {
    return { zones: [], sure: true, refused: `This store doesn't ship to ${isDeliveryCountry(to.country) ? COUNTRY_NAMES[to.country] : "this country"}.` };
  }
  const rest = here.find((z) => z.regions.length === 0);
  if (rest && here.length === 1) return { zones: here, sure: true };
  const region = regionOf(to);
  if (!region) return { zones: here, sure: false };
  const zone = here.find((z) => z.regions.includes(region)) ?? rest;
  if (zone) return { zones: [zone], sure: true };
  return { zones: [], sure: true, refused: `This store doesn't ship to ${REGIONS[to.country as DeliveryCountry][region]}.` };
}
