import { liveStoreSettings } from "./fixtures";
import { describe, expect, it } from "vitest";

import { toPublicInventory } from "../layers/aws/dynamodb/dynamo-entities/store";
import { moveSettings } from "../layers/core/fx/main-currency";
import { isStoreSettingsPure, isStoreSettingsValid } from "../layers/core/interfaces/store";
import { deliveryOffer, LocalDelivery, publicLocalDelivery } from "../layers/core/local-delivery";
import { regionOf, ShippingZone, ShipTo } from "../layers/core/shipping-zones";

const zone = (country: "CA" | "US" | "AU", regions: string[], cad: number, over?: number): ShippingZone => ({ country, regions, fees: { CAD: cad }, ...(over ? { freeOver: { CAD: over } } : {}) });
const ZONES = [zone("CA", ["AB"], 1200, 8000), zone("CA", ["SK", "BC"], 1500), zone("CA", [], 2200), zone("US", ["NY"], 3000)];
const local: LocalDelivery = { enabled: true, unit: "km", startAddress: "x", position: [-110, 53], bands: [{ upTo: 10, fees: { CAD: 500 } }] };
const f = (patch: object = {}) => ({ deliveryEnabled: true, deliveryFees: { CAD: 400 }, shippingFreeOver: {}, localDelivery: null, shippingZones: ZONES, taxMode: "FLAT", ...patch });
const offer = (to?: ShipTo, patch: object = {}, goods = 1000, distance?: { km: number }) => deliveryOffer(f(patch), "CAD", goods, distance, to);
const ca = (postalCode: string, region = ""): ShipTo => ({ country: "CA", region, postalCode });

