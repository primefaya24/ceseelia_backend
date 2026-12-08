import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { getStoreDomain } from "../layers/aws/dynamodb/dynamo-entities/domain";
import { mockClient } from "aws-sdk-client-mock";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ulid } from "ulid";

vi.mock("../layers/aws/cognito", () => ({ verifyCognitoAccessToken: vi.fn() }));
vi.mock("../config", async (orig) => ({ ...(await orig<object>()), CUSTOM_DOMAINS_ENABLED: true }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/domain", async (orig) => ({
  ...(await orig<object>()),
  getStoreDomain: vi.fn(async () => null),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/user")>()),
  findUserIdByCognitoId: vi.fn(async () => "USER1"),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/membership", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/membership")>()),
  getMembership: vi.fn(),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/store", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/store")>()),
  getStoreInventoryData: vi.fn(),
}));
vi.mock("../layers/payments/account-status", async (orig) => ({
  ...(await orig<typeof import("../layers/payments/account-status")>()),
  readStoreStripeAccount: vi.fn(),
}));
vi.mock("../layers/core/store-validation", async (orig) => ({
  ...(await orig<typeof import("../layers/core/store-validation")>()),
  runSmartStoreValidation: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../layers/notifications/admin-alerts", () => ({
  notifyStoreFlagged: vi.fn(async () => {}),
  notifyItemsFlagged: vi.fn(async () => {}),
}));

import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { getMembership } from "../layers/aws/dynamodb/dynamo-entities/membership";
import {
  createStore,
  getStoreInventoryData,
  withoutAdminSettings,
} from "../layers/aws/dynamodb/dynamo-entities/store";
import { readStoreStripeAccount } from "../layers/payments/account-status";
import { runSmartStoreValidation, StoreCheckTimeoutError } from "../layers/core/store-validation";
import { AiCheckNotConfiguredError } from "../layers/core/store-validation/ai";
import { goLiveCheckLimiter } from "../api/v1/store/go-live/go-live";
import { notifyStoreFlagged } from "../layers/notifications/admin-alerts";
import { billingCurrencyFor, goLiveChecklist } from "../layers/core/go-live";
import { initStoreCategory, initStoreSettings, StoreInventoryData, StoreItem } from "../layers/core/interfaces/store";
import { planOptions } from "../api/v1/store/go-live/shared";
import { setPaidPlansEnabledForTests } from "../layers/core/plans";
import { createApp } from "../app";

const ddb = mockClient(DynamoDBDocumentClient);
const app = createApp();
const STORE = "01JBZ0000000000000000000AA";
const CAT = ulid();

/** A draft that has everything Go Live needs. */
function readyStore(patch: (d: StoreInventoryData) => void = () => {}): StoreInventoryData {
  const s = initStoreSettings();
  const data: StoreInventoryData = {
    settings: {
      ...s,
      storeInfo: { ...s.storeInfo, storeName: "Northern Hoop" },
      general: { ...s.general, pickupEnabled: true, pickupAddress: "1 Main St", taxReviewed: true },
      lifecycle: { status: "DRAFT", plan: "NONE" },
    },
    categories: [{ ...initStoreCategory(CAT, "Hoops"), storeCategoriyId: CAT, storeCategoryIsActive: true }],
    items: [
      {
        storeItemId: ulid(),
        storeItemName: "Hoop",
        storeItemCategoryId: CAT,
        storeItemIsActive: true,
        storeItemPrices: { [s.currencies[0].currencyCode]: 2500 },
      } as StoreItem,
    ],
  };
  patch(data);
  return data;
}
const stripeOk = (country = "CA") =>
  vi.mocked(readStoreStripeAccount).mockResolvedValue({
    connected: true,
    account: { country } as any,
    chargesEnabled: true,
    payoutsEnabled: true,
    detailsSubmitted: true,
  });
const asRole = (role: "ADMIN" | "MERCHANT" | null) => {
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "c1", "cognito:groups": [] });
  vi.mocked(getMembership).mockResolvedValue(role ? { storeId: STORE, userId: "USER1", role, createdAt: 1 } : null);
};
const asPlatformAdmin = () =>
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "a1", "cognito:groups": ["Admins"] });
const goLive = (body: object) =>
  request(app).post("/api/v1/store/go-live").set("Host", "localhost").set("Authorization", "Bearer t").send(body);
