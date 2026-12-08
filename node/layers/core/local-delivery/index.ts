import { CURRENCY_CODES, MAX_COUNT, MAX_LENGTH, NUMBER_RANGE } from "../../../constants/input-limits";
import type { StoreItemPrices } from "../interfaces/store";
import { ShippingZone, ShipTo, zonesFor } from "../shipping-zones";
import { DeliveryCountry, isDeliveryCountry, REGIONS } from "../shipping-zones/regions";

/*
 * Local delivery (progress.md W.4). Pure, no I/O. The merchant drops orders off themselves, within
 * a driving distance of a private start address, at a fee per distance band. "Shipping" (mail or
 * courier) is the older `deliveryEnabled` / `deliveryFees` pair. A shopper only picks "Delivery":
 * their address decides which one it is. The nearest band that reaches them wins; past the last
 * band it's shipping when that's on, else the store doesn't deliver there.
 *
 * Amounts are per currency like item prices: typed in the main currency, converted for the others
 * (`withEffectiveDeliveryFees`). "Free over" compares with the items after discounts, before
 * rewards, tax and delivery.
 */
export type DistanceUnit = "km" | "mi";
export type DeliveryKind = "LOCAL" | "SHIPPING";

export interface DeliveryBand {
  /** Reaches addresses up to this far, in `unit`. */
  upTo: number;
  fees: StoreItemPrices;
  freeOver?: StoreItemPrices;
}

export interface LocalDelivery {
  enabled: boolean;
  /** From the start address's country: miles in the US, km elsewhere. */
  unit: DistanceUnit;
  /** Private: never sent to shoppers (`publicLocalDelivery`), nor is `position`. */
  startAddress: string;
  /** [longitude, latitude] of `startAddress`, from POST /store/delivery/locate. */
  position?: [number, number];
  /** Nearest first. */
  bands: DeliveryBand[];
  /**
   * W.6: the store's country and province / state (also kept with local delivery off: it's the
   * store's address, which its tax goes by). Shoppers get the country only, while it's on.
   */
  country?: DeliveryCountry;
  region?: string;
}

/** How far the shopper's address is, or why that isn't known. Undefined = no address yet. */
export type DeliveryDistance = { km: number } | { problem: "NOT_FOUND" | "UNAVAILABLE" };

export const KM_PER_MILE = 1.609344;
export const unitForCountry = (country: string): DistanceUnit => (country === "US" ? "mi" : "km");
/** A distance in the store's unit, to one decimal (what bands are compared with). */
export const inUnit = (km: number, unit: DistanceUnit) => Math.round((unit === "mi" ? km / KM_PER_MILE : km) * 10) / 10;
export const maxKm = (l: LocalDelivery) => Math.max(0, ...l.bands.map((b) => b.upTo)) * (l.unit === "mi" ? KM_PER_MILE : 1);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isMoneyMap(v: unknown): v is StoreItemPrices {
  return (
    isObject(v) &&
    Object.entries(v).every(
      ([code, n]) =>
        (CURRENCY_CODES as readonly string[]).includes(code) &&
        Number.isInteger(n) &&
        (n as number) >= NUMBER_RANGE.priceMinor.min &&
        (n as number) <= NUMBER_RANGE.priceMinor.max
    )
  );
}

export function isPosition(v: unknown): v is [number, number] {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    v.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    Math.abs(v[0]) <= 180 &&
    Math.abs(v[1]) <= 90
  );
}

/* Saved settings: the shape always; when on, also a located start address and priced bands. */
export function isLocalDeliveryValid(v: unknown, mainCurrency: string | undefined): v is LocalDelivery {
  if (!isObject(v) || typeof v.enabled !== "boolean" || (v.unit !== "km" && v.unit !== "mi")) return false;
  if (typeof v.startAddress !== "string" || v.startAddress.length > MAX_LENGTH.pickupAddress) return false;
  if (v.position !== undefined && !isPosition(v.position)) return false;
  if (v.country !== undefined && !isDeliveryCountry(v.country)) return false;
  if (v.region !== undefined && !(isDeliveryCountry(v.country) && typeof v.region === "string" && Object.keys(REGIONS[v.country]).includes(v.region))) return false;
  if (!Array.isArray(v.bands) || v.bands.length > MAX_COUNT.deliveryBands) return false;
  const { min, max } = NUMBER_RANGE.deliveryDistance;
  let last = 0;
  for (const b of v.bands) {
    if (!isObject(b) || !Number.isInteger(b.upTo) || !isMoneyMap(b.fees)) return false;
    if (b.freeOver !== undefined && !isMoneyMap(b.freeOver)) return false;
    if (!v.enabled) continue;
    const upTo = b.upTo as number;
    if (upTo < min || upTo > max || upTo <= last) return false;
    if (!Number.isInteger(b.fees[mainCurrency as keyof StoreItemPrices])) return false;
    last = upTo;
  }
  return !v.enabled || (v.bands.length > 0 && v.startAddress.trim().length > 0 && v.position !== undefined);
}

/** What shoppers may see: the bands, never where the merchant starts from. */
export function publicLocalDelivery(l: LocalDelivery): LocalDelivery {
  // The three countries we deliver in: miles = US, south of the equator = Australia.
  const country = l.country ? l.country : l.unit === "mi" ? "US" : l.position && l.position[1] < 0 ? "AU" : "CA";
  return { enabled: l.enabled, unit: l.unit, startAddress: "", bands: l.enabled ? l.bands : [], ...(l.enabled ? { country } : {}) };
}

