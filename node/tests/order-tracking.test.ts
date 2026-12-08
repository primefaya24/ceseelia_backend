import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

vi.mock("../layers/notifications/order-emails", () => ({
  notifyOrderPaid: vi.fn(async () => {}),
  notifyOrderStatus: vi.fn(async () => {}),
  notifyOrderRefunded: vi.fn(async () => {}),
  notifyReviewDecision: vi.fn(async () => {}),
}));
vi.mock("../layers/aws/cognito", () => ({ verifyCognitoAccessToken: vi.fn() }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/user")>()),
  findUserIdByCognitoId: vi.fn(),
}));
vi.mock("../layers/aws/dynamodb/dynamo-entities/membership", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/membership")>()),
  getMembership: vi.fn(),
}));

import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { findUserIdByCognitoId } from "../layers/aws/dynamodb/dynamo-entities/user";
import { getMembership } from "../layers/aws/dynamodb/dynamo-entities/membership";
import { createApp } from "../app";
import { shopperOrderView } from "../api/v1/customer/order-status";
import { merchantOrderView, StoreOrder } from "../layers/core/interfaces/store";
import { cleanTracking, TRACKING_CARRIERS, trackingView } from "../layers/core/tracking";
import { statusEmail } from "../layers/notifications/order-email-templates";
import { notifyOrderStatus } from "../layers/notifications/order-emails";

const ddb = mockClient(DynamoDBDocumentClient);
const app = createApp();
const STORE = "01JBZ0000000000000000000AA";
const OTHER = "01JBZ0000000000000000000BB";
const ORDER_ID = "01JBZ0000000000000000000RD";
const CP = { carrier: "CANADA_POST", number: "1234567890123456" } as const;

const order = (patch: Partial<StoreOrder> = {}): StoreOrder =>
  ({
    storeOrderId: ORDER_ID,
    storeId: STORE,
    storeOrderCode: "PB-1001",
    storeOrderStatus: "READY",
    storeOrderType: "DELIVERY",
    storeOrderCurrency: "CAD",
    storeOrderCustomer: { name: "Ann Lee", email: "ann@example.com", phone: "" },
    storeOrderLines: [],
    storeOrderStatusTokenHash: "secret-hash",
    storeOrderCreatedAt: 1_700_000_000_000,
    ...patch,
  }) as StoreOrder;

/* Reads return `o`; after the first full read, `after` (what the database holds by then). */
function withOrder(o: StoreOrder, after = o) {
  let reads = 0;
  const sk = `ORDER#${o.storeOrderCreatedAt}#${ORDER_ID}`;
  ddb.on(GetCommand).callsFake((input) => {
    if (input.Key.pk === `ORDER#${ORDER_ID}`) return { Item: { storeId: o.storeId, orderSk: sk } };
    return input.Key.sk === sk ? { Item: { ...input.Key, ...(reads++ ? after : o) } } : {};
  });
}
const put = (route: string, b: object) =>
  request(app).put(`/api/v1/store/orders/${route}`).set("Host", "localhost").set("Authorization", "Bearer t").send({ storeId: STORE, orderId: ORDER_ID, ...b });
const conditionFailed = () => Object.assign(new Error("c"), { name: "ConditionalCheckFailedException" });

beforeEach(() => {
  ddb.reset();
  ddb.on(UpdateCommand).resolves({});
  vi.mocked(notifyOrderStatus).mockClear();
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "s", "cognito:groups": [] });
  vi.mocked(findUserIdByCognitoId).mockResolvedValue("U1");
  vi.mocked(getMembership).mockResolvedValue({ storeId: STORE, userId: "U1", role: "MERCHANT", createdAt: 1 });
});

