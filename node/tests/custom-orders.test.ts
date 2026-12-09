import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { ulid } from "ulid";
import { liveStoreSettings } from "./fixtures";
import { fakeTable } from "./fake-table";

const stripe = {
  checkout: { sessions: { create: vi.fn(), expire: vi.fn(), retrieve: vi.fn() } },
  paymentIntents: { retrieve: vi.fn() },
  refunds: { create: vi.fn(), list: vi.fn() },
};
vi.mock("../layers/payments/stripe", async (orig) => ({ ...(await orig<typeof import("../layers/payments/stripe")>()), getStripe: vi.fn(async () => stripe) }));
vi.mock("../layers/aws/ses", async (orig) => ({ ...(await orig<typeof import("../layers/aws/ses")>()), sendEmail: vi.fn(), sendEmailWithAttachments: vi.fn(async () => ({})) }));
vi.mock("../layers/notifications/order-alerts", () => ({ alertNewOrder: vi.fn(async () => {}) }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/order-code", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/order-code")>()),
  nextOrderCode: vi.fn(async () => "TS-1001"),
}));
vi.mock("../layers/aws/cognito", async (orig) => ({ ...(await orig<object>()), verifyCognitoAccessToken: vi.fn() }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({ ...(await orig<object>()), findUserIdByCognitoId: vi.fn() }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/membership", async (orig) => ({
  ...(await orig<object>()),
  getMembership: vi.fn(),
  listStoreMembers: vi.fn(async () => []),
  getStoreOverviewRow: vi.fn(async () => ({ storeSlug: "northern-hoop", storeName: "Northern Hoop" })),
}));

vi.mock("../layers/aws/s3/image-upload", async (orig) => ({ ...(await orig<object>()), markImagesKept: vi.fn(async () => {}) }));

import { createApp } from "../app";
import { createOrderLimit } from "../api/v1/customer/create-order";
import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { findUserIdByCognitoId } from "../layers/aws/dynamodb/dynamo-entities/user";
import { getMembership, listStoreMembers } from "../layers/aws/dynamodb/dynamo-entities/membership";
import { sendEmail } from "../layers/aws/ses";
import { messageLimits } from "../layers/core/messages";
import { isCustomOrderSettings } from "../layers/core/offers";
import { goLiveChecklist } from "../layers/core/go-live";
import { getConversation } from "../layers/aws/dynamodb/dynamo-entities/conversation";
import { getOrderById } from "../layers/aws/dynamodb/dynamo-entities/order";
import { handleConnectEvent } from "../layers/payments/order-webhook";

const ddb = mockClient(DynamoDBDocumentClient);
const table = fakeTable(ddb);
const app = createApp();
const STORE = ulid();
const settingsKey = `STORE#${STORE}`;

const setGeneral = (patch: object) => {
  const row = [...table.rows.values()].find((r: any) => r.pk === settingsKey && r.sk === "SETTINGS") as any;
  table.put({ ...row, general: { ...row.general, ...patch } });
};
beforeEach(() => {
  table.start();
  [createOrderLimit, ...Object.values(messageLimits)].forEach((l: any) => l.reset());
  const s = liveStoreSettings();
  table.put({
    pk: settingsKey, sk: "SETTINGS", ...s,
    currencies: [{ currencyCode: "USD", currencySign: "$", currencyIsDefault: true }],
    general: { ...s.general, taxPercent: 10, pricesIncludeTax: false, pickupEnabled: true, discountPercent: 50, customOrders: { enabled: true, intro: "Tell me the date" } },
    payments: { stripeAccountId: "acct_store", chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true },
  });
  table.put({ pk: "APP_STORE", sk: `STORE#${STORE}#OVERVIEW`, storeOrderCount: 0 });
  vi.mocked(sendEmail).mockReset().mockResolvedValue({} as any);
  stripe.checkout.sessions.create.mockReset().mockImplementation(async () => ({ id: `cs_${ulid()}`, url: "https://checkout.stripe/x" }));
  stripe.checkout.sessions.expire.mockReset().mockResolvedValue({ status: "expired" });
  stripe.checkout.sessions.retrieve.mockReset();
  stripe.paymentIntents.retrieve.mockReset();
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "s", "cognito:groups": [] } as any);
  vi.mocked(findUserIdByCognitoId).mockResolvedValue("U1");
  vi.mocked(getMembership).mockResolvedValue({ storeId: STORE, userId: "U1", role: "ADMIN", createdAt: 1 } as any);
});

