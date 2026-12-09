import { describe, expect, it } from "vitest";
import { postalMismatch, regionsOfPostalCode } from "../layers/core/shipping-zones/postal";

describe("postal code and province / state (W.7)", () => {
  it("knows where a code is, odd ones and ones across a border too", () => {
    const at = (c: "CA" | "US" | "AU", codes: string[]) => codes.map((x) => regionsOfPostalCode(c, x).join("/"));
    expect(at("CA", ["t9v 0w2", "S9V0T8", "X0A 0H0", "X1A 1A1", "K1A 0B1", "90210"])).toEqual(["AB", "SK", "NU", "NT", "ON/QC", ""]);
    expect(at("US", ["10118", "10118-0001", "06390", "06101", "73301", "73101", "00901", "96799", "09001", "00000"])).toEqual(["NY", "NY", "NY", "CT", "TX", "OK", "PR", "AS", "AE", ""]);
    expect(at("AU", ["2000", "2600", "2620", "0800", "0872", "3000", "0001"])).toEqual(["NSW", "ACT", "NSW/ACT", "NT", "NT/SA/WA", "VIC", ""]);
  });

  it("refuses the two together when they disagree, and says why; not while one is missing", () => {
    const no = (country: string, region: string, postalCode: string) => postalMismatch({ country, region, postalCode });
    expect(no("US", "TX", "10118")).toBe("ZIP code 10118 is in New York, not Texas. Check your address.");
    expect(no("CA", "ON", "t9v 0w2")).toBe("Postal code T9V 0W2 is in Alberta, not Ontario. Check your address.");
    expect([no("US", "TX", "00000"), no("US", "Nowhere", "10118")]).toEqual(["Check the ZIP code.", "Check the state in your address."]);
    // DC, territories and military ZIPs: only the 50 states are delivered to (2026-12-09).
    expect(no("US", "VA", "20001")).toBe("ZIP code 20001 isn't in one of the 50 states. This store can't deliver there.");
    expect(no("US", "TX", "00901")).toBe("ZIP code 00901 isn't in one of the 50 states. This store can't deliver there.");
    expect(no("US", "MD", "20588")).toBe(null);
    expect([no("US", "new york", "10118"),no("AU", "ACT", "2620"), no("CA", "", "T9V 0W2"), no("CA", "AB", "")]).toEqual([null, null, null, null]);
  });
});
