import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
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

import { createApp } from "../app";
import { createOrderLimit } from "../api/v1/customer/create-order";
import { giftCardLimits } from "../api/v1/customer/gift-cards";
import { storeGiftCardLimits } from "../api/v1/store/gift-cards";
import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { findUserIdByCognitoId } from "../layers/aws/dynamodb/dynamo-entities/user";
import { getMembership } from "../layers/aws/dynamodb/dynamo-entities/membership";
import { sendEmail } from "../layers/aws/ses";
import { feeOnCharged, GiftCard, giftCardPays, hasLink, isGiftCardSettings, newGiftCode, normalizeGiftCode, splitRefund } from "../layers/core/gift-cards";
import { initStoreCategory } from "../layers/core/interfaces/store";
import { cancelPendingOrder, getOrderById, storeOrdersState } from "../layers/aws/dynamodb/dynamo-entities/order";
import { getGiftCard, giftCardCurrenciesInUse, giftCardFeeOrders, listGiftCardLog, listGiftCards } from "../layers/aws/dynamodb/dynamo-entities/gift-card";
import { sweepDueGiftCards } from "../layers/notifications/gift-card-emails";
import { handleConnectEvent } from "../layers/payments/order-webhook";
import { sweepPendingGiftCards } from "../layers/payments/gift-card-sale";

const ddb = mockClient(DynamoDBDocumentClient);
const table = fakeTable(ddb);
const app = createApp();
const STORE = ulid();
const CAT = ulid();
const TEA = ulid();
const DAY = 24 * 3600_000;

const send = (method: "get" | "post", path: string, body?: object) =>
  request(app)[method](`/api/v1${path}`).set("Host", "localhost").set("Authorization", "Bearer t").send(body);
const store = (path: string, body: object = {}) => send("post", `/store/gift-cards/${path}`, { storeId: STORE, ...body });
const live = (...refunds: object[]) => ({
  async *[Symbol.asyncIterator]() {
    yield* refunds;
  },
});
const event = (type: string, object: object, account = "acct_store") => ({ id: `evt_${ulid()}`, type, account, data: { object } }) as any;

beforeEach(() => {
  table.start();
  [createOrderLimit, giftCardLimits.buy, giftCardLimits.check, storeGiftCardLimits.lookup, storeGiftCardLimits.send].forEach((l) => l.reset());
  const s = liveStoreSettings();
  table.put({
    pk: `STORE#${STORE}`,
    sk: "SETTINGS",
    ...s,
    currencies: [{ currencyCode: "USD", currencySign: "$", currencyIsDefault: true }],
    general: { ...s.general, taxPercent: 10, pricesIncludeTax: false, pickupEnabled: true, giftCards: { enabled: true, amounts: [2500, 5000] } },
    payments: { stripeAccountId: "acct_store", chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true },
  });
  table.put({ pk: `STORE#${STORE}`, sk: `CATEGORY#${CAT}`, ...initStoreCategory(CAT, "Drinks"), storeCategoryIsActive: true });
  table.put({
    pk: `STORE#${STORE}`, sk: `ITEM#${TEA}`, storeItemId: TEA, storeItemCategoryId: CAT, storeItemName: "Tea", storeItemImageUris: [], storeItemDescription: "",
    storeItemHashtagIds: [], storeItemIsActive: true, storeItemStock: 100, storeItemPrices: { USD: 1000 }, storeItemDiscountPercent: 0, storeItemCustomParams: [],
  });
  table.put({ pk: "APP_STORE", sk: `STORE#${STORE}#OVERVIEW`, storeOrderCount: 0 });
  vi.mocked(sendEmail).mockReset().mockResolvedValue({} as any);
  stripe.checkout.sessions.create.mockReset().mockImplementation(async () => ({ id: `cs_${ulid()}`, url: "https://checkout.stripe/x" }));
  stripe.checkout.sessions.expire.mockReset().mockResolvedValue({ status: "expired" });
  stripe.checkout.sessions.retrieve.mockReset();
  stripe.paymentIntents.retrieve.mockReset();
  stripe.refunds.create.mockReset().mockResolvedValue({ id: "re_1", status: "succeeded" });
  stripe.refunds.list.mockReset().mockReturnValue(live());
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "s", "cognito:groups": [] } as any);
  vi.mocked(findUserIdByCognitoId).mockResolvedValue("U1");
  vi.mocked(getMembership).mockResolvedValue({ storeId: STORE, userId: "U1", role: "ADMIN", createdAt: 1 } as any);
});

