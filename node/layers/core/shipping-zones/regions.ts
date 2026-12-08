/* Countries the platform delivers to and their provinces / states (W.5). Mirrored in the webapp's `regions.constants.ts`. */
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
    "AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|DC District of Columbia|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming|AS American Samoa|GU Guam|MP Northern Mariana Islands|PR Puerto Rico|VI U.S. Virgin Islands|AA Armed Forces Americas|AE Armed Forces Europe|AP Armed Forces Pacific"
  ),
  AU: list(
    "ACT Australian Capital Territory|NSW New South Wales|NT Northern Territory|QLD Queensland|SA South Australia|TAS Tasmania|VIC Victoria|WA Western Australia"
  ),
};

export const isDeliveryCountry = (v: unknown): v is DeliveryCountry => (DELIVERY_COUNTRIES as readonly unknown[]).includes(v);
