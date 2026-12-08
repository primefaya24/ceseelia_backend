import { liveStoreSettings } from "./fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { AutocompleteCommand, GeocodeCommand, GeoPlacesClient, GetPlaceCommand } from "@aws-sdk/client-geo-places";
import { CalculateRouteMatrixCommand, GeoRoutesClient } from "@aws-sdk/client-geo-routes";
import { ulid } from "ulid";

vi.mock("../layers/payments/order-checkout", async (orig) => ({
  ...(await orig<typeof import("../layers/payments/order-checkout")>()),
  createOrderCheckout: vi.fn(async () => ({ sessionId: "cs_1", url: "https://checkout.stripe/cs_1" })),
  expireOrderCheckout: vi.fn(async () => {}),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/order-code", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/order-code")>()),
  nextOrderCode: vi.fn(async () => "TS-1001"),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/membership", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/membership")>()),
  getStoreOverviewRow: vi.fn(async () => ({ storeSlug: "tea" })),
  getMembership: vi.fn(async () => ({ storeId: "x", userId: "U1", role: "MERCHANT", createdAt: 1 })),
}));
vi.mock("../layers/aws/cognito", () => ({ verifyCognitoAccessToken: vi.fn(async () => ({ sub: "s", "cognito:groups": [] })) }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/user")>()),
  findUserIdByCognitoId: vi.fn(async () => "U1"),
}));

import { createApp } from "../app";
import { suggestLimit, detailsLimit } from "../api/v1/customer/address";
import { createOrderLimit } from "../api/v1/customer/create-order";
import { quoteLimit } from "../api/v1/customer/quote";
import { locateLimit } from "../api/v1/store/delivery";
import { dailyCap, forgetDistances } from "../layers/aws/location";
import { toPublicInventory } from "../layers/aws/dynamodb/dynamo-entities/store";
import { moveSettings } from "../layers/core/fx/main-currency";
import { goLiveChecklist } from "../layers/core/go-live";
import { initStoreCategory, isStoreSettingsPure, isStoreSettingsValid, StoreOrder } from "../layers/core/interfaces/store";
import { deliveryOffer, inUnit, LocalDelivery } from "../layers/core/local-delivery";
import { distanceLimit } from "../layers/core/local-delivery/for-address";
import { statusEmail } from "../layers/notifications/order-email-templates";

const ddb = mockClient(DynamoDBDocumentClient);
const places = mockClient(GeoPlacesClient);
const routes = mockClient(GeoRoutesClient);
const app = createApp();
const STORE = ulid();
const CAT = ulid();
const TEA = ulid();
const HOME: [number, number] = [-110, 53.28];

const local = (patch: Partial<LocalDelivery> = {}): LocalDelivery => ({
  enabled: true,
  unit: "km",
  startAddress: "1 Secret St, Lloydminster",
  position: HOME,
  bands: [
    { upTo: 5, fees: { CAD: 500 }, freeOver: { CAD: 5000 } },
    { upTo: 15, fees: { CAD: 1000 } },
  ],
  ...patch,
});
const general = (patch: object = {}) => ({ deliveryEnabled: false, deliveryFees: {}, shippingFreeOver: {}, localDelivery: local(), ...patch });
const SHIP = { deliveryEnabled: true, deliveryFees: { CAD: 1500 } };

