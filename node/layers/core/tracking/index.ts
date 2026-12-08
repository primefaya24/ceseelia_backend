import { MAX_LENGTH } from "../../../constants/input-limits";

/*
 * Parcel tracking on a delivery (progress.md W.3), typed by the merchant. Pure, no I/O. Links are
 * always built here from a known carrier, never typed by a merchant, so an order email can't be
 * made to link anywhere else. "OTHER" has the courier's name and the number, and no link.
 * The codes are mirrored in the webapp (`core/constants/tracking.constants.ts`).
 */
const CARRIERS = {
  CANADA_POST: { name: "Canada Post", url: (n: string) => `https://www.canadapost-postescanada.ca/track-reperage/en#/search?searchFor=${n}` },
  PUROLATOR: { name: "Purolator", url: (n: string) => `https://www.purolator.com/en/shipping/tracker?pin=${n}` },
  UPS: { name: "UPS", url: (n: string) => `https://www.ups.com/track?tracknum=${n}` },
  FEDEX: { name: "FedEx", url: (n: string) => `https://www.fedex.com/fedextrack/?trknbr=${n}` },
  DHL: { name: "DHL", url: (n: string) => `https://www.dhl.com/ca-en/home/tracking.html?tracking-id=${n}` },
  USPS: { name: "USPS", url: (n: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}` },
  AUSTRALIA_POST: { name: "Australia Post", url: (n: string) => `https://auspost.com.au/mypost/track/details/${n}` },
} as const;

type KnownCarrier = keyof typeof CARRIERS;
export type TrackingCarrier = KnownCarrier | "OTHER";
export const TRACKING_CARRIERS = [...(Object.keys(CARRIERS) as KnownCarrier[]), "OTHER"] as TrackingCarrier[];

export interface TrackingInput {
  carrier: TrackingCarrier;
  /** OTHER only: the courier's name. */
  carrierName?: string;
  number: string;
}

/** As the order keeps it (`by`: the member's userId, or "ADMIN"). */
export interface StoreOrderTracking extends TrackingInput {
  at: number;
  by: string;
}

/** What people see: the carrier's name, the number, and the carrier's page ("" for OTHER). */
export interface TrackingView {
  carrierName: string;
  number: string;
  url: string;
}

const isKnown = (c: unknown): c is KnownCarrier => typeof c === "string" && Object.prototype.hasOwnProperty.call(CARRIERS, c);

/*
 * A request's tracking, cleaned, or null if it isn't valid. Known carriers' numbers lose their
 * spaces and dashes ("1234 5678" on a receipt); another courier's number is kept as typed.
 */
export function cleanTracking(v: unknown): TrackingInput | null {
  if (!v || typeof v !== "object") return null;
  const t = v as Record<string, unknown>;
  if (typeof t.number !== "string" || t.number.length > MAX_LENGTH.trackingNumber * 2) return null;
  if (isKnown(t.carrier)) {
    const number = t.number.replace(/[\s-]/g, "").toUpperCase();
    return /^[A-Z0-9]{5,}$/.test(number) && number.length <= MAX_LENGTH.trackingNumber ? { carrier: t.carrier, number } : null;
  }
  if (t.carrier !== "OTHER" || typeof t.carrierName !== "string") return null;
  const carrierName = t.carrierName.replace(/\s+/g, " ").trim();
  const number = t.number.trim();
  if (!carrierName || carrierName.length > MAX_LENGTH.trackingCarrierName) return null;
  return /^[A-Za-z0-9][A-Za-z0-9 -]{2,}$/.test(number) && number.length <= MAX_LENGTH.trackingNumber
    ? { carrier: "OTHER", carrierName, number }
    : null;
}

export function trackingView(t: TrackingInput | undefined): TrackingView | null {
  if (!t) return null;
  if (!isKnown(t.carrier)) return { carrierName: t.carrierName ?? "", number: t.number, url: "" };
  const c = CARRIERS[t.carrier];
  return { carrierName: c.name, number: t.number, url: c.url(encodeURIComponent(t.number)) };
}