/** The code in the newest card email. */
const emailedCode = () => {
  const html = vi.mocked(sendEmail).mock.calls.map((c) => String(c[3])).filter((h) => /[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/.test(h)).pop()!;
  return /[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/.exec(html)![0];
};
const buyBody = (patch: object = {}) => ({
  storeId: STORE, amountMinor: 5000, buyer: { name: "Sam", email: "sam@example.com" }, recipient: { name: "Ana", email: "ana@example.com" }, message: "Enjoy!", ...patch,
});
async function sellCard(patch: object = {}): Promise<{ card: GiftCard; code: string; session: any; pi: any }> {
  expect((await send("post", "/customer/gift-cards/buy", buyBody(patch))).status).toBe(200);
  const pending = (await listGiftCards(STORE))[0];
  const metadata = { giftCardId: pending.giftCardId, storeId: STORE };
  const session = { id: pending.stripe!.checkoutSessionId, mode: "payment", payment_status: "paid", payment_intent: "pi_card", metadata };
  const pi = { id: "pi_card", metadata };
  stripe.paymentIntents.retrieve.mockResolvedValue(pi);
  await handleConnectEvent(event("checkout.session.completed", session));
  const card = (await getGiftCard(STORE, pending.giftCardId))!;
  return { card, code: card.sentAt ? emailedCode() : "", session, pi };
}
const now = async (c: GiftCard) => (await getGiftCard(STORE, c.giftCardId))!;
const orderBody = (quantity: number, patch: object = {}) => ({
  storeId: STORE, currency: "USD", fulfilment: "PICKUP", lines: [{ itemId: TEA, quantity }], expectedTotalMinor: quantity * 1100,
  customer: { name: "Ana", email: "ana@example.com" }, ...patch,
});
const order = (quantity: number, patch: object = {}) => send("post", "/customer/create-order", orderBody(quantity, patch));

describe("gift card rules", () => {
  it("never leaves Stripe less than its minimum charge", () => {
    expect(giftCardPays(1000, 5000, 50)).toBe(1000);
    expect(giftCardPays(1000, 400, 50)).toBe(400);
    expect(giftCardPays(1000, 980, 50)).toBe(950);
    expect(giftCardPays(30, 10, 50)).toBe(0);
  });
  it("commission only on what Stripe charged; refunds go to the bank card first", () => {
    expect(feeOnCharged(145, 1000, 1000)).toBe(145);
    expect(feeOnCharged(100, 1000, 250)).toBe(25);
    expect(feeOnCharged(145, 1000, 0)).toBe(0);
    const o = { totalMinor: 1000, giftMinor: 400, refundedMinor: 500, giftRefundedMinor: 0 };
    expect(splitRefund(300, o)).toEqual({ bankMinor: 100, giftMinor: 200 });
  });
  it("reads codes as people type them", () => {
    const code = newGiftCode();
    expect(normalizeGiftCode(` ${code.toLowerCase().slice(0, 8)}-${code.slice(8)} `)).toBe(code);
    expect(normalizeGiftCode("ABCD")).toBeNull();
    expect(normalizeGiftCode("0".repeat(16))).toBeNull();
  });
  it("settings: up to six different whole amounts from 10 to 200", () => {
    expect(isGiftCardSettings({ enabled: true, amounts: [1000, 20000] })).toBe(true);
    for (const amounts of [[], [999], [20100], [1050], [1000, 1000], [1000, 2000, 3000, 4000, 5000, 6000, 7000]]) expect(isGiftCardSettings({ enabled: true, amounts })).toBe(false);
    expect(hasLink("see evil.com now")).toBe(true);
    expect(hasLink("Happy birthday! Love, Mom.")).toBe(false);
  });
});

describe("selling", () => {
  it("charges the store's account with its commission; nothing works until it's paid", async () => {
    expect((await send("post", "/customer/gift-cards/buy", buyBody())).body).toEqual({ checkoutUrl: "https://checkout.stripe/x" });
    const [params, opts] = stripe.checkout.sessions.create.mock.calls[0];
    expect(opts.stripeAccount).toBe("acct_store");
    expect(params.line_items[0].price_data.unit_amount).toBe(5000);
    expect(params.payment_intent_data.application_fee_amount).toBe(145);
    expect(params.metadata.orderId).toBeUndefined();
    expect((await listGiftCards(STORE))[0]).toMatchObject({ status: "PENDING", balanceMinor: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });
  it("paid: works once, emails the card and a receipt without the code, and keeps no code", async () => {
    const { card, code, session } = await sellCard();
    expect(card).toMatchObject({ status: "ACTIVE", balanceMinor: 5000, last4: code.slice(-4) });
    await handleConnectEvent(event("checkout.session.completed", session));
    expect(sendEmail).toHaveBeenCalledTimes(2);
    const receipt = vi.mocked(sendEmail).mock.calls.find((c) => c[2] === "sam@example.com")!;
    expect(String(receipt[3])).not.toContain(code);
    expect(JSON.stringify([...table.rows.values()])).not.toContain(code.replace(/-/g, ""));
    expect((await send("post", "/customer/gift-cards/check", { storeId: STORE, code: code.toLowerCase() })).body).toEqual({ last4: code.slice(-4), currency: "USD", balanceMinor: 5000 });
  });
  it("ignores another account's event, and drops a card never paid for", async () => {
    await send("post", "/customer/gift-cards/buy", buyBody());
    const c = (await listGiftCards(STORE))[0];
    const session = { id: c.stripe!.checkoutSessionId, payment_status: "paid", payment_intent: "pi", metadata: { giftCardId: c.giftCardId, storeId: STORE } };
    await handleConnectEvent(event("checkout.session.completed", session, "acct_other"));
    expect((await now(c)).status).toBe("PENDING");
    await handleConnectEvent(event("checkout.session.expired", session));
    expect(await listGiftCards(STORE)).toEqual([]);
  });
  it("sends on the chosen day, and tries again when the email fails", async () => {
    const at = Date.now() + 3 * DAY;
    const { card } = await sellCard({ deliverAt: at });
    expect(card.sentAt).toBeUndefined();
    expect(await sweepDueGiftCards(at - DAY)).toEqual({ sent: 0, failed: 0 });
    vi.mocked(sendEmail).mockResolvedValueOnce(null as any);
    expect((await sweepDueGiftCards(at + 1)).sent).toBe(0);
    expect((await sweepDueGiftCards(at + 1000)).sent).toBe(0); // one sender at a time
    expect((await sweepDueGiftCards(at + 6 * 60_000)).sent).toBe(1);
    expect((await sweepDueGiftCards(at + DAY)).sent).toBe(0);
  });
  it("the sweeper settles a sale whose webhook never came", async () => {
    await send("post", "/customer/gift-cards/buy", buyBody());
    const c = (await listGiftCards(STORE))[0];
    stripe.checkout.sessions.retrieve.mockResolvedValue({ id: c.stripe!.checkoutSessionId, status: "complete", payment_intent: "pi_card" });
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: "pi_card", status: "succeeded" });
    expect(await sweepPendingGiftCards(Date.now() + 3600_000)).toEqual({ paid: 1, failed: 0 });
    expect((await now(c)).status).toBe("ACTIVE");
    expect(await sweepPendingGiftCards(Date.now() + 3600_000)).toEqual({ paid: 0, failed: 0 });
  });
  it.each([
    [{ amountMinor: 3000 }, 409, "AMOUNT_UNAVAILABLE"],
    [{ message: "go to www.evil.example" }, 400, "MESSAGE_LINK"],
    [{ recipient: { name: "", email: "nope" } }, 400, undefined],
    [{ deliverAt: Date.now() + 400 * DAY }, 400, undefined],
  ])("refuses %j", async (patch, status, code) => {
    const res = await send("post", "/customer/gift-cards/buy", buyBody(patch));
    expect(res.status).toBe(status);
    if (code) expect(res.body.code).toBe(code);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe("paying an order", () => {
  it("in full: no Stripe, no commission, paid at once with stock taken", async () => {
    const { card, code } = await sellCard();
    stripe.checkout.sessions.create.mockClear();
    const res = await order(2, { giftCardCode: code, expectedGiftCardMinor: 2200 });
    expect(res.body).toMatchObject({ paid: true, totalMinor: 2200 });
    expect(res.body.checkoutUrl).toContain(`/order/${res.body.orderId}`);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    const o = (await getOrderById(res.body.orderId))!;
    expect(o).toMatchObject({ storeOrderStatus: "PAID", storeOrderPlatformFeeMinor: 0, storeOrderTotalMinor: 2200, storeOrderGiftCard: { amountMinor: 2200, refundedMinor: 0 } });
    expect(table.rows.get(`STORE#${STORE}|ITEM#${TEA}`)!.storeItemStock).toBe(98);
    expect((await now(card)).balanceMinor).toBe(2800);
  });
  it("in part: Stripe charges the rest, and the money is held until then", async () => {
    const { card, code } = await sellCard();
    stripe.checkout.sessions.create.mockClear();
    const res = await order(10, { giftCardCode: code, expectedGiftCardMinor: 5000 });
    expect(res.status).toBe(200);
    expect(res.body.paid).toBeUndefined();
    const [params] = stripe.checkout.sessions.create.mock.calls[0];
    expect(params.line_items).toHaveLength(1);
    expect(params.line_items[0].price_data.unit_amount).toBe(6000);
    expect(params.payment_intent_data.application_fee_amount).toBe(79); // 145 × 6000 / 11000
    expect((await now(card)).balanceMinor).toBe(0);
    // A second tab can't spend it too.
    expect((await order(1, { giftCardCode: code, expectedGiftCardMinor: 1100 })).body).toMatchObject({ code: "GIFT_CARD_CHANGED", balanceMinor: 0 });
    // Back from Stripe without paying.
    const back = await request(app).post("/api/v1/customer/cancel-order").set("Host", "localhost").set("X-Order-Token", res.body.statusToken).send({ orderId: res.body.orderId });
    expect(back.body).toEqual({ cancelled: true });
    expect((await now(card)).balanceMinor).toBe(5000);
    expect(await cancelPendingOrder((await getOrderById(res.body.orderId))!, "PAYMENT_EXPIRED")).toBe(false);
    expect((await now(card)).balanceMinor).toBe(5000);
  });
  it("cancel-order needs the order's token, and leaves an order Stripe won't close", async () => {
    const { card, code } = await sellCard();
    const res = await order(10, { giftCardCode: code, expectedGiftCardMinor: 5000 });
    const cancel = (token: string) => request(app).post("/api/v1/customer/cancel-order").set("Host", "localhost").set("X-Order-Token", token).send({ orderId: res.body.orderId });
    expect((await cancel("wrong")).status).toBe(404);
    stripe.checkout.sessions.expire.mockRejectedValueOnce(new Error("complete"));
    expect((await cancel(res.body.statusToken)).body).toEqual({ cancelled: false });
    expect((await now(card)).balanceMinor).toBe(0);
  });
  it("a write clash while cancelling is an error to retry, never a lost balance", async () => {
    const { card, code } = await sellCard();
    const res = await order(10, { giftCardCode: code, expectedGiftCardMinor: 5000 });
    const o = (await getOrderById(res.body.orderId))!;
    ddb.on(TransactWriteCommand).rejects(Object.assign(new Error("busy"), { name: "TransactionCanceledException", CancellationReasons: [{ Code: "None" }, { Code: "TransactionConflict" }] }));
    await expect(cancelPendingOrder(o, "PAYMENT_EXPIRED")).rejects.toThrow("busy");
    expect((await now(card)).balanceMinor).toBe(0);
  });
  it("refuses a wrong code and an amount the shopper wasn't shown", async () => {
    const { code } = await sellCard();
    expect((await order(1, { giftCardCode: newGiftCode(), expectedGiftCardMinor: 1100 })).body.code).toBe("GIFT_CARD_INVALID");
    expect((await order(1, { giftCardCode: code, expectedGiftCardMinor: 500 })).body.code).toBe("GIFT_CARD_CHANGED");
  });
});

describe("refunding an order", () => {
  const refund = (orderId: string, amountMinor: number, refundedMinor: number) => send("post", "/store/orders/refund", { storeId: STORE, orderId, amountMinor, refundedMinor });

  it("paid in full by the card: back onto it, once, with no Stripe", async () => {
    const { card, code } = await sellCard();
    const { orderId } = (await order(2, { giftCardCode: code, expectedGiftCardMinor: 2200 })).body;
    const res = await refund(orderId, 1000, 0);
    expect(res.status).toBe(200);
    expect(res.body.order).toMatchObject({ storeOrderRefundedMinor: 1000, storeOrderStatus: "PAID" });
    expect((await refund(orderId, 1000, 0)).body.code).toBe("REFUND_CHANGED");
    expect((await refund(orderId, 1200, 1000)).body.order).toMatchObject({ storeOrderRefundedMinor: 2200, storeOrderStatus: "REFUNDED" });
    expect((await now(card)).balanceMinor).toBe(5000);
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });
  it("paid with both: the bank card first, then the gift card", async () => {
    const { card, code } = await sellCard();
    const { orderId } = (await order(10, { giftCardCode: code, expectedGiftCardMinor: 5000 })).body;
    const o = (await getOrderById(orderId))!;
    await handleConnectEvent(event("checkout.session.completed", { id: o.storeOrderStripe.checkoutSessionId, mode: "payment", payment_status: "paid", payment_intent: "pi_o", metadata: { orderId } }));
    stripe.refunds.create.mockImplementation(async (p: any) => {
      stripe.refunds.list.mockReturnValue(live({ id: "re_1", amount: p.amount, status: "succeeded", created: 1 }));
      return { id: "re_1", status: "succeeded" };
    });
    const res = await refund(orderId, 7000, 0);
    expect(stripe.refunds.create.mock.calls[0][0].amount).toBe(6000);
    expect(res.body.order).toMatchObject({ storeOrderRefundedMinor: 7000, storeOrderGiftCard: { refundedMinor: 1000 } });
    expect(res.body.order.storeOrderRefunds).toHaveLength(2);
    expect((await now(card)).balanceMinor).toBe(1000);
    expect((await refund(orderId, 4000, 7000)).body.order.storeOrderStatus).toBe("REFUNDED");
    expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
  });
});

describe("the card's own payment", () => {
  it("a dispute freezes it; won, it works again; lost, it ends", async () => {
    const { card, code } = await sellCard();
    const dispute = (status: string) => handleConnectEvent(event("charge.dispute.updated", { payment_intent: "pi_card", status, amount: 5000 }));
    await dispute("needs_response");
    expect((await now(card)).status).toBe("FROZEN");
    expect((await order(1, { giftCardCode: code, expectedGiftCardMinor: 1100 })).body.code).toBe("GIFT_CARD_INVALID");
    await dispute("won");
    expect(await now(card)).toMatchObject({ status: "ACTIVE", balanceMinor: 5000 });
    await dispute("needs_response");
    await dispute("lost");
    await dispute("lost");
    expect(await now(card)).toMatchObject({ status: "CANCELLED", balanceMinor: 0 });
  });
  it("a refund in the store's Stripe dashboard comes off the card, once", async () => {
    const { card } = await sellCard();
    stripe.refunds.list.mockImplementation(() => live({ id: "re_d", amount: 2000, status: "succeeded" }));
    const charge = event("charge.refunded", { payment_intent: "pi_card" });
    await handleConnectEvent(charge);
    await handleConnectEvent(charge);
    expect(await now(card)).toMatchObject({ balanceMinor: 3000, refundedMinor: 2000, status: "ACTIVE" });
  });
  it("the store refunds what's left; if the refund fails later, the balance comes back once", async () => {
    const { card, code } = await sellCard();
    await order(2, { giftCardCode: code, expectedGiftCardMinor: 2200 });
    expect((await store("cancel", { giftCardId: card.giftCardId, balanceMinor: 5000 })).body.code).toBe("GIFT_CARD_CHANGED");
    expect((await store("cancel", { giftCardId: card.giftCardId, balanceMinor: 2800 })).body.card).toMatchObject({ status: "CANCELLED", balanceMinor: 0 });
    expect(stripe.refunds.create.mock.calls[0][0]).toMatchObject({ payment_intent: "pi_card", amount: 2800 });
    stripe.refunds.list.mockImplementation(() => live({ id: "re_1", amount: 2800, status: "failed" }));
    const failed = event("refund.failed", { id: "re_1", payment_intent: "pi_card", status: "failed" });
    await handleConnectEvent(failed);
    await handleConnectEvent(failed);
    expect(await now(card)).toMatchObject({ status: "ACTIVE", balanceMinor: 2800, refundedMinor: 0 });
  });
  it("Stripe refusing the refund leaves the card working", async () => {
    const { card } = await sellCard();
    stripe.refunds.create.mockRejectedValueOnce(new Error("balance"));
    expect((await store("cancel", { giftCardId: card.giftCardId, balanceMinor: 5000 })).body.code).toBe("REFUND_FAILED");
    expect(await now(card)).toMatchObject({ status: "ACTIVE", balanceMinor: 5000, refundedMinor: 0 });
  });
});

describe("the store's side", () => {
  const issue = (amountMinor = 10000) => store("issue", { amountMinor, recipient: { name: "Ana", email: "ana@example.com" } });

  it("in person: a double tap charges once, undo works once, and never below zero", async () => {
    const { card, code } = await sellCard();
    const requestId = ulid();
    const charge = (amountMinor: number, id = requestId) => store("charge", { code, amountMinor, requestId: id });
    expect((await charge(1500)).body.card.balanceMinor).toBe(3500);
    expect((await charge(1500)).body.card.balanceMinor).toBe(3500);
    expect((await charge(3501, ulid())).body.code).toBe("BALANCE_TOO_LOW");
    const undo = () => store("undo", { giftCardId: card.giftCardId, logId: requestId });
    expect((await undo()).body.card.balanceMinor).toBe(5000);
    expect((await undo()).body.code).toBe("CANNOT_UNDO");
    const log = await listGiftCardLog(STORE, card.giftCardId);
    expect(log.reduce((n, l) => n + l.amountMinor, 0)).toBe(5000);
  });
  it("issues up to 250 a month, with no commission, and can take one back", async () => {
    for (let i = 0; i < 4; i++) expect((await issue(5000)).status).toBe(201);
    expect((await issue(5100)).body).toMatchObject({ code: "ISSUE_LIMIT", leftMinor: 5000, message: expect.stringMatching(/up to .*50\.00/) });
    expect((await issue(5000)).status).toBe(201);
    expect((await issue(1000)).body).toMatchObject({ code: "ISSUE_LIMIT", leftMinor: 0, message: expect.stringContaining("next month") });
    const { cards, issuedMinor } = (await send("get", `/store/gift-cards/list/${STORE}`)).body;
    expect(issuedMinor).toBe(25000);
    expect(JSON.stringify(cards)).not.toMatch(/codeHash|acct_|cs_/);
    expect((await store("cancel", { giftCardId: cards[0].giftCardId, balanceMinor: 5000 })).body.card.status).toBe("CANCELLED");
    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(await giftCardFeeOrders(STORE, 0)).toEqual([]);
  });
  it("sending again makes a new code and stops the old one", async () => {
    const { card, code } = await sellCard();
    expect((await store("resend", { giftCardId: card.giftCardId, email: "new@example.com" })).body.card.recipient.email).toBe("new@example.com");
    expect(emailedCode()).not.toBe(code);
    expect((await store("lookup", { code })).status).toBe(404);
    expect((await store("lookup", { code: emailedCode() })).body.card.balanceMinor).toBe(5000);
  });
  it("members can look up and charge, but not issue, cancel or send again", async () => {
    const { card, code } = await sellCard();
    vi.mocked(getMembership).mockResolvedValue({ storeId: STORE, userId: "U2", role: "MERCHANT", createdAt: 1 } as any);
    expect((await store("charge", { code, amountMinor: 100, requestId: ulid() })).status).toBe(200);
    expect((await issue()).status).toBe(403);
    expect((await store("cancel", { giftCardId: card.giftCardId, balanceMinor: 4900 })).status).toBe(403);
    expect((await store("resend", { giftCardId: card.giftCardId })).status).toBe(403);
  });
  it("cards are kept records, hold their currency, and their commission reaches the admin's numbers", async () => {
    expect(await storeOrdersState(STORE)).toBe("NONE");
    await sellCard();
    expect(await storeOrdersState(STORE)).toBe("PAID");
    expect(await giftCardCurrenciesInUse(STORE)).toEqual(["USD"]);
    expect(await giftCardFeeOrders(STORE, 0)).toMatchObject([{ storeOrderTotalMinor: 0, storeOrderPlatformFeeMinor: 145 }]);
  });
});
