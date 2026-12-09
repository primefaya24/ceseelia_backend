/*
 * Countries the platform delivers to and their provinces / states (W.5). Mirrored in the webapp's `regions.constants.ts`.
 * Only these (owner, 2026-12-09): Canada's 10 provinces and 3 territories, the 50 US states (no DC, territories or
 * military addresses), and Australia's 6 states and 2 mainland territories. No groupings like "Western Canada".
 */
export const DELIVERY_COUNTRIES = ["CA", "US", "AU"] as const;
export type DeliveryCountry = (typeof DELIVERY_COUNTRIES)[number];

export const COUNTRY_NAMES: Record<DeliveryCountry, string> = { CA: "Canada", US: "the United States", AU: "Australia" };

const list = (text: string): Record<string, string> =>
  Object.fromEntries(text.split("|").map((x) => [x.slice(0, x.indexOf(" ")), x.slice(x.indexOf(" ") + 1)]));

export const REGIONS: Record<DeliveryCountry, Record<string, string>> = {
  CA: list(
    "AB Alberta|BC British Columbia|MB Manitoba|NB New Brunswick|NL Newfoundland and Labrador|NS Nova Scotia|NT Northwest Territories|NU Nunavut|ON Ontario|PE Prince Edward Island|QC Quebec|SK Saskatchewan|YT Yukon"
  ),
  US: list(
    "AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming"
  ),
  AU: list(
    "ACT Australian Capital Territory|NSW New South Wales|NT Northern Territory|QLD Queensland|SA South Australia|TAS Tasmania|VIC Victoria|WA Western Australia"
  ),
};

export const isDeliveryCountry = (v: unknown): v is DeliveryCountry => (DELIVERY_COUNTRIES as readonly unknown[]).includes(v);