describe("tracking values (W.3)", () => {
  it("cleans numbers; another courier keeps its name and number, with no link", () => {
    expect(cleanTracking({ carrier: "UPS", number: " 1z 999-aa1 " })).toEqual({ carrier: "UPS", number: "1Z999AA1" });
    const other = cleanTracking({ carrier: "OTHER", carrierName: "  Canpar  Express ", number: " D-12 34 " });
    expect(other).toEqual({ carrier: "OTHER", carrierName: "Canpar Express", number: "D-12 34" });
    expect(trackingView(other!)).toEqual({ carrierName: "Canpar Express", number: "D-12 34", url: "" });
  });

  it.each([
    undefined,
    null,
    "x",
    {},
    { carrier: "UPS" },
    { carrier: "UPS", number: "" },
    { carrier: "UPS", number: "1234" },
    { carrier: "UPS", number: "1".repeat(41) },
    { carrier: "UPS", number: "123456&x=1" },
    { carrier: "toString", number: "123456" },
    { carrier: "OTHER", number: "123456" },
    { carrier: "OTHER", carrierName: " ", number: "123456" },
    { carrier: "OTHER", carrierName: "x".repeat(41), number: "123456" },
    { carrier: "OTHER", carrierName: "X", number: "https://evil.example" },
  ])("refuses %j", (v) => expect(cleanTracking(v)).toBeNull());

  it("every known carrier has an https link with the number", () => {
    for (const carrier of TRACKING_CARRIERS.filter((c) => c !== "OTHER")) {
      const v = trackingView({ carrier, number: "ABC12345" })!;
      expect(new URL(v.url).protocol).toBe("https:");
      expect(v.url).toContain("ABC12345");
      expect(v.carrierName).not.toBe("");
    }
  });
});

