import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

vi.mock("../layers/aws/cognito", () => ({ verifyCognitoAccessToken: vi.fn(async () => ({ sub: "c1", "cognito:groups": [] })) }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/user")>()),
  findUserIdByCognitoId: vi.fn(async () => "USER1"),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/membership", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/membership")>()),
  getMembership: vi.fn(),
}));

import { createApp } from "../app";
import { renewLimit } from "../api/v1/store/preview-link";
import { createOrderLimit } from "../api/v1/customer/create-order";
import { quoteLimit } from "../api/v1/customer/quote";
import { getMembership } from "../layers/aws/dynamodb/dynamo-entities/membership";
import { openPreviewLink, PREVIEW_LINK_MS, previewTokenExpiry } from "../layers/aws/dynamodb/dynamo-entities/store-preview";
import { initStoreCategory, initStoreSettings } from "../layers/core/interfaces/store";
import { fakeTable } from "./fake-table";

const ddb = mockClient(DynamoDBDocumentClient);
const table = fakeTable(ddb);
const app = createApp();
const STORE = "01JBZ0000000000000000000AA";
const CAT = "01JBZ0000000000000000000CC";
const TEA = "01JBZ0000000000000000000DD";
const HIDDEN = "01JBZ0000000000000000000EE";
const LINK = `STORE#${STORE}|PREVIEW_LINK`;

function seed(patch: Record<string, unknown> = {}) {
  table.start();
  const s = initStoreSettings();
  table.put({
    pk: `STORE#${STORE}`,
    sk: "SETTINGS",
    ...s,
    storeInfo: { ...s.storeInfo, storeName: "Hoop" },
    currencies: [{ currencyCode: "USD", currencySign: "$", currencyFloat: "LEFT", currencyIsDefault: true }],
    general: { ...s.general, pickupEnabled: true, pickupAddress: "1 Main St" },
    lifecycle: { status: "DRAFT", plan: "NONE" },
    // Stripe is ready: only the store not being live stops an order.
    payments: { stripeAccountId: "acct_1", chargesEnabled: true },
    ...patch,
  });
  table.put({ pk: "SLUG#hoop", sk: "STORE", storeId: STORE });
  table.put({ pk: "APP_STORE", sk: `STORE#${STORE}#OVERVIEW`, storeId: STORE, storeName: "Hoop", storeSlug: "hoop" });
  table.put({ pk: `STORE#${STORE}`, sk: `CATEGORY#${CAT}`, ...initStoreCategory(CAT, "Drinks"), storeCategoriyId: CAT, storeCategoryIsActive: true });
  for (const [id, active] of [[TEA, true], [HIDDEN, false]] as const)
    table.put({
      pk: `STORE#${STORE}`, sk: `ITEM#${id}`, storeItemId: id, storeItemCategoryId: CAT, storeItemName: id === TEA ? "Tea" : "Hidden", storeItemImageUris: [],
      storeItemDescription: "", storeItemHashtagIds: [], storeItemIsActive: active, storeItemStock: 5, storeItemPrices: { USD: 1000 }, storeItemDiscountPercent: 0, storeItemCustomParams: [],
    });
}
const host = (r: request.Test, token?: string) => (token ? r.set("Host", "localhost").set("X-Store-Preview", token) : r.set("Host", "localhost"));
const storefront = (token?: string) => host(request(app).get("/api/v1/store/public/storefront/hoop"), token);
const post = (path: string, body: object, token?: string) => host(request(app).post(`/api/v1${path}`), token).send(body);
const makeLink = (body: object = {}) => post("/store/preview-link", { storeId: STORE, ...body }).set("Authorization", "Bearer t");
const tokenOf = (url: string) => url.split("#preview=")[1];
const cart = { storeId: STORE, currency: "USD", lines: [{ itemId: TEA, quantity: 2, params: [] }] };
const order = { ...cart, fulfilment: "PICKUP", expectedTotalMinor: 2000, customer: { name: "A", email: "a@b.co" } };

