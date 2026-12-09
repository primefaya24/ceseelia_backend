import { describe, it, expect } from "vitest";

import {
  CA_PROVINCES,
  CA_TAX_RATES,
  canadaTaxComponents,
  isLloydminsterSk,
  normalizePostalCode,
  postalCodeInText,
  provinceFromPostalCode,
} from "../layers/core/tax/canada";

const registered = { homeProvince: "ON" as const, gstRegistered: true, provincialRegistrations: [] };

describe("Canadian tax rules (4.4)", () => {
  it("normalizes valid postal codes and refuses anything else", () => {
    expect(normalizePostalCode("k1a0b1")).toBe("K1A 0B1");
    expect(normalizePostalCode(" M5V 3L9 ")).toBe("M5V 3L9");
    expect(normalizePostalCode("V6B-1A1")).toBe("V6B 1A1");
    for (const bad of ["", "12345", "K1A 0B", "D1A 0B1", "W1A 0B1", "K1A 0B1X", "K1A0O1", "<script>", "K1A 0B1".repeat(2)]) {
      expect(normalizePostalCode(bad)).toBeNull();
    }
    expect(normalizePostalCode(12345 as unknown as string)).toBeNull();
  });

  it("finds the province from the first letter", () => {
    expect(provinceFromPostalCode("M5V 3L9")).toBe("ON");
    expect(provinceFromPostalCode("H2X 1Y4")).toBe("QC");
    expect(provinceFromPostalCode("V6B 1A1")).toBe("BC");
    expect(provinceFromPostalCode("T2P 1J9")).toBe("AB");
    expect(provinceFromPostalCode("B3H 1A1")).toBe("NS");
    expect(provinceFromPostalCode("X1A 2P5")).toBe("NT");
    expect(provinceFromPostalCode("90210")).toBeNull();
  });

  it("has a rate entry for every province", () => {
    for (const p of CA_PROVINCES) expect(CA_TAX_RATES[p]).toBeDefined();
  });

  it("charges HST in HST provinces, GST elsewhere, and PST/QST only where registered", () => {
    expect(canadaTaxComponents("ON", registered)).toEqual([{ code: "HST", label: "HST", percent: 13 }]);
    expect(canadaTaxComponents("NS", registered)).toEqual([{ code: "HST", label: "HST", percent: 14 }]);
    expect(canadaTaxComponents("AB", registered)).toEqual([{ code: "GST", label: "GST", percent: 5 }]);
    expect(canadaTaxComponents("BC", registered)).toEqual([{ code: "GST", label: "GST", percent: 5 }]);
    expect(canadaTaxComponents("BC", { ...registered, provincialRegistrations: ["BC"] })).toEqual([
      { code: "GST", label: "GST", percent: 5 },
      { code: "PST", label: "PST", percent: 7 },
    ]);
    expect(canadaTaxComponents("QC", { ...registered, provincialRegistrations: ["QC"] })[1]).toEqual({
      code: "QST",
      label: "QST",
      percent: 9.975,
    });
  });

  it("a small supplier (not registered) charges no GST/HST", () => {
    expect(canadaTaxComponents("ON", { ...registered, gstRegistered: false })).toEqual([]);
    expect(canadaTaxComponents("MB", { ...registered, gstRegistered: false, provincialRegistrations: ["MB"] })).toEqual([
      { code: "RST", label: "RST", percent: 7 },
    ]);
  });

  it("Lloydminster's Saskatchewan side (S9V) charges no PST, even when registered (W.9)", () => {
    const sk = { ...registered, homeProvince: "SK" as const, provincialRegistrations: ["SK" as const] };
    expect(canadaTaxComponents("SK", sk, { noProvincial: true })).toEqual([{ code: "GST", label: "GST", percent: 5 }]);
    expect(canadaTaxComponents("SK", sk)).toHaveLength(2);
    expect(["S9V 0T8", "s9v0t8", "S9V-1A1"].map(isLloydminsterSk)).toEqual([true, true, true]);
    expect(["T9V 1G9", "S4P 3Y2", "S9W 1A1", "", undefined].map(isLloydminsterSk)).toEqual([false, false, false, false, false]);
  });

  it("finds a postal code inside a typed address", () => {
    expect(postalCodeInText("4910 50 St, Lloydminster, SK S9V 0T8, Canada")).toBe("S9V 0T8");
    expect(postalCodeInText("Lloydminster SK s9v0t8")).toBe("S9V 0T8");
    expect([postalCodeInText("123 Main St, Lloydminster"), postalCodeInText(undefined)]).toEqual([null, null]);
  });
});

