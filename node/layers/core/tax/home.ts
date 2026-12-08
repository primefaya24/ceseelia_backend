import { NUMBER_RANGE } from "../../../constants/input-limits";
import { isInRange } from "../utils/validation";
import { REGIONS } from "../shipping-zones/regions";

/*
 * Sales tax for stores in the US and Australia (progress.md W.6; `taxMode: "HOME"`). Pure. General
 * rules, not tax advice. Canadian stores use ./canada.ts.
 *   - Australia: a store registered for GST charges 10% on orders that stay in Australia; exports
 *     are GST-free.
 *   - US: a store that collects sales tax in its own state types that rate; orders to other states
 *     and countries aren't taxed. (City and county rates would need a tax service.)
 *   - Not registered: no tax at all.
 */
export interface HomeTaxSettings {
  country: "US" | "AU";
  region: string;
  registered: boolean;
  /** US only: the store's own combined rate. */
  percent: number;
}

export const AU_GST_PERCENT = 10;

export function isHomeTaxSettings(v: unknown): v is HomeTaxSettings {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const s = v as HomeTaxSettings;
  return (
    (s.country === "US" || s.country === "AU") &&
    typeof s.region === "string" &&
    Object.keys(REGIONS[s.country]).includes(s.region) &&
    typeof s.registered === "boolean" &&
    typeof s.percent === "number" &&
    isInRange(s.percent, NUMBER_RANGE.taxPercent)
  );
}

export const homeTaxPercent = (s: HomeTaxSettings) => (!s.registered ? 0 : s.country === "AU" ? AU_GST_PERCENT : s.percent);

const POSTAL: Record<string, RegExp> = { US: /^\d{5}(-?\d{4})?$/, AU: /^\d{4}$/ };
/** Outside Canada: the code must be that country's, so a Canadian address can't be sent as "US" for no tax. */
export const isForeignPostalCode = (country: string, code: string) => POSTAL[country]?.test(code.trim()) ?? false;