beforeEach(() => {
  seed();
  [renewLimit, createOrderLimit, quoteLimit].forEach((l) => l.reset());
  vi.mocked(getMembership).mockResolvedValue({ storeId: STORE, userId: "USER1", role: "MERCHANT", createdAt: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /store/preview-link (AD)", () => {
  it("a member gets a link for 24 hours, the same one until it ends", async () => {
    const a = await makeLink();
    expect(a.status).toBe(200);
    expect(a.body.url).toMatch(/hoop\/?#preview=[A-Za-z0-9_-]{32}$/);
    expect(a.body.expiresAt - Date.now()).toBeGreaterThan(PREVIEW_LINK_MS - 5000);
    expect(a.body.expiresAt - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    expect((await makeLink()).body).toEqual(a.body);
    expect(table.rows.get(LINK)!.ttl).toBe(Math.ceil(a.body.expiresAt / 1000));
  });

  it("a new link ends the old one", async () => {
    const old = tokenOf((await makeLink()).body.url);
    const fresh = tokenOf((await makeLink({ renew: true })).body.url);
    expect(fresh).not.toBe(old);
    expect((await storefront(old)).body.items).toEqual([]);
    expect((await storefront(fresh)).body.items).toHaveLength(1);
  });

  it("two at once share one link; a deleted store gets none", async () => {
    const now = Date.now();
    const [a, b] = await Promise.all([openPreviewLink(STORE, now), openPreviewLink(STORE, now)]);
    expect(a).toEqual(b);
    table.start();
    await expect(openPreviewLink(STORE, now)).rejects.toThrow();
    expect(table.rows.size).toBe(0);
  });

  it("only for members, and only while there's something to preview", async () => {
    expect((await post("/store/preview-link", { storeId: STORE })).status).toBe(401);
    expect((await makeLink({ renew: "yes" })).status).toBe(400);
    vi.mocked(getMembership).mockResolvedValue(null);
    expect((await makeLink()).status).toBe(403);
    vi.mocked(getMembership).mockResolvedValue({ storeId: STORE, userId: "USER1", role: "ADMIN", createdAt: 1 });
    seed({ lifecycle: { status: "LIVE", plan: "SPARK" } });
    expect((await makeLink()).body.code).toBe("ALREADY_LIVE");
    seed({ admin: { suspended: true } });
    expect((await makeLink()).body.code).toBe("STORE_SUSPENDED");
  });

  it("new links are limited", async () => {
    for (let i = 0; i < 20; i++) await makeLink({ renew: true });
    expect((await makeLink({ renew: true })).status).toBe(429);
    expect((await makeLink()).status).toBe(200);
  });
});

describe("a store opened with its preview link (AD)", () => {
  it("shows the real store, never cached, without members-only data", async () => {
    const link = (await makeLink()).body;
    const res = await storefront(tokenOf(link.url));
    expect(res.body.items.map((i: { storeItemName: string }) => i.storeItemName)).toEqual(["Tea"]);
    expect(res.body.preview).toEqual({ expiresAt: link.expiresAt });
    expect(res.body.settings.storeStatus).toBe("DRAFT");
    for (const k of ["admin", "payments", "lifecycle"]) expect(res.body.settings).not.toHaveProperty(k);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(JSON.stringify(res.body)).not.toContain(tokenOf(link.url));
  });

  it.each([undefined, "wrong", "A".repeat(32)])("anyone else (%s) still gets Coming soon", async (token) => {
    await makeLink();
    const res = await storefront(token);
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body).not.toHaveProperty("preview");
    expect((await post("/customer/quote", cart, token)).body.code).toBe("STORE_NOT_LIVE");
  });

  it("ends after 24 hours", async () => {
    const now = Date.now();
    const { token } = await openPreviewLink(STORE, now);
    expect(await previewTokenExpiry(STORE, token, now + PREVIEW_LINK_MS - 1)).toBe(now + PREVIEW_LINK_MS);
    expect(await previewTokenExpiry(STORE, token, now + PREVIEW_LINK_MS)).toBeNull();
    expect((await openPreviewLink(STORE, now + PREVIEW_LINK_MS)).token).not.toBe(token);
  });

  it.each([{ status: "IN_REVIEW", plan: "NONE" }, { status: "DRAFT", plan: "NONE", pausedReason: "PLAN_ENDED" }])("works in review and after a plan ended (%o)", async (lifecycle) => {
    seed({ lifecycle });
    expect((await storefront(tokenOf((await makeLink()).body.url))).body.items).toHaveLength(1);
  });

  it("never opens a suspended store, and one that went live is just live", async () => {
    const token = tokenOf((await makeLink()).body.url);
    const row = table.rows.get(`STORE#${STORE}|SETTINGS`)!;
    table.put({ ...row, admin: { suspended: true } });
    expect((await storefront(token)).body.code).toBe("STORE_UNAVAILABLE");
    expect((await post("/customer/quote", cart, token)).body.code).toBe("STORE_UNAVAILABLE");
    table.put({ ...row, lifecycle: { status: "LIVE", plan: "SPARK" } });
    const live = await storefront(token);
    expect(live.body).not.toHaveProperty("preview");
    expect(live.body.settings.storeStatus).toBe("LIVE");
  });

  it("prices the cart", async () => {
    const res = await post("/customer/quote", cart, tokenOf((await makeLink()).body.url));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, subtotalMinor: 2000 });
  });

  it("nothing can be bought, sent or signed into, and nothing is written", async () => {
    const token = tokenOf((await makeLink()).body.url);
    const before = JSON.stringify([...table.rows]);
    const tries: [string, object][] = [
      ["/customer/create-order", order],
      ["/customer/gift-cards/buy", { storeId: STORE, amountMinor: 2500, buyer: { name: "A", email: "a@b.co" }, recipient: { name: "A", email: "a@b.co" } }],
      ["/customer/messages/start", { storeId: STORE, name: "A", email: "a@b.co", body: "hi", website: "" }],
      ["/customer/contact-store", { storeId: STORE, name: "A", email: "a@b.co", message: "hi", website: "" }],
    ];
    for (const [path, body] of tries) {
      const res = await post(path, body, token);
      expect([path, res.status, res.body.code]).toEqual([path, 404, "STORE_NOT_LIVE"]);
    }
    expect(JSON.stringify([...table.rows])).toBe(before);
  });
});
