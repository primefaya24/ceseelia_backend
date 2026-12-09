import { normalizePostalCode, provinceFromPostalCode } from "../tax/canada";
import { DeliveryCountry, isDeliveryCountry, REGIONS } from "./regions";

/*
 * Which province / state a postal code is in (progress.md W.7). Pure. The delivery fee and tax go
 * by one of the two, so an address where they disagree is refused: it would be charged for one
 * place and sent to another. Checked against the GeoNames postal code lists (2026-12-08).
 */

/** First three digits of the ZIP code; a later range wins. */
const US_ZIP3 =
  "PR 006-007 009|VI 008|MA 010-027 055|RI 028-029|NH 030-038|ME 039-049|VT 050-054 056-059|CT 060-069|NJ 070-089|AE 090-099|NY 005 100-149|PA 150-196|DE 197-199|DC 200 202-205 569|VA 201 220-246|MD 206-219|WV 247-268|NC 270-289|SC 290-299|GA 300-319 398-399|FL 320-339 341-349|AA 340|AL 350-369|TN 370-385|MS 386-397|KY 400-427|OH 430-459|IN 460-479|MI 480-499|IA 500-528|WI 530-549|MN 550-567|SD 570-577|ND 580-588|MT 590-599|IL 600-629|MO 630-658|KS 660-679|NE 680-693|LA 700-714|AR 716-729|OK 730-749|TX 733 750-799 885|CO 800-816|WY 820-831|ID 832-838|UT 840-847|AZ 850-865|NM 870-884|NV 889-898|CA 900-961|AP 962-966|HI 967-968|GU 969|OR 970-979|WA 980-994|AK 995-999";
/** ZIP codes of another state than their first three digits say. */
const US_ZIP: Record<string, string[]> = {
  "06390": ["NY"], "83414": ["WY"], "96799": ["AS"], "96950": ["MP"], "96951": ["MP"], "96952": ["MP"],
  // These cross a border (or are federal offices just outside DC).
  "72643": ["AR", "MO"], "73960": ["OK", "TX"], "20588": ["DC", "MD"], "20598": ["DC", "VA"],
};

const AU_RANGES =
  "ACT 0200-0299 2600-2618 2900-2920|NSW 1000-2599 2619-2899 2921-2999|NT 0800-0999|VIC 3000-3999 8000-8999|QLD 4000-4999 9000-9999|SA 5000-5999|WA 6000-6999|TAS 7000-7999";
/** Postcodes that cross a border: these states as well. */
const AU_ALSO: Record<string, string[]> = {
  "0872": ["SA", "WA"], "2540": ["ACT"], "2611": ["NSW"], "2618": ["NSW"], "2620": ["ACT"], "3500": ["NSW"], "3586": ["NSW"], "3644": ["NSW"],
  "3691": ["NSW"], "3707": ["NSW"], "4377": ["NSW"], "4380": ["NSW"], "4383": ["NSW"], "4385": ["NSW"], "4825": ["NT"],
};

function byRange(table: string): (n: number) => string[] {
  const ranges = table.split("|").flatMap((row) => {
    const [region, ...parts] = row.split(" ");
    return parts.map((p) => ({ region, from: Number(p.split("-")[0]), to: Number(p.split("-").pop()) }));
  });
  return (n) => ranges.filter((r) => n >= r.from && n <= r.to).slice(-1).map((r) => r.region);
}
const usStates = byRange(US_ZIP3);
const auStates = byRange(AU_RANGES);

/** The province(s) / state(s) a postal code is in; none when it isn't a real one of that country. */
export function regionsOfPostalCode(country: DeliveryCountry, raw: string): string[] {
  const code = raw.trim();
  if (country === "US") {
    const zip = /^(\d{5})(-?\d{4})?$/.exec(code)?.[1];
    return zip ? (US_ZIP[zip] ?? usStates(Number(zip.slice(0, 3)))) : [];
  }
  if (country === "AU") return /^\d{4}$/.test(code) ? [...auStates(Number(code)), ...(AU_ALSO[code] ?? [])] : [];
  const ca = normalizePostalCode(code);
  const province = provinceFromPostalCode(code);
  if (!ca || !province) return [];
  if (/^X0[ABC]/.test(ca)) return ["NU"];
  // Federal offices on both sides of the Ottawa river.
  return ca.startsWith("K1A") ? ["ON", "QC"] : [province];
}

const CODE_NAME: Record<DeliveryCountry, string> = { CA: "postal code", US: "ZIP code", AU: "postcode" };
const REGION_NAME: Record<DeliveryCountry, string> = { CA: "province", US: "state", AU: "state" };

/** Why this postal code and province / state can't be one address; null when they fit, or one isn't given yet. */
export function postalMismatch(to: { country: string; region?: string; postalCode?: string }): string | null {
  const typed = (to.region ?? "").trim().toLowerCase();
  const code = (to.postalCode ?? "").trim().toUpperCase();
  if (!isDeliveryCountry(to.country) || !typed || !code) return null;
  const names = REGIONS[to.country];
  const region = Object.keys(names).find((r) => r.toLowerCase() === typed || names[r].toLowerCase() === typed);
  if (!region) return `Check the ${REGION_NAME[to.country]} in your address.`;
  const real = regionsOfPostalCode(to.country, code);
  if (real.length === 0) return `Check the ${CODE_NAME[to.country]}.`;
  if (real.includes(region)) return null;
  const name = CODE_NAME[to.country];
  const Name = `${name[0].toUpperCase()}${name.slice(1)}`;
  // DC, the territories and military addresses (the table still knows them) aren't delivered to.
  const known = real.filter((r) => names[r]);
  if (known.length === 0) return `${Name} ${code} isn't in one of the 50 states. This store can't deliver there.`;
  return `${Name} ${code} is in ${known.map((r) => names[r]).join(" or ")}, not ${names[region]}. Check your address.`;
}