const post = (path: string, body: object, token = "") =>
  request(app).post(`/api/v1${path}`).set("Host", "localhost").set("Authorization", "Bearer t").set("X-Conversation-Token", token).send(body);
const thread = (id: string, token: string) => request(app).get(`/api/v1/customer/messages/thread/${STORE}/${id}`).set("Host", "localhost").set("X-Conversation-Token", token);
const start = (patch: object = {}) => post("/customer/messages/start", { storeId: STORE, name: "Ana", email: "ana@example.com", body: "A cake for Mia", website: "", custom: true, ...patch });
const price = (conversationId: string, patch: object = {}) =>
  post("/store/messages/offer", { storeId: STORE, conversationId, title: "Cake for Mia", amountMinor: 8000, note: "Non-refundable", days: 7, ...patch });
async function priced(patch: object = {}) {
  const { conversationId, token } = (await start()).body;
  const res = await price(conversationId, patch);
  expect(res.status).toBe(201);
  return { conversationId, token, offerId: res.body.offers[0].offerId as string };
}
type Priced = Awaited<ReturnType<typeof priced>>;
const bodyOf = (p: Priced, patch: object = {}) => ({
  storeId: STORE, currency: "USD", fulfilment: "PICKUP", lines: [{ itemId: p.offerId, quantity: 1 }], offer: { conversationId: p.conversationId, offerId: p.offerId },
  expectedTotalMinor: 8800, customer: { name: "Ana", email: "ana@example.com" }, ...patch,
});
const pay = (p: Priced, patch: object = {}, token = p.token) => post("/customer/create-order", bodyOf(p, patch), token);
async function paid(orderId: string) {
  const order = (await getOrderById(orderId))!;
  const metadata = { orderId, storeId: STORE };
  stripe.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", metadata });
  await handleConnectEvent({ id: `evt_${ulid()}`, type: "checkout.session.completed", account: "acct_store", data: { object: { id: order.storeOrderStripe.checkoutSessionId, mode: "payment", payment_status: "paid", payment_intent: "pi_1", metadata } } } as any);
  return (await getOrderById(orderId))!;
}
const state = async (p: Priced) => (await thread(p.conversationId, p.token)).body.offers[0].state;

describe("custom order requests (Stage Y)", () => {
  it("needs the setting on; Contact us doesn't", async () => {
    const r = await start();
    expect([r.status, r.body.conversation.custom]).toEqual([201, true]);
    setGeneral({ customOrders: { enabled: false, intro: "" } });
    expect((await start()).body.code).toBe("CUSTOM_ORDERS_OFF");
    const contact = await start({ custom: undefined });
    expect([contact.status, contact.body.conversation.custom]).toEqual([201, false]);
  });

  it("emails the store at once instead of after 30 minutes; Contact us still waits; a failed email stays queued", async () => {
    vi.mocked(listStoreMembers).mockResolvedValue([{ email: "owner@example.com" }] as any);
    const queued = () => [...table.rows.values()].filter((r: any) => r.pk === "APP_CONVO_NOTIFY").length;
    const toOwner = () => vi.mocked(sendEmail).mock.calls.filter((c) => c[2] === "owner@example.com").map((c) => c[0]);
    await start();
    await vi.waitFor(() => expect(queued()).toBe(0));
    expect(toOwner()).toEqual(["New custom order request from Ana"]);
    await start({ custom: undefined });
    expect([queued(), toOwner().length]).toEqual([1, 1]);
    vi.mocked(sendEmail).mockResolvedValue(undefined as any);
    await start();
    await vi.waitFor(() => expect(toOwner()).toHaveLength(2));
    expect(queued()).toBe(2);
    vi.mocked(listStoreMembers).mockResolvedValue([]);
  });

  it("photos sent right after the request keep its text in the inbox", async () => {
    const { conversationId, token } = (await start()).body;
    const image = `store/${STORE}/messages/${conversationId}/${ulid()}.jpg`;
    expect((await post("/customer/messages/send", { storeId: STORE, conversationId, images: [image] }, token)).status).toBe(201);
    expect((await getConversation(STORE, conversationId))!.preview).toBe("📷 A cake for Mia");
  });

  it("settings are checked, and a store with only custom orders can go live", () => {
    expect(isCustomOrderSettings({ enabled: true, intro: "x".repeat(300) })).toBe(true);
    expect(isCustomOrderSettings({ enabled: true, intro: "x".repeat(301) })).toBe(false);
    expect(isCustomOrderSettings({ enabled: "yes", intro: "" })).toBe(false);
    const items = (enabled: boolean) => {
      const s = liveStoreSettings();
      s.general.customOrders = { enabled, intro: "" };
      return goLiveChecklist({ settings: s, categories: [], items: [] } as any, { chargesEnabled: true }).find((x) => x.id === "ITEMS")!.ok;
    };
    expect([items(true), items(false)]).toEqual([true, false]);
  });
});