describe("deliveryOffer (W.4)", () => {
  const offer = (km?: number, goods = 1000, patch: object = {}) => deliveryOffer(general(patch), "CAD", goods, km === undefined ? undefined : { km });

  it("the nearest band that reaches the address; its edge is included", () => {
    expect(offer(3)).toMatchObject({ kind: "LOCAL", feeMinor: 500, toFree: { minor: 4000, upTo: 5, unit: "km" } });
    expect(offer(5.04)).toMatchObject({ feeMinor: 500 });
    expect(offer(5.1)).toMatchObject({ kind: "LOCAL", feeMinor: 1000 });
    expect(offer(5.1)).not.toHaveProperty("toFree");
  });

  it("past the last band: shipping when on, else out of area", () => {
    expect(offer(16, 1000, SHIP)).toMatchObject({ kind: "SHIPPING", feeMinor: 1500 });
    expect(offer(16)).toMatchObject({ kind: null, error: { code: "OUT_OF_AREA", message: expect.stringContaining("15 km") } });
  });

  it("free over, per band and for shipping", () => {
    expect(offer(3, 4999)).toMatchObject({ feeMinor: 500, toFree: { minor: 1 } });
    expect(offer(3, 5000)).toEqual({ kind: "LOCAL", feeMinor: 0, estimated: false });
    expect(offer(10, 5000)).toMatchObject({ feeMinor: 1000 });
    expect(offer(99, 8000, { ...SHIP, shippingFreeOver: { CAD: 8000 } })).toMatchObject({ kind: "SHIPPING", feeMinor: 0 });
    // 0 isn't "always free"
    expect(offer(99, 8000, { ...SHIP, shippingFreeOver: { CAD: 0 } })).toMatchObject({ feeMinor: 1500 });
  });

  it("no address yet: the lowest it could be, estimated", () => {
    expect(offer(undefined, 1000, SHIP)).toMatchObject({ feeMinor: 500, kind: null, estimated: true });
    expect(offer(undefined, 1000, { ...SHIP, deliveryFees: { CAD: 200 } })).toMatchObject({ feeMinor: 200, estimated: true });
  });

  it("an address that can't be placed is shipped, or refused", () => {
    const f = (p: object, problem: "NOT_FOUND" | "UNAVAILABLE") => deliveryOffer(general(p), "CAD", 1000, { problem });
    expect(f(SHIP, "NOT_FOUND")).toMatchObject({ kind: "SHIPPING", feeMinor: 1500, problem: "NOT_FOUND" });
    expect(f({}, "NOT_FOUND")?.error?.code).toBe("ADDRESS_NOT_FOUND");
    expect(f({}, "UNAVAILABLE")?.error?.code).toBe("DISTANCE_UNAVAILABLE");
  });

  it("without local delivery it's the flat fee as before; nothing on = none; miles", () => {
    for (const l of [null, local({ enabled: false })]) {
      expect(deliveryOffer(general({ ...SHIP, localDelivery: l }), "CAD", 1000)).toEqual({ kind: "SHIPPING", feeMinor: 1500, estimated: false });
      expect(deliveryOffer(general({ localDelivery: l }), "CAD", 1000)).toBeNull();
    }
    expect(deliveryOffer(general(), "USD", 1000)).toBeNull();
    expect(inUnit(8, "mi")).toBe(5);
    expect(offer(8, 1000, { localDelivery: local({ unit: "mi" }) })).toMatchObject({ feeMinor: 500 });
  });
});