export interface DeliveryOffer {
  /** The cheapest it could be while `estimated`. */
  feeMinor: number;
  /** Null until the address says which (then it can't be ordered yet), or when it can't be delivered. */
  kind: DeliveryKind | null;
  /** No address yet, and the fee depends on it. */
  estimated: boolean;
  /** Local delivery is on but the address couldn't be placed, so it would be shipped. */
  problem?: "NOT_FOUND" | "UNAVAILABLE";
  error?: { code: "OUT_OF_AREA" | "ADDRESS_NOT_FOUND" | "DISTANCE_UNAVAILABLE"; message: string };
  /** How much more to spend for free delivery; while estimated, for the nearest band. */
  toFree?: { minor: number; kind: DeliveryKind; upTo?: number; unit?: DistanceUnit };
}

interface DeliverySettings {
  deliveryEnabled: boolean;
  deliveryFees: StoreItemPrices;
  shippingFreeOver: StoreItemPrices;
  localDelivery: LocalDelivery | null;
  shippingZones?: ShippingZone[];
}

const amount = (m: StoreItemPrices | undefined, currency: string): number | null => {
  const n = m?.[currency as keyof StoreItemPrices];
  return Number.isInteger(n) ? (n as number) : null;
};

/* The delivery a store offers in `currency` for `goodsMinor` of items; null = none. */
export function deliveryOffer(f: DeliverySettings, currency: string, goodsMinor: number, distance?: DeliveryDistance, to?: ShipTo): DeliveryOffer | null {
  const price = (fees: StoreItemPrices, freeOver: StoreItemPrices | undefined) => {
    const fee = amount(fees, currency);
    if (fee === null) return null;
    const over = amount(freeOver, currency);
    const free = over !== null && over > 0 && goodsMinor >= over;
    return { fee: free ? 0 : fee, left: over !== null && over > 0 && fee > 0 && !free ? over - goodsMinor : 0 };
  };
  // W.5: the zone the address is in; without zones, one flat fee everywhere.
  const all = f.deliveryEnabled ? (f.shippingZones ?? []) : [];
  const offered = all.flatMap((z) => {
    const p = price(z.fees, z.freeOver);
    return p ? [{ ...z, ...p }] : [];
  });
  const match = offered.length > 0 ? zonesFor(offered, to) : null;
  const ships = match ? match.zones : [f.deliveryEnabled && !f.shippingZones?.length ? price(f.deliveryFees, f.shippingFreeOver) : null].filter((p) => p !== null);
  const ship = ships.length > 0 ? ships.reduce((a, b) => (b.fee < a.fee ? b : a)) : null;
  const sure = match?.sure ?? true;
  // Every place it could be costs the same: the fee is known before the place is.
  const same = sure || ships.every((s) => s.fee === ship?.fee && s.left === ship?.left);
  const shipping = (extra: Partial<DeliveryOffer> = {}): DeliveryOffer | null =>
    ship && {
      feeMinor: ship.fee,
      kind: sure ? "SHIPPING" : null,
      estimated: !same,
      ...(same && ship.left > 0 ? { toFree: { minor: ship.left, kind: "SHIPPING" as const } } : {}),
      ...extra,
    };
  const cannot = (code: NonNullable<DeliveryOffer["error"]>["code"], message: string): DeliveryOffer => ({
    feeMinor: 0,
    kind: null,
    estimated: false,
    error: { code, message },
  });
  const local = f.localDelivery?.enabled ? f.localDelivery : null;
  const bands = (local?.bands ?? []).flatMap((b) => {
    const p = price(b.fees, b.freeOver);
    return p ? [{ ...p, upTo: b.upTo }] : [];
  });
  if (!local || bands.length === 0) return match?.refused ? cannot("OUT_OF_AREA", match.refused) : shipping();

  const toFree = (b: (typeof bands)[number]) =>
    b.left > 0 ? { toFree: { minor: b.left, kind: "LOCAL" as const, upTo: b.upTo, unit: local.unit } } : {};
  if (!distance) {
    const feeMinor = Math.min(...bands.map((b) => b.fee), ...(ship ? [ship.fee] : []));
    return { feeMinor, kind: null, estimated: true, ...toFree(bands[0]) };
  }
  if ("problem" in distance) {
    if (ship) return shipping({ problem: distance.problem });
    return distance.problem === "NOT_FOUND"
      ? cannot("ADDRESS_NOT_FOUND", "We couldn't find this address. Check it, or message the store.")
      : cannot("DISTANCE_UNAVAILABLE", "We couldn't check the delivery distance. Please try again in a moment.");
  }
  const far = inUnit(distance.km, local.unit);
  const band = bands.find((b) => far <= b.upTo);
  if (band) return { feeMinor: band.fee, kind: "LOCAL", estimated: false, ...toFree(band) };
  if (match?.refused) return cannot("OUT_OF_AREA", `${match.refused} Local delivery reaches ${bands[bands.length - 1].upTo} ${local.unit}.`);
  return shipping() ?? cannot("OUT_OF_AREA", `This store delivers up to ${bands[bands.length - 1].upTo} ${local.unit} away, and this address is farther.`);
}