describe("sending a price (Stage Y)", () => {
  it("shows in the chat on both sides and is emailed with the amount", async () => {
    const p = await priced();
    const t = (await thread(p.conversationId, p.token)).body;
    expect(t.messages).toContainEqual(expect.objectContaining({ from: "STORE", offerId: p.offerId, body: expect.stringContaining("Cake for Mia") }));
    const mine = await request(app).get(`/api/v1/store/messages/thread/${STORE}/${p.conversationId}`).set("Host", "localhost").set("Authorization", "Bearer t");
    expect([mine.body.currency, mine.body.offers.length]).toEqual(["USD", 1]);
    expect(t.offers).toEqual([expect.objectContaining({ title: "Cake for Mia", amountMinor: 8000, currency: "USD", state: "OPEN", note: "Non-refundable" })]);
    expect(JSON.stringify(t)).not.toContain("U1");
    await vi.waitFor(() => expect(vi.mocked(sendEmail).mock.calls.some((c) => /sent you a price/.test(JSON.stringify(c)))).toBe(true));
  });

  it("checks its fields, the conversation and that the store can be paid", async () => {
    const { conversationId } = (await start()).body;
    for (const bad of [{ title: "  " }, { title: "x".repeat(101) }, { amountMinor: 99 }, { amountMinor: 10_000_01 }, { amountMinor: 1.5 }, { days: 5 }, { note: "x".repeat(501) }, { images: ["other/key.jpg"] }]) {
      expect((await price(conversationId, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await price(ulid())).status).toBe(404);
    const row = [...table.rows.values()].find((r: any) => r.sk === "SETTINGS") as any;
    table.put({ ...row, payments: { ...row.payments, chargesEnabled: false } });
    expect((await price(conversationId)).body.code).toBe("PAYMENTS_UNAVAILABLE");
    vi.mocked(getMembership).mockResolvedValue(null as any);
    expect((await price(conversationId)).status).toBe(403);
  });
});

describe("paying a price (Stage Y)", () => {
  it("is priced like an order: its own price without store discounts, plus tax; sent lines are ignored", async () => {
    const p = await priced();
    const q = await post("/customer/quote", { ...bodyOf(p), lines: [{ itemId: ulid(), quantity: 9 }] }, p.token);
    expect(q.body).toMatchObject({ ok: true, subtotalMinor: 8000, taxMinor: 800, totalMinor: 8800, offer: { offerId: p.offerId, state: "OPEN", customer: { name: "Ana", email: "ana@example.com" } } });
    expect((await post("/customer/quote", bodyOf(p), "wrong")).status).toBe(404);
    expect((await pay(p, {}, "wrong")).status).toBe(404);
    expect((await pay(p, { expectedTotalMinor: 100 })).body.code).toBe("PRICE_CHANGED");
  });

  it("becomes a normal paid order, once, with no stock warning", async () => {
    const p = await priced();
    const res = await pay(p);
    expect(res.status).toBe(200);
    const params = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.payment_intent_data.application_fee_amount).toBe(145);
    expect(params.cancel_url).toContain(`&offer=${p.offerId}&c=${p.conversationId}`);
    expect(await state(p)).toBe("OPEN");
    const order = await paid(res.body.orderId);
    expect(order).toMatchObject({ storeOrderTotalMinor: 8800, storeOrderOffer: { offerId: p.offerId, note: "Non-refundable" } });
    expect(order.storeOrderPaidAt).toBeTypeOf("number");
    expect(JSON.stringify(order)).not.toMatch(/hortfall":(true|\[\{)/);
    expect(await state(p)).toBe("PAID");
    expect((await pay(p)).body).toMatchObject({ code: "OFFER_CLOSED", message: "This has already been paid." });
    // The order's own token opens the conversation, and can pay the next price in it.
    expect((await thread(p.conversationId, res.body.statusToken)).status).toBe(200);
    const next = (await price(p.conversationId, { title: "Rest" })).body.message.offerId;
    expect((await pay({ ...p, offerId: next }, {}, res.body.statusToken)).status).toBe(200);
  });

  it("a second try closes the first payment page; one that's going through is never doubled", async () => {
    const p = await priced();
    const first = (await pay(p)).body.orderId;
    const second = await pay(p);
    expect(second.status).toBe(200);
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledTimes(1);
    expect((await getOrderById(first))!.storeOrderStatus).toBe("CANCELLED");
    stripe.checkout.sessions.expire.mockRejectedValue(new Error("complete"));
    stripe.checkout.sessions.retrieve.mockResolvedValue({ status: "complete" });
    expect((await pay(p)).body.code).toBe("OFFER_PAYING");
    expect((await getOrderById(second.body.orderId))!.storeOrderStatus).toBe("PENDING_PAYMENT");
  });

  it("two checkouts at once: only one order is made", async () => {
    const p = await priced();
    // Both get as far as Stripe before either order is saved.
    let waiting = 0;
    let go = () => {};
    const bothHere = new Promise<void>((r) => (go = r));
    stripe.checkout.sessions.create.mockImplementation(async () => {
      if (++waiting === 2) go();
      await bothHere;
      return { id: `cs_${ulid()}`, url: "https://checkout.stripe/x" };
    });
    const both = await Promise.all([pay(p), pay(p)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([...table.rows.values()].filter((r: any) => r.pk === settingsKey && r.sk.startsWith("ORDER#"))).toHaveLength(1);
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledTimes(1); // the loser's page
  });

  it("an expired price can't be paid", async () => {
    const p = await priced();
    const row = [...table.rows.values()].find((r: any) => r.sk.startsWith("CONVO_OFFER#")) as any;
    table.put({ ...row, expiresAt: Date.now() - 1 });
    expect(await state(p)).toBe("EXPIRED");
    expect((await pay(p)).body.offer.state).toBe("EXPIRED");
  });
});

describe("withdrawing a price (Stage Y)", () => {
  const withdraw = (p: Priced) => post("/store/messages/offer/withdraw", { storeId: STORE, conversationId: p.conversationId, offerId: p.offerId });

  it("closes an open payment page, then can't be paid", async () => {
    const p = await priced();
    const { orderId } = (await pay(p)).body;
    expect((await withdraw(p)).body.offers[0].state).toBe("WITHDRAWN");
    expect((await getOrderById(orderId))!.storeOrderStatus).toBe("CANCELLED");
    expect((await pay(p)).body.offer.state).toBe("WITHDRAWN");
    expect((await withdraw(p)).status).toBe(200);
  });

  it("not once it's paid", async () => {
    const p = await priced();
    await paid((await pay(p)).body.orderId);
    const res = await withdraw(p);
    expect([res.body.code, res.body.offers[0].state]).toEqual(["OFFER_PAID", "PAID"]);
  });
});