describe("settings", () => {
  const settings = (l: unknown, g: object = {}) => {
    const s = liveStoreSettings();
    return { ...s, currencies: [{ ...s.currencies[0], currencyCode: "CAD", currencyIsDefault: true }], general: { ...s.general, localDelivery: l, ...g } } as never;
  };
  const ok = (l: unknown, g: object = {}) => isStoreSettingsPure(settings(l, g)) && isStoreSettingsValid(settings(l, g), STORE);

  it("accepts a complete one, an unfinished one that's off, and it alone as the way to get orders", () => {
    expect(ok(local())).toBe(true);
    expect(ok({ enabled: false, unit: "km", startAddress: "", bands: [] })).toBe(true);
    expect(ok(local(), { pickupEnabled: false })).toBe(true);
    expect(ok(local({ enabled: false }), { pickupEnabled: false })).toBe(false);
    expect(ok(local(), { shippingFreeOver: { CAD: 5000 } })).toBe(true);
    expect(ok(local(), { shippingFreeOver: { CAD: -1 } })).toBe(false);
  });

  it.each([
    "x",
    local({ position: undefined }),
    local({ startAddress: " " }),
    local({ bands: [] }),
    local({ position: [200, 0] }),
    local({ unit: "ly" as never }),
    local({ bands: [{ upTo: 5, fees: {} }] }),
    local({ bands: [{ upTo: 5, fees: { USD: 500 } }] }),
    local({ bands: [{ upTo: 0, fees: { CAD: 500 } }] }),
    local({ bands: [{ upTo: 501, fees: { CAD: 500 } }] }),
    local({ bands: [{ upTo: 2.5, fees: { CAD: 500 } }] }),
    local({ bands: [{ upTo: 5, fees: { CAD: 1.5 } }] }),
    local({ bands: [{ upTo: 10, fees: { CAD: 1 } }, { upTo: 5, fees: { CAD: 1 } }] }),
    local({ bands: [{ upTo: 5, fees: { CAD: 1 } }, { upTo: 5, fees: { CAD: 1 } }] }),
    local({ bands: Array.from({ length: 11 }, (_, i) => ({ upTo: i + 1, fees: { CAD: 1 } })) }),
  ])("refuses %#", (l) => expect(ok(l)).toBe(false));

  it("shoppers never get the start address or its position; fees are filled in for other currencies", () => {
    const s = liveStoreSettings();
    const rates = { date: "2026-12-08", rates: { USD: 1, CAD: 1.25, AUD: 1.5 } };
    const currencies = [{ currencyCode: "CAD", currencyIsDefault: true }, { currencyCode: "USD", currencyIsDefault: false, currencyRounding: "EXACT" }];
    const shown = toPublicInventory({ settings: { ...s, currencies, general: { ...s.general, localDelivery: local() } } as never, categories: [], items: [] }, rates);
    expect(JSON.stringify(shown)).not.toMatch(/Secret|position|53\.28/);
    expect(shown.settings.general.localDelivery!.bands[0]).toEqual({ upTo: 5, fees: { CAD: 500, USD: expect.any(Number) }, freeOver: { CAD: 5000, USD: expect.any(Number) } });
  });

  it("changing the main currency moves the bands and shipping's free-over", () => {
    const g = { localDelivery: local(), shippingFreeOver: { CAD: 8000 } } as never;
    const moved = moveSettings({ currencies: [{ currencyCode: "CAD", currencyIsDefault: true }] as never, general: g }, "USD", "KEEP_NUMBERS", null).general;
    expect(moved.localDelivery).toMatchObject({ startAddress: "1 Secret St, Lloydminster", bands: [{ upTo: 5, fees: { USD: 500 }, freeOver: { USD: 5000 } }, { upTo: 15, fees: { USD: 1000 } }] });
    expect(moved.shippingFreeOver).toEqual({ USD: 8000 });
  });

  it("local delivery alone completes Go Live's tax and delivery step", () => {
    const s = liveStoreSettings();
    const step = (l: LocalDelivery) =>
      goLiveChecklist({ settings: { ...s, general: { ...s.general, pickupEnabled: false, deliveryEnabled: false, taxReviewed: true, localDelivery: l } }, categories: [], items: [] }, { chargesEnabled: true }).find((x) => x.id === "FULFILMENT")!.ok;
    expect(step(local())).toBe(true);
    expect(step(local({ enabled: false }))).toBe(false);
  });
});