describe("shipping zones (W.5)", () => {
  it("the province's own zone, else the rest of the country", () => {
    expect(offer(ca("T5J 0N3"))).toEqual({ kind: "SHIPPING", feeMinor: 1200, estimated: false, toFree: { minor: 7000, kind: "SHIPPING" } });
    expect(offer(ca("T5J 0N3"), {}, 8000)).toMatchObject({ feeMinor: 0 });
    expect(offer(ca("S7K 0J5"))).toMatchObject({ feeMinor: 1500 });
    expect(offer(ca("B3H 1A1"))).toMatchObject({ feeMinor: 2200 });
  });

  it("in Canada the postal code decides, not the province picked; Nunavut isn't NT", () => {
    expect(offer(ca("B3H 1A1", "AB"))).toMatchObject({ feeMinor: 2200 });
    expect([regionOf(ca("X0A 0H0")), regionOf(ca("X1A 1A1")), regionOf({ country: "US", region: "new york" }), regionOf({ country: "AU", region: "NT" }), regionOf({ country: "US", region: "x" })]).toEqual(["NU", "NT", "NY", "NT", null]);
  });

  it("places in no zone are refused by name", () => {
    expect(offer({ country: "AU", region: "VIC" })?.error).toEqual({ code: "OUT_OF_AREA", message: "This store doesn't ship to Australia." });
    expect(offer({ country: "US", region: "FL" })?.error?.message).toBe("This store doesn't ship to Florida.");
  });

  it("not known yet: the lowest, estimated; one zone for one country is exact", () => {
    expect(offer()).toMatchObject({ feeMinor: 1200, kind: null, estimated: true });
    expect(offer({ country: "US" })).toMatchObject({ feeMinor: 3000, kind: null, estimated: false });
    expect(offer({ country: "CA" })).toMatchObject({ feeMinor: 1200, kind: null, estimated: true });
    expect(offer(undefined, { shippingZones: [zone("CA", [], 900)] })).toMatchObject({ feeMinor: 900, kind: "SHIPPING", estimated: false });
  });

  it("no zones: the flat fee everywhere, as before", () => {
    for (const to of [undefined, ca("B3H 1A1"), { country: "AU" }]) expect(offer(to, { shippingZones: [] })).toEqual({ kind: "SHIPPING", feeMinor: 400, estimated: false });
  });

  it("shipping off: none", () => {
    expect(offer(ca("T5J 0N3"), { deliveryEnabled: false })).toBeNull();
  });

  it("with local delivery: near is local, far is the zone, nowhere is refused", () => {
    const l = { localDelivery: local };
    expect(offer(ca("T5J 0N3"), l, 1000, { km: 3 })).toMatchObject({ kind: "LOCAL", feeMinor: 500 });
    expect(offer(ca("S7K 0J5"), l, 1000, { km: 300 })).toMatchObject({ kind: "SHIPPING", feeMinor: 1500 });
    expect(offer({ country: "US", region: "FL" }, l, 1000, { km: 3000 })?.error?.message).toContain("Local delivery reaches 10 km");
    expect(offer(undefined, l)).toMatchObject({ feeMinor: 500, estimated: true });
  });

  it("shoppers get the local delivery's country, not its address", () => {
    expect(publicLocalDelivery(local)).toEqual({ enabled: true, unit: "km", startAddress: "", bands: local.bands, country: "CA" });
    expect(publicLocalDelivery({ ...local, position: [151, -33] }).country).toBe("AU");
    expect(publicLocalDelivery({ ...local, unit: "mi" }).country).toBe("US");
  });

  const s = liveStoreSettings();
  const CAD = [{ ...s.currencies[0], currencyCode: "CAD", currencyIsDefault: true }];
  const ok = (shippingZones: unknown, general: object = {}) => {
    const settings = { ...s, currencies: CAD, general: { ...s.general, deliveryEnabled: true, shippingZones, ...general } } as never;
    return isStoreSettingsPure(settings) && isStoreSettingsValid(settings, "01JBZ0000000000000000000AA");
  };

  it("settings: valid ones", () => {
    expect(ok(ZONES)).toBe(true);
    expect(ok([{ ...ZONES[0], fees: {} }], { deliveryEnabled: false })).toBe(true);
    expect(ok([], { deliveryFees: { CAD: 400 } })).toBe(true);
  });

  it.each([
    ["no fee", [{ ...ZONES[0], fees: {} }]],
    ["no zones and no flat fee", []],
    ["a province twice", [ZONES[0], zone("CA", ["AB", "ON"], 1)]],
    ["two rests", [zone("CA", [], 1), zone("CA", [], 2)]],
    ["unknown province", [zone("CA", ["XX"], 1)]],
    ["inherited name", [zone("CA", ["toString"], 1)]],
    ["unknown country", [{ ...ZONES[0], country: "FR" }]],
    ["negative fee", [zone("CA", [], -1)]],
    ["not objects", [null]],
    ["too many", Array.from({ length: 81 }, () => ZONES[0])],
  ])("settings refused: %s", (_n, zones) => expect(ok(zones)).toBe(false));

  it("currencies: shoppers get converted fees; a main currency change moves them", () => {
    const currencies = [...CAD, { ...CAD[0], currencyCode: "USD", currencyIsDefault: false }];
    const shown = toPublicInventory({ settings: { ...s, currencies, general: { ...s.general, shippingZones: ZONES } } as never, categories: [], items: [] }, { date: "2026-12-08", rates: { USD: 1, CAD: 1.25, AUD: 1.5 } } as never);
    expect(shown.settings.general.shippingZones![0]).toMatchObject({ fees: { CAD: 1200, USD: expect.any(Number) }, freeOver: { USD: expect.any(Number) } });
    const moved = moveSettings({ currencies: CAD, general: { ...s.general, shippingZones: ZONES } } as never, "USD", "KEEP_NUMBERS", null).general.shippingZones!;
    expect(moved[0]).toEqual({ country: "CA", regions: ["AB"], fees: { USD: 1200 }, freeOver: { USD: 8000 } });
  });
});

describe("the places list (2026-12-09)", () => {
  it("has the 13 provinces and territories, the 50 states and Australia's 8, nothing else", async () => {
    const { REGIONS } = await import("../layers/core/shipping-zones/regions");
    expect(Object.keys(REGIONS.CA)).toHaveLength(13);
    expect(Object.keys(REGIONS.US)).toHaveLength(50);
    expect(Object.keys(REGIONS.AU)).toHaveLength(8);
    for (const code of ["DC", "PR", "GU", "VI", "AS", "MP", "AA", "AE", "AP"]) expect(REGIONS.US[code]).toBeUndefined();
  });
});