const checklist = () =>
  request(app).get(`/api/v1/store/go-live/checklist/${STORE}`).set("Host", "localhost").set("Authorization", "Bearer t");
const written = () => ddb.commandCalls(UpdateCommand)[0]?.args[0].input;
/** A draft with a plan an admin gave (P.8): goes LIVE without a checkout. */
const gifted = (d: StoreInventoryData) =>
  (d.settings.lifecycle = { status: "DRAFT", plan: "NOVA", planSetByAdmin: true });
/** IN_REVIEW is a transaction (P.8): the SETTINGS update, then the review queue row. */
const reviewTx = () => ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems ?? [];

beforeEach(() => {
  ddb.reset();
  setPaidPlansEnabledForTests(true);
  vi.mocked(getStoreInventoryData).mockReset().mockResolvedValue(readyStore());
  // The billing read (no subscription yet) that Go Live does before a checkout.
  ddb
    .on(GetCommand)
    .resolves({
      Item: { pk: `STORE#${STORE}`, sk: "SETTINGS", lifecycle: { status: "DRAFT", plan: "NONE" } },
    });
  vi.mocked(runSmartStoreValidation).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(notifyStoreFlagged).mockClear();
  goLiveCheckLimiter.reset();
  stripeOk();
  asRole("ADMIN");
  ddb.on(UpdateCommand).resolves({});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("goLiveChecklist (P.4a)", () => {
  const ids = (d: StoreInventoryData, chargesEnabled = true) =>
    goLiveChecklist(d, { chargesEnabled }).filter((s) => !s.ok).map((s) => s.id);

  it("a ready store passes every step", () => {
    expect(goLiveChecklist(readyStore(), { chargesEnabled: true }).every((s) => s.ok && s.message === "")).toBe(true);
  });

  it("needs a name, a buyable item, a way to get orders and payments", () => {
    expect(ids(readyStore((d) => (d.settings.storeInfo.storeName = "  ")))).toEqual(["STORE_NAME"]);
    expect(ids(readyStore((d) => (d.items[0].storeItemIsActive = false)))).toEqual(["ITEMS"]);
    expect(ids(readyStore((d) => (d.categories[0].storeCategoryIsActive = false)))).toEqual(["ITEMS"]);
    expect(ids(readyStore((d) => (d.items[0].storeItemPrices = { EUR: 100 } as any)))).toEqual(["ITEMS"]);
    expect(ids(readyStore(), false)).toEqual(["PAYMENTS"]);
  });

  it("pickup needs an address; delivery alone is fine", () => {
    const noAddress = readyStore((d) => (d.settings.general.pickupAddress = ""));
    expect(ids(noAddress)).toEqual(["FULFILMENT"]);
    expect(goLiveChecklist(noAddress, { chargesEnabled: true }).find((s) => s.id === "FULFILMENT")!.message).toContain(
      "pickup address"
    );
    const deliveryOnly = readyStore((d) => {
      d.settings.general = { ...d.settings.general, pickupEnabled: false, pickupAddress: "", deliveryEnabled: true };
    });
    expect(ids(deliveryOnly)).toEqual([]);
  });

  it("Tax and delivery (T.2): the tax card must have been saved once; the hint says what's missing", () => {
    const msg = (d: StoreInventoryData) => goLiveChecklist(d, { chargesEnabled: true }).find((s) => s.id === "FULFILMENT")!;
    const unreviewed = readyStore((d) => (d.settings.general.taxReviewed = undefined));
    expect(ids(unreviewed)).toEqual(["FULFILMENT"]);
    expect(msg(unreviewed).message).toBe("Answer the tax question in Delivery and tax, and save.");
    const neither = readyStore((d) => {
      d.settings.general.taxReviewed = false;
      d.settings.general.pickupAddress = "";
    });
    expect(msg(neither).message).toBe("Answer the tax question, and add your pickup address or turn on delivery.");
    const noWay = readyStore((d) => {
      d.settings.general = { ...d.settings.general, pickupEnabled: false, deliveryEnabled: false };
    });
    expect(msg(noWay).message).toBe("Turn on pickup or delivery.");
    expect(msg(readyStore((d) => (d.settings.general.pickupAddress = ""))).message).toBe(
      "Add your pickup address or turn on delivery."
    );
  });

  it("bills in the Stripe country's currency (A1)", () => {
    expect(billingCurrencyFor("CA")).toBe("CAD");
    expect(billingCurrencyFor("us")).toBe("USD");
    expect(billingCurrencyFor("AU")).toBe("AUD");
    expect(billingCurrencyFor("GB")).toBeNull();
    expect(billingCurrencyFor(null)).toBeNull();
  });

  it("plan options: only when switched on (or gifted), prices in the billing currency", () => {
    setPaidPlansEnabledForTests(false);
    const opts = planOptions("USD");
    expect(opts.map((o) => [o.id, o.available, o.unavailableReason])).toEqual([
      ["SPARK", false, "PLAN_NOT_AVAILABLE"],
      ["NOVA", false, "PLAN_NOT_AVAILABLE"],
      ["LUMINA", false, "PLAN_NOT_AVAILABLE"],
    ]);
    expect(opts[0]).toMatchObject({ monthlyPriceMinor: 1900, commissionMinor: 145 });
    expect(planOptions(null)[0]).toMatchObject({ monthlyPriceMinor: null, commissionMinor: null });
    expect(opts.map((o) => o.commissionMinor)).toEqual([145, 75, 0]);
    expect(opts.map((o) => o.monthlyPriceMinor)).toEqual([1900, 3900, 6500]);
    // Stage U: billed yearly; the monthly figure stays for display.
    expect(opts.map((o) => o.yearlyPriceMinor)).toEqual([22800, 46800, 78000]);
    expect(opts.every((o) => o.billingInterval === "year")).toBe(true);
    expect(planOptions(null)[0]).toMatchObject({ yearlyPriceMinor: null, billingInterval: "year" });
    expect(planOptions("CAD", "NOVA").map((o) => o.available)).toEqual([false, true, false]);
    expect(planOptions("CAD", "LUMINA").map((o) => o.available)).toEqual([false, false, true]);
    setPaidPlansEnabledForTests(true);
    expect(planOptions("CAD").map((o) => o.available)).toEqual([true, true, true]);
  });
});

describe("POST /store/go-live (P.4b)", () => {
  it("a ready draft on a plan an admin gave goes LIVE, only if it's still a draft", async () => {
    vi.mocked(getStoreInventoryData).mockResolvedValue(readyStore(gifted));
    const res = await goLive({ storeId: STORE, plan: "NOVA" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "LIVE", plan: "NOVA" });
    expect(runSmartStoreValidation).toHaveBeenCalledWith({
      storeId: STORE,
      data: expect.any(Object),
    });
    const input = written();
    expect(input.Key).toEqual({ pk: `STORE#${STORE}`, sk: "SETTINGS" });
    expect(input.ConditionExpression).toBe("#lc.#st = :draft");
    expect(input.UpdateExpression).toBe("SET #lc = :lc REMOVE #review");
    expect(input.ExpressionAttributeValues![":lc"]).toMatchObject({ status: "LIVE", plan: "NOVA" });
    expect(input.ExpressionAttributeValues![":lc"].firstLiveAt).toBeGreaterThan(0);
  });

  it("store MERCHANTs and non-members can't; a platform admin can", async () => {
    asRole("MERCHANT");
    expect((await goLive({ storeId: STORE, plan: "SPARK" })).status).toBe(403);
    asRole(null);
    expect((await goLive({ storeId: STORE, plan: "SPARK" })).status).toBe(403);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);

    asPlatformAdmin();
    vi.mocked(getStoreInventoryData).mockResolvedValue(readyStore(gifted));
    expect((await goLive({ storeId: STORE, plan: "NOVA" })).body.status).toBe("LIVE");
  });

  it.each([
    [{ storeId: STORE }],
    [{ storeId: STORE, plan: "GOLD" }],
    [{ storeId: STORE, plan: "FREE" }], // no Free plan (2026-11-13)
    [{ storeId: STORE, plan: "NONE" }],
    [{ storeId: STORE, plan: 1 }],
    [{ storeId: "x", plan: "SPARK" }],
  ])("400 for %j", async (body) => {
    expect((await goLive(body)).status).toBe(400);
  });

  it.each([
    [
      "STORE_SUSPENDED",
      (d: StoreInventoryData) => (d.settings.admin = { ...d.settings.admin, suspended: true }),
    ],
    [
      "ALREADY_LIVE",
      (d: StoreInventoryData) => (d.settings.lifecycle = { status: "LIVE", plan: "SPARK" }),
    ],
    [
      "IN_REVIEW",
      (d: StoreInventoryData) => (d.settings.lifecycle = { status: "IN_REVIEW", plan: "NONE" }),
    ],
  ])("409 %s", async (code, patch) => {
    vi.mocked(getStoreInventoryData).mockResolvedValue(readyStore(patch));
    const res = await goLive({ storeId: STORE, plan: "SPARK" });
    expect([res.status, res.body.code]).toEqual([409, code]);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("409 PLAN_NOT_AVAILABLE while plans are switched off", async () => {
    setPaidPlansEnabledForTests(false);
    for (const plan of ["SPARK", "NOVA", "LUMINA"]) {
      const res = await goLive({ storeId: STORE, plan });
      expect([res.status, res.body.code]).toEqual([409, "PLAN_NOT_AVAILABLE"]);
    }
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("409 CHECKLIST_INCOMPLETE re-checked on the server, Stripe included", async () => {
    vi.mocked(readStoreStripeAccount).mockResolvedValue({ connected: false, disconnected: false });
    const res = await goLive({ storeId: STORE, plan: "SPARK" });
    expect([res.status, res.body.code]).toEqual([409, "CHECKLIST_INCOMPLETE"]);
    expect(res.body.steps.find((s: { id: string }) => s.id === "PAYMENTS").ok).toBe(false);
    expect(runSmartStoreValidation).not.toHaveBeenCalled();
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("flagged by validation → IN_REVIEW (no plan until it pays), with the reasons kept for admins", async () => {
    vi.mocked(runSmartStoreValidation).mockResolvedValue({
      ok: false,
      reasons: ["Counterfeit brand names"],
    });
    const res = await goLive({ storeId: STORE, plan: "SPARK" });
    expect(res.body).toEqual({ status: "IN_REVIEW", plan: "SPARK" });
    expect(res.body).not.toHaveProperty("reasons");
    const [update, queue] = reviewTx();
    const input = update.Update!;
    expect(input.UpdateExpression).toBe("SET #lc = :lc, #review = :review");
    expect(input.ConditionExpression).toBe("#lc.#st = :draft");
    expect(queue.Put!.Item).toMatchObject({
      pk: "APP_REVIEW",
      sk: `STORE#${STORE}`,
      storeId: STORE,
      requestedPlan: "SPARK",
    });
    expect(input.ExpressionAttributeValues![":review"]).toMatchObject({
      reasons: ["Counterfeit brand names"],
      requestedPlan: "SPARK",
      requestedByUserId: "USER1",
    });
    expect(input.ExpressionAttributeValues![":lc"]).toMatchObject({
      status: "IN_REVIEW",
      plan: "NONE",
    });
    expect(input.ExpressionAttributeValues![":lc"]).not.toHaveProperty("firstLiveAt");
  });

  it("a validation that throws fails closed: IN_REVIEW, never LIVE", async () => {
    vi.mocked(runSmartStoreValidation).mockRejectedValue(new Error("AI down"));
    const res = await goLive({ storeId: STORE, plan: "SPARK" });
    expect(res.body.status).toBe("IN_REVIEW");
    expect(reviewTx()[0].Update!.ExpressionAttributeValues![":review"].reasons).toEqual([
      "VALIDATION_UNAVAILABLE: the store check couldn't run",
    ]);
  });

  it("L.2: a timeout or a missing key also goes to review, named for the admin; the team is emailed", async () => {
    vi.mocked(runSmartStoreValidation).mockRejectedValue(new StoreCheckTimeoutError());
    expect((await goLive({ storeId: STORE, plan: "SPARK" })).body.status).toBe("IN_REVIEW");
    expect(reviewTx()[0].Update!.ExpressionAttributeValues![":review"].reasons[0]).toMatch(/^VALIDATION_TIMEOUT/);
    expect(notifyStoreFlagged).toHaveBeenCalledWith(STORE, expect.any(String), [expect.stringMatching(/^VALIDATION_TIMEOUT/)]);

    ddb.resetHistory();
    vi.mocked(runSmartStoreValidation).mockRejectedValue(new AiCheckNotConfiguredError());
    await goLive({ storeId: STORE, plan: "SPARK" });
    expect(reviewTx()[0].Update!.ExpressionAttributeValues![":review"].reasons[0]).toMatch(/^VALIDATION_NOT_CONFIGURED/);
  });

  it("L.2: at most 5 AI checks per store a day, then 429 RATE_LIMITED", async () => {
    for (let k = 0; k < 5; k++) await goLive({ storeId: STORE, plan: "SPARK" });
    const res = await goLive({ storeId: STORE, plan: "SPARK" });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("RATE_LIMITED");
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(runSmartStoreValidation).toHaveBeenCalledTimes(5);
  });

  it("409 STATUS_CHANGED when the store left DRAFT meanwhile", async () => {
    vi.mocked(getStoreInventoryData).mockResolvedValue(readyStore(gifted));
    ddb
      .on(UpdateCommand)
      .rejects(new ConditionalCheckFailedException({ message: "no", $metadata: {} }));
    const res = await goLive({ storeId: STORE, plan: "NOVA" });
    expect([res.status, res.body.code]).toEqual([409, "STATUS_CHANGED"]);
  });
});

describe("GET /store/go-live/checklist/:storeId (P.4a)", () => {
  it("members see the steps, plans in the billing currency and whether they can go live", async () => {
    setPaidPlansEnabledForTests(false);
    asRole("MERCHANT");
    vi.mocked(getStoreInventoryData).mockResolvedValue(readyStore((d) => (d.items = [])));
    const res = await checklist();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "DRAFT",
      plan: "NONE",
      giftedPlan: null,
      suspended: false,
      canGoLive: false,
      ready: false,
    });
    expect(
      res.body.steps.filter((s: { ok: boolean }) => !s.ok).map((s: { id: string }) => s.id)
    ).toEqual(["ITEMS"]);
    expect(res.body.billingCurrency).toBe("CAD");
    expect(res.body.plans.map((p: { id: string }) => p.id)).toEqual(["SPARK", "NOVA", "LUMINA"]);
    expect(res.body.plans[0]).toMatchObject({
      id: "SPARK",
      monthlyPriceMinor: 2500,
      commissionMinor: 195,
      available: false,
    });
  });

  it("store ADMINs can go live", async () => {
    const res = await checklist();
    expect(res.body).toMatchObject({ canGoLive: true, ready: true });
    expect(res.body.plans.map((p: { available: boolean }) => p.available)).toEqual([true, true, true]);
  });

  it("gives the store's own domain only while it's live (the Live button points there)", async () => {
    vi.mocked(getStoreDomain).mockResolvedValueOnce({ host: "shop.brand.com", status: "ACTIVE" } as never);
    expect((await checklist()).body.ownDomain).toBe("shop.brand.com");
    vi.mocked(getStoreDomain).mockResolvedValueOnce({ host: "shop.brand.com", status: "PENDING_DNS" } as never);
    expect((await checklist()).body.ownDomain).toBeNull();
    expect((await checklist()).body.ownDomain).toBeNull(); // none, or removed
  });

  it("non-members can't see it", async () => {
    asRole(null);
    expect((await checklist()).status).toBe(403);
  });
});

describe("P.4 data rules", () => {
  it("members' data never includes the admin-only review", () => {
    const d = readyStore();
    d.settings.review = {
      reasons: ["x"],
      requestedPlan: "SPARK",
      requestedAt: 1,
      requestedByUserId: "U",
    };
    expect(withoutAdminSettings(d).settings).not.toHaveProperty("review");
  });

  it("a new store starts with its name in Store info, so the checklist's first step is done", async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await createStore("Northern Hoop", "northern-hoop");
    const settings = ddb
      .commandCalls(TransactWriteCommand)[0]
      .args[0].input.TransactItems!.map((t) => t.Put?.Item)
      .find((i) => i?.sk === "SETTINGS");
    expect(settings?.storeInfo.storeName).toBe("Northern Hoop");
  });

  it("GET /store/public/plans lists the catalogue with availability, no sign-in", async () => {
    setPaidPlansEnabledForTests(false);
    const res = await request(app).get("/api/v1/store/public/plans").set("Host", "localhost");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(
      res.body.plans.map((p: { id: string; available: boolean }) => [p.id, p.available])
    ).toEqual([
      ["SPARK", false],
      ["NOVA", false],
      ["LUMINA", false],
    ]);
    expect(res.body.plans[2].monthlyPriceMinor).toEqual({ CAD: 7900, AUD: 7900, USD: 6500 });
    expect(res.body.plans[1].monthlyPriceMinor).toEqual({ CAD: 4900, AUD: 4900, USD: 3900 });
    expect(res.body.plans[1].yearlyPriceMinor).toEqual({ CAD: 58800, AUD: 58800, USD: 46800 });
    expect(res.body.plans.map((p: { billingInterval: string }) => p.billingInterval)).toEqual(["year", "year", "year"]);
  });
});

describe("Go Live after an admin's review or plan (P.8)", () => {
  it("a store an admin approved skips the check", async () => {
    vi.mocked(getStoreInventoryData).mockResolvedValue(
      readyStore(
        (d) =>
          (d.settings.lifecycle = {
            status: "DRAFT",
            plan: "NOVA",
            planSetByAdmin: true,
            reviewApprovedAt: 1,
            reviewRejection: { message: "m", at: 0 },
          })
      )
    );
    const res = await goLive({ storeId: STORE, plan: "NOVA" });
    expect(res.body).toEqual({ status: "LIVE", plan: "NOVA" });
    expect(runSmartStoreValidation).not.toHaveBeenCalled();
    const lc = written().ExpressionAttributeValues![":lc"];
    expect(lc).not.toHaveProperty("reviewApprovedAt");
    expect(lc).not.toHaveProperty("reviewRejection");
  });

  it("a plan an admin gave goes live without a checkout, even with paid plans off", async () => {
    setPaidPlansEnabledForTests(false);
    vi.mocked(getStoreInventoryData).mockResolvedValue(
      readyStore((d) => (d.settings.lifecycle = { status: "DRAFT", plan: "NOVA", planSetByAdmin: true }))
    );
    const res = await goLive({ storeId: STORE, plan: "NOVA" });
    expect(res.body).toEqual({ status: "LIVE", plan: "NOVA" });
    expect(written().ExpressionAttributeValues![":lc"]).toMatchObject({ plan: "NOVA", planSetByAdmin: true });
    // Any other paid plan is still refused while they're off.
    vi.mocked(getStoreInventoryData).mockResolvedValue(
      readyStore((d) => (d.settings.lifecycle = { status: "DRAFT", plan: "NOVA", planSetByAdmin: true }))
    );
    expect((await goLive({ storeId: STORE, plan: "SPARK" })).body.code).toBe("PLAN_NOT_AVAILABLE");
  });

  it("the checklist tells the merchant about a rejection, an approval and a gifted plan", async () => {
    setPaidPlansEnabledForTests(false);
    vi.mocked(getStoreInventoryData).mockResolvedValue(
      readyStore(
        (d) =>
          (d.settings.lifecycle = { status: "DRAFT", plan: "SPARK", planSetByAdmin: true, reviewRejection: { message: "Fix X", at: 2 } })
      )
    );
    const res = await checklist();
    expect(res.body).toMatchObject({ reviewRejection: { message: "Fix X", at: 2 }, reviewApproved: false, giftedPlan: "SPARK" });
    expect(res.body.plans.find((p: { id: string }) => p.id === "SPARK")).toMatchObject({ available: true, unavailableReason: null });
    expect(res.body.plans.find((p: { id: string }) => p.id === "NOVA").available).toBe(false);
  });
});