describe("quotes and orders", () => {
  const ADDRESS = { line1: "4420 50 Ave", city: "Lloydminster", region: "AB", postalCode: "t9v 0w2", country: "CA" };
  function world(g: object = {}) {
    const s = liveStoreSettings();
    const settings = {
      ...s,
      currencies: [{ currencyCode: "CAD", currencySign: "$", currencyIsDefault: true }],
      general: { ...s.general, taxPercent: 10, pricesIncludeTax: false, pickupEnabled: true, deliveryEnabled: false, deliveryFees: {}, localDelivery: local(), ...g },
      payments: { stripeAccountId: "acct", chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true },
    };
    const items = [{ storeItemId: TEA, storeItemCategoryId: CAT, storeItemName: "Tea", storeItemImageUris: [], storeItemDescription: "", storeItemHashtagIds: [], storeItemIsActive: true, storeItemStock: -1, storeItemPrices: { CAD: 1000 }, storeItemDiscountPercent: 0, storeItemCustomParams: [] }];
    ddb.on(GetCommand).callsFake((input) => ({ Item: { ...input.Key, ...settings } }));
    ddb.on(QueryCommand).callsFake((input) =>
      input.ExpressionAttributeValues[":sk_prefix"] === "CATEGORY#" ? { Items: [{ ...initStoreCategory(CAT, "Drinks"), storeCategoryIsActive: true }] } : { Items: items }
    );
    ddb.on(TransactWriteCommand).resolves({});
  }
  const found = (position = [-110.01, 53.279], patch: object = {}) =>
    places.on(GeocodeCommand).resolves({
      ResultItems: [{ PlaceId: "p", PlaceType: "PointAddress", Title: "t", Position: position, Address: { Label: "4420 50 Ave, Lloydminster", Country: { Code2: "CA" } }, MatchScores: { Overall: 1, Components: { Address: { Locality: 1, PostalCode: 1 } } }, ...patch }],
    } as never);
  const drive = (metres: number) => routes.on(CalculateRouteMatrixCommand).resolves({ RouteMatrix: [[{ Distance: metres, Duration: 1 }]] } as never);
  const call = (path: string, b: object) => request(app).post(`/api/v1${path}`).set("Host", "localhost").set("Authorization", "Bearer t").send(b);
  const quote = (b: object = {}) => call("/customer/quote", { storeId: STORE, currency: "CAD", fulfilment: "DELIVERY", lines: [{ itemId: TEA, quantity: 1 }], ...b });
  const order = (total: number, b: object = {}) =>
    call("/customer/create-order", { storeId: STORE, currency: "CAD", fulfilment: "DELIVERY", lines: [{ itemId: TEA, quantity: 1 }], expectedTotalMinor: total, customer: { name: "Ann", email: "a@example.com" }, address: ADDRESS, ...b });

  beforeEach(() => {
    for (const m of [ddb, places, routes]) m.reset();
    for (const l of [quoteLimit, createOrderLimit, distanceLimit, dailyCap, suggestLimit, detailsLimit, locateLimit]) l.reset();
    forgetDistances();
  });

  it("no address: estimated and nothing looked up; with one: the band, never the distance", async () => {
    world();
    const before = await quote();
    expect(before.body).toMatchObject({ deliveryMinor: 500, delivery: { kind: null, estimated: true }, fulfilmentOptions: [{ method: "PICKUP" }, { method: "DELIVERY", estimated: true }] });
    expect(places.calls()).toHaveLength(0);
    found();
    drive(7300);
    const res = await quote({ address: ADDRESS });
    expect(res.body).toMatchObject({ ok: true, deliveryMinor: 1000, totalMinor: 2200, delivery: { kind: "LOCAL", estimated: false } });
    expect(JSON.stringify(res.body)).not.toMatch(/7\.3|7300|Secret|-110/);
  });

  it("the order repeats the quote with no second lookup, and keeps how it goes and how far", async () => {
    world();
    found();
    drive(7300);
    await quote({ address: ADDRESS });
    const res = await order(2200);
    expect(res.status).toBe(200);
    expect(places.commandCalls(GeocodeCommand)).toHaveLength(1);
    const saved = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems![0].Put!.Item!;
    expect(saved).toMatchObject({ storeOrderType: "DELIVERY", storeOrderDeliveryKind: "LOCAL", storeOrderDistance: { value: 7.3, unit: "km" }, storeOrderDeliveryMinor: 1000 });
  });

  it("the estimate can't be paid: the order is priced on the address", async () => {
    world();
    found();
    drive(7300);
    const res = await order(1650);
    expect([res.status, res.body.code, res.body.quote.totalMinor]).toEqual([409, "PRICE_CHANGED", 2200]);
  });

  it("too far: refused before paying without measuring the drive, or shipped when that's on", async () => {
    world();
    found([-114.06, 51.04]);
    const q = await quote({ address: ADDRESS });
    expect(q.body).toMatchObject({ ok: false, error: { code: "OUT_OF_AREA" }, fulfilmentOptions: [{}, { unavailable: true }] });
    expect((await order(1100)).body.code).toBe("CART_INVALID");
    expect(routes.calls()).toHaveLength(0);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    world(SHIP);
    expect((await order(2750)).status).toBe(200);
    const saved = ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems![0].Put!.Item!;
    expect(saved.storeOrderDeliveryKind).toBe("SHIPPING");
    expect(saved).not.toHaveProperty("storeOrderDistance");
  });

  it.each([
    ["only the town", { PlaceType: "Locality" }],
    ["a street in another town", { MatchScores: { Overall: 0.7, Components: { Address: { Locality: 0.2, PostalCode: 0 } } } }],
    ["a rural postal code", { PlaceType: "PostalCode", Address: { PostalCode: "T0B 2X0" } }],
  ])("not good enough to charge by: %s", async (_n, patch) => {
    world();
    found(undefined, patch);
    expect((await quote({ address: ADDRESS })).body.error.code).toBe("ADDRESS_NOT_FOUND");
  });

  it("a town's whole postal code is good enough (new streets)", async () => {
    world();
    found(undefined, { PlaceType: "PostalCode", Address: { PostalCode: "T9V 0W2" } });
    drive(2000);
    expect((await quote({ address: ADDRESS })).body.delivery.kind).toBe("LOCAL");
  });

  it("Amazon down: shipped if on, else asked to try again, and the failure isn't remembered", async () => {
    world();
    places.on(GeocodeCommand).rejects(new Error("down"));
    expect((await quote({ address: ADDRESS })).body.error.code).toBe("DISTANCE_UNAVAILABLE");
    found();
    drive(1000);
    expect((await quote({ address: ADDRESS })).body.ok).toBe(true);
  });

  it("stores without local delivery, and pickups, never look anything up; bad addresses are 400", async () => {
    world({ ...SHIP, localDelivery: undefined });
    expect((await quote({ address: ADDRESS })).body).toMatchObject({ deliveryMinor: 1500, delivery: { kind: "SHIPPING", estimated: false } });
    expect((await order(2750)).status).toBe(200);
    world();
    await quote({ fulfilment: "PICKUP", address: ADDRESS });
    expect(places.calls()).toHaveLength(0);
    expect((await quote({ address: { ...ADDRESS, city: "" } })).status).toBe(400);
    expect((await quote({ address: "x" })).status).toBe(400);
  });

  it("W.5: the quote and the order use the address's shipping zone; a guessed fee is never charged", async () => {
    world({ localDelivery: undefined, deliveryEnabled: true, shippingZones: [{ country: "CA", regions: ["AB"], fees: { CAD: 1000 } }, { country: "US", regions: ["NY"], fees: { CAD: 2000 } }, { country: "US", regions: [], fees: { CAD: 3000 } }] });
    expect((await quote()).body).toMatchObject({ deliveryMinor: 1000, delivery: { estimated: true } });
    expect((await quote({ shipTo: { country: "CA" }, postalCode: "t9v 0w2" })).body).toMatchObject({ totalMinor: 2200, delivery: { kind: "SHIPPING", estimated: false } });
    expect((await quote({ shipTo: { country: "CA", region: "AB" }, postalCode: "M5V 2T6" })).body.error.message).toContain("Ontario");
    expect((await quote({ shipTo: { country: 1 } })).status).toBe(400);
    const us = { ...ADDRESS, postalCode: "10118", country: "US" };
    expect((await order(3300, { address: { ...us, region: "somewhere" } })).body.code).toBe("CART_INVALID");
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect((await order(3300, { address: { ...us, region: "NY" } })).status).toBe(200);
    expect((await order(2200)).status).toBe(200);
    expect(places.calls()).toHaveLength(0);
  });

  it("W.6: a Canadian-tax store ships abroad only where it set a fee, without tax", async () => {
    const tax = { localDelivery: undefined, deliveryEnabled: true, deliveryFees: { CAD: 0 }, taxMode: "CANADA", canadaTax: { homeProvince: "AB", gstRegistered: true, provincialRegistrations: [] } };
    const us = { ...ADDRESS, region: "NY", postalCode: "10118", country: "US" };
    world(tax);
    expect((await order(1000, { address: us })).body.code).toBe("DELIVERY_COUNTRY");
    world({ ...tax, shippingZones: [{ country: "US", regions: ["NY"], fees: { CAD: 2000 } }] });
    expect((await order(3000, { address: us })).status).toBe(200);
    expect((await order(3000, { address: { ...us, postalCode: "T9V 0W2" } })).body.code).toBe("CART_INVALID");
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });

  it("suggestions: real addresses only, details split into boxes, failures answer with nothing", async () => {
    places.on(AutocompleteCommand).resolves({ ResultItems: [{ PlaceId: "p1", PlaceType: "PointAddress", Title: "", Address: { Label: "350 5th Ave" } }, { PlaceId: "p2", PlaceType: "Street", Title: "", Address: { Label: "5th Ave" } }] } as never);
    expect((await call("/customer/address/suggest", { text: "350 5th", country: "US" })).body).toEqual({ suggestions: [{ id: "p1", label: "350 5th Ave" }] });
    places.on(GetPlaceCommand).resolves({ Address: { AddressNumber: "350", Street: "5th Ave", Locality: "Brooklyn", Region: { Code: "NY" }, PostalCode: "11215-2813", Country: { Code2: "US" } } } as never);
    expect((await call("/customer/address/details", { id: "p1" })).body.address).toEqual({ line1: "350 5th Ave", city: "Brooklyn", region: "NY", postalCode: "11215", country: "US" });
    // Amazon's terms: an address we save (in the order) must be asked for as stored.
    expect(places.commandCalls(GetPlaceCommand)[0].args[0].input.IntendedUse).toBe("Storage");
    places.on(AutocompleteCommand).rejects(new Error("down"));
    expect((await call("/customer/address/suggest", { text: "350 5th" })).body).toEqual({ suggestions: [] });
    expect((await call("/customer/address/suggest", { text: "35" })).status).toBe(400);
    expect((await call("/customer/address/details", { id: "../x" })).status).toBe(400);
  });

  it("the merchant's start address is looked up to be kept, with its unit", async () => {
    found([-73.98, 40.7], { Address: { Label: "350 5th Ave, NY", Country: { Code2: "US" }, Region: { Code: "NY" } } });
    const res = await call("/store/delivery/locate", { storeId: STORE, address: "350 5th ave" });
    expect(res.body).toEqual({ address: "350 5th Ave, NY", position: [-73.98, 40.7], unit: "mi", country: "US", region: "NY" });
    expect(places.commandCalls(GeocodeCommand)[0].args[0].input.IntendedUse).toBe("Storage");
    found(undefined, { PlaceType: "Locality" });
    expect((await call("/store/delivery/locate", { storeId: STORE, address: "nowhere" })).body.code).toBe("ADDRESS_NOT_FOUND");
    places.on(GeocodeCommand).rejects(new Error("down"));
    expect((await call("/store/delivery/locate", { storeId: STORE, address: "350 5th ave" })).status).toBe(503);
  });

  it("a local delivery's email says out for delivery", () => {
    const o = { storeOrderCode: "A-1", storeOrderType: "DELIVERY", storeOrderLines: [], storeOrderCurrency: "CAD" } as unknown as StoreOrder;
    const store = { storeName: "Tea", storeEmail: "", pickupAddress: "" };
    expect(statusEmail({ ...o, storeOrderDeliveryKind: "LOCAL" }, store, "SHIPPED", "https://x.test").subject).toBe("Your order A-1 is out for delivery");
    expect(statusEmail(o, store, "SHIPPED", "https://x.test").subject).toBe("Your order A-1 is on its way");
  });
});
