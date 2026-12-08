import { liveStoreSettings } from "./fixtures";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";

import { initStoreCategory, isStoreSettingsPure, isStoreSettingsValid } from "../layers/core/interfaces/store";
import { includedTaxOf, priceLines } from "../layers/core/pricing";
import { ShipTo } from "../layers/core/shipping-zones";

const CAT = ulid();
const ITEM = ulid();
const s = liveStoreSettings();
/* One item at 100.00; shipping is free everywhere, so tax is on 100.00. */
const store = (general: object) =>
  ({
    settings: { currencies: [{ currencyCode: "CAD", currencySign: "$", currencyIsDefault: true }], general: { deliveryEnabled: true, deliveryFees: { CAD: 0 }, ...general } },
    categories: [{ ...initStoreCategory(CAT, "All"), storeCategoryIsActive: true }],
    items: [{ storeItemId: ITEM, storeItemCategoryId: CAT, storeItemName: "Frame", storeItemImageUris: [], storeItemDescription: "", storeItemHashtagIds: [], storeItemIsActive: true, storeItemStock: -1, storeItemPrices: { CAD: 10000 }, storeItemDiscountPercent: 0, storeItemCustomParams: [] }],
  }) as never;
const price = (general: object, to?: ShipTo) =>
  priceLines(store(general), [{ itemId: ITEM, quantity: 1, params: [] }], "CAD", { fulfilment: to ? "DELIVERY" : "PICKUP", ...(to ? { shipTo: to, postalCode: to.postalCode } : {}) });
const canada = (patch: object = {}, more: object = {}) => ({ taxMode: "CANADA", canadaTax: { homeProvince: "AB", gstRegistered: true, provincialRegistrations: [], ...patch }, ...more });
const home = (patch: object, more: object = {}) => ({ taxMode: "HOME", homeTax: { country: "US", region: "NY", registered: true, percent: 8.875, ...patch }, ...more });
const ON = { country: "CA", postalCode: "M5V 2T6" };
const QC = { country: "CA", postalCode: "H2X 1Y4" };
const NY = { country: "US", region: "NY", postalCode: "10118" };
const NJ = { country: "US", region: "NJ", postalCode: "07030" };
const VIC = { country: "AU", region: "VIC", postalCode: "3000" };

describe("tax by place (W.6)", () => {
  it("a store that isn't registered never charges tax", () => {
    for (const to of [undefined, ON, QC, NY]) expect(price(canada({ gstRegistered: false }), to)).toMatchObject({ taxMinor: 0, totalMinor: 10000, ok: true });
    expect(price(home({ registered: false }), NY)).toMatchObject({ taxMinor: 0, ok: true });
    expect(price(home({ country: "AU", region: "VIC", registered: false, percent: 0 }), VIC)).toMatchObject({ taxMinor: 0, ok: true });
  });

  it("Canada: by province at home, nothing abroad", () => {
    expect(price(canada())).toMatchObject({ taxMinor: 500, totalMinor: 10500 });
    expect(price(canada(), ON)).toMatchObject({ taxMinor: 1300, taxRegion: { province: "ON", estimated: false } });
    for (const to of [NY, VIC]) expect(price(canada(), to)).toMatchObject({ taxMinor: 0, taxLines: [], taxRegion: null, totalMinor: 10000, ok: true });
  });

  it("a Canadian address can't be sent as a US one to skip the tax", () => {
    expect(price(canada(), { ...NY, postalCode: "M5V 2T6" })).toMatchObject({ ok: false, error: { code: "INVALID_POSTAL_CODE" } });
    expect(price(canada({ gstRegistered: false }), { ...VIC, postalCode: "10118" }).error?.code).toBe("INVALID_POSTAL_CODE");
  });

  it("Canada, prices include tax: the total stays, the parts are inside it; abroad there are none", () => {
    const inc = { pricesIncludeTax: true };
    expect(price(canada({}, inc))).toMatchObject({ totalMinor: 10000, taxMinor: 476, pricesIncludeTax: true });
    expect(price(canada({}, inc), ON)).toMatchObject({ totalMinor: 10000, taxMinor: 1150 });
    const qc = price(canada({ provincialRegistrations: ["QC"] }, inc), QC);
    expect(qc.taxLines.map((l) => [l.code, l.minor])).toEqual([["GST", 435], ["QST", 868]]);
    expect(qc).toMatchObject({ totalMinor: 10000, taxMinor: 1303, taxPercent: 14.975 });
    expect(price(canada({}, inc), NY)).toMatchObject({ totalMinor: 10000, taxMinor: 0, pricesIncludeTax: false });
    expect(includedTaxOf(10500, 5)).toBe(500);
  });

  it("US: the store's own rate in its own state and at pickup; nothing elsewhere", () => {
    expect(price(home({}))).toMatchObject({ taxMinor: 888, taxLines: [{ label: "Sales tax", percent: 8.875 }] });
    expect(price(home({}), NY)).toMatchObject({ taxMinor: 888, taxRegion: { name: "New York", estimated: false } });
    for (const to of [NJ, ON, VIC]) expect(price(home({}), to)).toMatchObject({ taxMinor: 0, ok: true });
    expect(price(home({}), { country: "US", region: "", postalCode: "10118" }).taxRegion?.estimated).toBe(true);
  });

  it("Australia: 10% GST anywhere in it, whatever percent is saved; exports have none", () => {
    const au = home({ country: "AU", region: "NSW", percent: 3 }, { pricesIncludeTax: true });
    expect(price(au, VIC)).toMatchObject({ totalMinor: 10000, taxMinor: 909, taxLines: [{ code: "GST", percent: 10 }] });
    expect(price(au, NY)).toMatchObject({ totalMinor: 10000, taxMinor: 0 });
  });

  it("stores set up before keep their flat rate everywhere", () => {
    for (const to of [undefined, ON, NY]) expect(price({ taxPercent: 5 }, to)).toMatchObject({ taxMinor: 500 });
  });

  const ok = (general: object) => {
    const settings = { ...s, general: { ...s.general, ...general } } as never;
    return isStoreSettingsPure(settings) && isStoreSettingsValid(settings, ulid());
  };
  it("settings", () => {
    expect(ok(home({}))).toBe(true);
    for (const bad of [{ country: "CA" }, { region: "ON" }, { percent: 31 }, { percent: "8" }, { registered: 1 }]) expect(ok(home(bad))).toBe(false);
    expect(ok({ taxMode: "HOME" })).toBe(false);
    const at = (patch: object) => ok({ localDelivery: { enabled: false, unit: "km", startAddress: "", bands: [], ...patch } });
    expect([at({ country: "CA", region: "AB" }), at({ country: "CA", region: "NY" }), at({ region: "AB" }), at({ country: "FR" })]).toEqual([true, false, false, false]);
  });
});