describe("marking shipped with tracking", () => {
  it("saves it in the same write, returns it and passes it to the email", async () => {
    withOrder(order());
    const res = await put("update-status", { fromStatus: "READY", status: "SHIPPED", tracking: { carrier: "CANADA_POST", number: "1234 5678 9012 3456" } });
    expect(res.status).toBe(200);
    expect(res.body.storeOrderTracking).toEqual({ ...CP, at: expect.any(Number), by: "U1" });
    expect(res.body.trackingView.url).toContain("searchFor=1234567890123456");
    const updates = ddb.commandCalls(UpdateCommand);
    expect(updates).toHaveLength(1);
    expect(updates[0].args[0].input.UpdateExpression).toContain("#trk = :trk");
    expect(updates[0].args[0].input.ExpressionAttributeValues).toMatchObject({ ":to": "SHIPPED", ":trk": CP });
    expect(notifyOrderStatus).toHaveBeenCalledWith(expect.objectContaining({ storeOrderTracking: expect.objectContaining(CP) }), "SHIPPED");
  });

  it("is optional: without it the write is the same as before", async () => {
    withOrder(order());
    const res = await put("update-status", { fromStatus: "READY", status: "SHIPPED" });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("storeOrderTracking");
    expect(res.body).not.toHaveProperty("trackingView");
    const u = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(u.UpdateExpression).toBe("SET #st = :to, #upd = :now, #hist = list_append(if_not_exists(#hist, :empty), :entry)");
    expect(u.ExpressionAttributeNames).not.toHaveProperty("#trk");
    expect(u.ExpressionAttributeValues).not.toHaveProperty(":trk");
  });

  it("400 for bad tracking or another step; a pickup can't ship", async () => {
    withOrder(order());
    expect((await put("update-status", { fromStatus: "READY", status: "SHIPPED", tracking: { carrier: "NOPE", number: "123456" } })).status).toBe(400);
    expect((await put("update-status", { fromStatus: "READY", status: "COMPLETED", tracking: CP })).status).toBe(400);
    withOrder(order({ storeOrderType: "PICKUP" }));
    expect((await put("update-status", { fromStatus: "READY", status: "SHIPPED", tracking: CP })).body.code).toBe("INVALID_TRANSITION");
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});

describe("PUT /store/orders/update-tracking", () => {
  const shipped = (patch: Partial<StoreOrder> = {}) => order({ storeOrderStatus: "SHIPPED", ...patch });
  const saved = { ...CP, at: 5, by: "U1" };

  it("sets it only while Shipped or Completed, touches nothing else, emails nobody", async () => {
    withOrder(shipped(), shipped({ storeOrderTracking: saved }));
    const res = await put("update-tracking", { tracking: CP });
    expect(res.status).toBe(200);
    expect(res.body.trackingView).toMatchObject({ carrierName: "Canada Post", number: CP.number });
    expect(res.body).not.toHaveProperty("storeOrderStatusTokenHash");
    const u = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(u.UpdateExpression).toBe("SET #upd = :now, #trk = :trk");
    expect(u.ConditionExpression).toBe("attribute_exists(pk) AND #st IN (:shipped, :completed)");
    expect(notifyOrderStatus).not.toHaveBeenCalled();
  });

  it("null removes it", async () => {
    withOrder(shipped({ storeOrderTracking: saved }), shipped());
    const res = await put("update-tracking", { tracking: null });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("trackingView");
    const u = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(u.UpdateExpression).toBe("SET #upd = :now REMOVE #trk");
    expect(u.ExpressionAttributeValues).not.toHaveProperty(":trk");
  });

  it("409 for a pickup or when not shipped; 404 for another store's; 400 for bad bodies", async () => {
    withOrder(shipped({ storeOrderType: "PICKUP", storeOrderStatus: "COMPLETED" }));
    expect((await put("update-tracking", { tracking: CP })).body.code).toBe("NOT_SHIPPED");
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    ddb.on(UpdateCommand).rejects(conditionFailed());
    withOrder(order({ storeOrderStatus: "REFUNDED" }));
    const refunded = await put("update-tracking", { tracking: CP });
    expect([refunded.status, refunded.body.code, refunded.body.order.storeOrderStatus]).toEqual([409, "NOT_SHIPPED", "REFUNDED"]);
    withOrder(shipped({ storeId: OTHER }));
    expect((await put("update-tracking", { tracking: CP })).status).toBe(404);
    expect((await put("update-tracking", {})).status).toBe(400);
    expect((await put("update-tracking", { tracking: { carrier: "UPS", number: "!" } })).status).toBe(400);
  });
});

describe("what the shopper sees", () => {
  const store = { storeName: "Tea", storeEmail: "", pickupAddress: "" };
  const tracked = (t: StoreOrder["storeOrderTracking"]) => order({ storeOrderStatus: "SHIPPED", storeOrderTracking: t });

  it("order page: name, number and link only, never who typed it; null without", () => {
    const names = { storeName: "Tea", storeSlug: "tea" };
    expect(shopperOrderView(tracked({ ...CP, at: 1, by: "U1" }), names).tracking).toEqual({
      carrierName: "Canada Post",
      number: CP.number,
      url: expect.stringContaining(CP.number),
    });
    expect(shopperOrderView(order(), names).tracking).toBeNull();
    expect(merchantOrderView(order())).not.toHaveProperty("trackingView");
  });

  it("email: a link for a known carrier, escaped text for another, nothing without or for pickups", () => {
    const html = (o: StoreOrder, kind: "READY" | "SHIPPED" = "SHIPPED") => statusEmail(o, store, kind, "https://x.test/o").html;
    expect(html(tracked({ ...CP, at: 1, by: "U1" }))).toContain("Track your package");
    const other = html(tracked({ carrier: "OTHER", carrierName: "<b>Joe</b>", number: "A-1", at: 1, by: "U1" }));
    expect(other).toContain("&lt;b&gt;Joe&lt;/b&gt;");
    expect(other).not.toContain("Track your package");
    expect(html(order())).not.toContain("tracking number");
    expect(html(tracked({ ...CP, at: 1, by: "U1" }), "READY")).not.toContain("tracking number");
  });
});
