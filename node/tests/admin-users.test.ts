import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { CognitoIdentityProviderClient, ListUsersCommand, ListUsersInGroupCommand } from "@aws-sdk/client-cognito-identity-provider";
import { BatchGetCommand, BatchWriteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

vi.mock("../layers/aws/cognito", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/cognito")>()),
  verifyCognitoAccessToken: vi.fn(),
}));

import { listPoolUsers, PoolUser, verifyCognitoAccessToken } from "../layers/aws/cognito";
import { getMyProfile, getUserInfos, recordLastSeen } from "../layers/aws/dynamodb/dynamo-entities/user";
import { createApp } from "../app";
import { resetAdminUsersCacheForTests } from "../api/v1/admin/get-users";
import { AdminUserStoreInput, buildAdminUsers, matchUsers, storeStage, ulidTime } from "../layers/core/admin-users";
import { keepOwnerRecord } from "../layers/aws/dynamodb/dynamo-entities/owner-record";

const STORE = "01JBZ0000000000000000000AA";
const step = (id: any, ok: boolean) => ({ id, ok, message: ok ? "" : "x" });
const steps = (...ok: boolean[]) => ["STORE_NAME", "ITEMS", "FULFILMENT", "PAYMENTS"].map((id, i) => step(id, ok[i]));
const store = (over: Partial<AdminUserStoreInput> = {}): AdminUserStoreInput => ({
  storeId: STORE, storeName: "Hoop", storeSlug: "hoop", orderCount: 0, lifecycle: { status: "DRAFT", plan: "NONE", createdByUserId: "U1" },
  suspended: false, subscriptionStatus: null, steps: steps(true, false, false, false), stripe: "NONE",
  members: [{ userId: "U1", role: "ADMIN", createdAt: 50 }], ...over,
});
const login = (sub: string, over: Partial<PoolUser> = {}): PoolUser => ({
  sub, email: `${sub}@x.co`, name: "", provider: "", status: "CONFIRMED", enabled: true, createdAt: 100, ...over,
});
const people = (over: Partial<Parameters<typeof buildAdminUsers>[0]>) =>
  buildAdminUsers({ logins: [], accounts: new Map(), infos: new Map(), adminSubs: new Set(), stores: [], sources: [], ...over });
const acct = (userId: string, deactivated = false) => ({ userId, deactivated });

describe("a store's stage (W.1)", () => {
  const lc = (over: object) => ({ status: "DRAFT", plan: "NONE", ...over }) as AdminUserStoreInput["lifecycle"];
  it.each<[string, Partial<AdminUserStoreInput>, string, string]>([
    ["no items", {}, "building", "Add an item"],
    ["no tax", { steps: steps(true, true, false, false) }, "building", "Set tax and delivery"],
    ["no Stripe", { steps: steps(true, true, true, false) }, "building", "Connect Stripe"],
    ["Stripe half done", { steps: steps(true, true, true, false), stripe: "STARTED" }, "building", "Finish Stripe setup"],
    ["all done", { steps: steps(true, true, true, true) }, "ready", "Press Go Live"],
    ["approved", { steps: steps(true, true, true, true), lifecycle: lc({ reviewApprovedAt: 1 }) }, "ready", "Approved: choose a plan"],
    ["in review", { lifecycle: lc({ status: "IN_REVIEW" }) }, "in-review", "Waiting for your review"],
    ["live", { lifecycle: lc({ status: "LIVE", plan: "SPARK" }), steps: null }, "live", "Selling"],
    ["turned down", { lifecycle: lc({ reviewRejection: { message: "x", at: 1 } }) }, "attention", "Turned down in review"],
    ["plan ended", { lifecycle: lc({ pausedReason: "PLAN_ENDED" }) }, "attention", "Plan ended"],
    ["live but overdue", { lifecycle: lc({ status: "LIVE" }), subscriptionStatus: "past_due" }, "attention", "Payment overdue"],
    ["live but suspended", { lifecycle: lc({ status: "LIVE" }), suspended: true }, "attention", "Suspended by an admin"],
  ])("%s", (_n, over, stage, next) => expect(storeStage(store(over))).toEqual({ stage, next }));
});

describe("the people (W.1)", () => {
  it("puts everyone in one stage, newest first", () => {
    const users = people({
      logins: [login("a", { createdAt: 1 }), login("b", { createdAt: 2 }), login("c", { createdAt: 3, status: "UNCONFIRMED" }), login("d", { createdAt: 4 }), login("e", { createdAt: 5 }), login("f", { createdAt: 6, enabled: false })],
      accounts: new Map([["a", acct("U1")], ["b", acct("U2")], ["d", acct("U4")], ["e", acct("U5", true)], ["f", acct("U6")]]),
      adminSubs: new Set(["d"]),
      stores: [store()],
    });
    expect(users.map((u) => [u.id, u.stage])).toEqual([
      ["U6", "attention"], ["U5", "attention"], ["U4", "team"], ["login:c", "unconfirmed"], ["U2", "no-store"], ["U1", "building"],
    ]);
  });

  it("one person with Google and a password is one row, with the earliest date; an unconfirmed extra login joins by email", () => {
    const [u, ...rest] = people({
      logins: [
        login("g", { email: "ann@x.co", provider: "Google", status: "EXTERNAL_PROVIDER", createdAt: 300 }),
        login("p", { email: "ann@x.co", createdAt: 200 }),
        login("u", { email: "ann@x.co", status: "UNCONFIRMED", createdAt: 400 }),
      ],
      accounts: new Map([["g", acct("U1")], ["p", acct("U1")]]),
      infos: new Map([["U1", { name: "Ann Lee", email: "ann@x.co", createdAt: 150 }]]),
      stores: [store()],
      sources: [{ userId: "U1", source: "facebook", campaign: "calgary" }],
    });
    expect(rest).toEqual([]);
    expect(u).toMatchObject({ id: "U1", name: "Ann Lee", joinedAt: 150, signIn: ["Google", "Email"], source: { source: "facebook", campaign: "calgary" }, stage: "building" });
    expect(u.store).toMatchObject({ storeId: STORE, isCreator: true, memberSince: 50, createdAt: ulidTime(STORE) });
  });

  it("an invited member isn't the creator; people without emails aren't merged; search covers the store", () => {
    const users = people({
      logins: [login("a"), login("b"), login("x", { email: "" }), login("y", { email: "" })],
      accounts: new Map([["a", acct("U1")], ["b", acct("U2")]]),
      stores: [store({ members: [{ userId: "U1", role: "ADMIN", createdAt: 1 }, { userId: "U2", role: "MERCHANT", createdAt: 2 }] })],
    });
    expect(users).toHaveLength(4);
    expect(users.find((u) => u.id === "U2")!.store).toMatchObject({ isCreator: false, role: "MERCHANT" });
    expect(matchUsers(users, " HOOP ").map((u) => u.id)).toEqual(["U1", "U2"]);
    expect(matchUsers(users, "b@x").map((u) => u.id)).toEqual(["U2"]);
  });

  it("a ULID gives the store's date; anything else gives none", () => {
    expect(ulidTime("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(1469922850259);
    expect(ulidTime("nope")).toBeNull();
  });
});

const ddb = mockClient(DynamoDBDocumentClient);
const cognito = mockClient(CognitoIdentityProviderClient);
const app = createApp();
const get = (q = "") => request(app).get(`/api/v1/admin/get-users${q}`).set("Host", "localhost").set("Authorization", "Bearer t");
const poolUser = (sub: string, over: object = {}) => ({
  Username: sub, UserStatus: "CONFIRMED" as const, Enabled: true, UserCreateDate: new Date(1000),
  Attributes: [{ Name: "sub", Value: sub }, { Name: "email", Value: `${sub}@X.co` }], ...over,
});

beforeEach(() => {
  ddb.reset();
  cognito.reset();
  resetAdminUsersCacheForTests();
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "a", "cognito:groups": ["Admins"] });
  ddb.on(QueryCommand).resolves({ Items: [] });
  ddb.on(BatchGetCommand).resolves({ Responses: {} });
  ddb.on(GetCommand).resolves({});
  cognito.on(ListUsersCommand).resolves({ Users: [poolUser("one"), poolUser("two", { UserStatus: "UNCONFIRMED" }), poolUser("boss")] });
  cognito.on(ListUsersInGroupCommand).resolves({ Users: [poolUser("boss")] });
});

describe("GET /admin/get-users (W.1)", () => {
  it("is for platform admins only, and reads nothing otherwise", async () => {
    vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "m", "cognito:groups": [] });
    expect((await get()).status).toBe(403);
    expect((await request(app).get("/api/v1/admin/get-users").set("Host", "localhost")).status).toBe(401);
    expect(cognito.calls()).toHaveLength(0);
  });

  it("lists, filters, searches and pages; counts cover every stage", async () => {
    const all = (await get()).body;
    expect(all).toMatchObject({ total: 3, next: null, counts: { unconfirmed: 1, "no-store": 1, team: 1, live: 0 } });
    expect((await get("?stage=unconfirmed")).body.users.map((u: any) => u.email)).toEqual(["two@x.co"]);
    expect((await get("?q=ONE")).body.total).toBe(1);
    const page = (await get("?limit=2")).body;
    expect(page.users).toHaveLength(2);
    expect((await get(`?limit=2&cursor=${page.next}`)).body).toMatchObject({ next: null, users: [{}] });
    expect(cognito.commandCalls(ListUsersCommand)).toHaveLength(1); // one build for all of them
  });

  it("V.1: sends sign-ups and form views per campaign, the same under any search", async () => {
    ddb.on(QueryCommand).callsFake((i) => {
      const values = Object.values(i.ExpressionAttributeValues ?? {});
      if (values.includes("APP_SIGN_UP")) return { Items: [{ pk: "APP_SIGN_UP", sk: "USER#U1", userId: "U1", source: "facebook", campaign: "calgary" }] };
      if (values.includes("APP_SIGN_UP_VIEW")) return { Items: [{ pk: "APP_SIGN_UP_VIEW", sk: "VIEW#facebook#calgary", source: "facebook", campaign: "calgary", views: 7, started: 4 }] };
      return { Items: [] };
    });
    const res = await get("?q=nobody-here");
    expect(res.body.total).toBe(0);
    expect(res.body.sources).toEqual([
      { source: "facebook", campaign: "calgary", views: 7, steps: { started: 4, submitted: 0, error: 0, codeSent: 0, confirmed: 0, google: 0 }, signUps: 1, withStore: 0, paying: 0 },
    ]);
  });

  it("two requests at once share one build; a failure is a 500 and isn't kept", async () => {
    await Promise.all([get(), get()]);
    expect(cognito.commandCalls(ListUsersCommand)).toHaveLength(1);
    resetAdminUsersCacheForTests();
    cognito.on(ListUsersCommand).rejects(new Error("AccessDenied"));
    expect((await get()).status).toBe(500);
    cognito.on(ListUsersCommand).resolves({ Users: [poolUser("one")] });
    expect((await get()).status).toBe(200);
  });

  it.each(["?stage=nope", "?limit=abc", "?cursor=-1", `?q=${"x".repeat(101)}`, "?q=a&q=b"])("400 for %s", async (q) => {
    expect((await get(q)).status).toBe(400);
  });

  it("follows every page of the pool", async () => {
    cognito.on(ListUsersCommand).resolvesOnce({ Users: [poolUser("a")], PaginationToken: "p2" }).resolvesOnce({ Users: [poolUser("b")] });
    expect((await listPoolUsers()).map((u) => u.sub)).toEqual(["a", "b"]);
    expect(cognito.commandCalls(ListUsersCommand)[1].args[0].input.PaginationToken).toBe("p2");
  });
});

describe("last seen (W.1)", () => {
  it("is saved at most hourly on an existing profile, and a repeat isn't an error", async () => {
    ddb.on(UpdateCommand).resolves({});
    await recordLastSeen("U1", 9_000_000);
    const i = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(i.Key).toEqual({ pk: "USER#U1", sk: "PROFILE#INFO" });
    expect(i.ConditionExpression).toContain("attribute_exists(pk)");
    expect(i.ExpressionAttributeValues).toEqual({ ":now": 9_000_000, ":before": 5_400_000 });
    ddb.on(UpdateCommand).rejects(Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" }));
    await expect(recordLastSeen("U1")).resolves.toBeUndefined();
    ddb.on(UpdateCommand).rejects(new Error("down"));
    await expect(recordLastSeen("U1")).rejects.toThrow("down");
  });
  it("never reaches the person's own profile answer, only the admin list", async () => {
    const row = { pk: "USER#U1", sk: "PROFILE#INFO", userFirstName: "Ann", userLastSeenAt: 7 };
    ddb.on(QueryCommand).resolves({ Items: [{ ...row }] });
    expect((await getMyProfile("U1")).info).toEqual({ userFirstName: "Ann", userId: "U1" });
    ddb.on(BatchGetCommand).callsFake((i) => ({ Responses: { [Object.keys(i.RequestItems)[0]]: [row] } }));
    expect((await getUserInfos(["U1"])).get("U1")!.lastSeenAt).toBe(7);
  });
});

describe("owner records (W.2)", () => {
  const rows = (role: string, createdBy: string) => {
    ddb.on(GetCommand).callsFake((i) => {
      if (i.Key.sk === "MEMBER#U1") return { Item: { storeMemberPermission: role, storeMemberCreatedAt: 5 } };
      if (i.Key.sk === "SETTINGS") return { Item: { lifecycle: { createdByUserId: createdBy } } };
      if (i.Key.sk === "PROFILE#INFO") return { Item: { userFirstName: "Ann", userLastName: "Lee", userEmailAddress: "ann@x.co", userCreatedAt: 3 } };
      return {};
    });
    ddb.on(TransactWriteCommand).resolves({});
  };
  it("keeps who they were, with a pointer from the account", async () => {
    rows("ADMIN", "U1");
    expect(await keepOwnerRecord(STORE, "U1", 9)).toBe(true);
    expect(ddb.commandCalls(TransactWriteCommand)[0].args[0].input.TransactItems!.map((t) => t.Put!.Item)).toEqual([
      { pk: `STORE#${STORE}`, sk: "OWNER_RECORD#U1", userId: "U1", name: "Ann Lee", email: "ann@x.co", role: "ADMIN", createdStore: true, memberSince: 5, accountCreatedAt: 3, leftAt: 9 },
      { pk: "USER#U1", sk: `PAST_STORE#${STORE}`, storeId: STORE },
    ]);
  });
  it("keeps the creator in any role, but no other MERCHANT and no non-member", async () => {
    rows("MERCHANT", "U1");
    expect(await keepOwnerRecord(STORE, "U1")).toBe(true);
    rows("MERCHANT", "U2");
    expect(await keepOwnerRecord(STORE, "U1")).toBe(false);
    expect(await keepOwnerRecord(STORE, "U7")).toBe(false);
  });
});

describe("POST /admin/sign-up-steps/reset (2026-12-09)", () => {
  const reset = () => request(app).post("/api/v1/admin/sign-up-steps/reset").set("Host", "localhost").set("Authorization", "Bearer t");

  it("is for platform admins only, and deletes nothing otherwise", async () => {
    vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "m", "cognito:groups": [] });
    expect((await reset()).status).toBe(403);
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("deletes only the form view and step rows, records when, and Admin › Users shows it at once", async () => {
    ddb.on(QueryCommand, { ExpressionAttributeValues: { ":pk": "APP_SIGN_UP_VIEW" } } as never).resolves({
      Items: [
        { pk: "APP_SIGN_UP_VIEW", sk: "VIEW#facebook#page", views: 3 },
        { pk: "APP_SIGN_UP_VIEW", sk: "VIEW##", views: 3, google: 1 },
      ],
    });
    ddb.on(BatchWriteCommand).resolves({ UnprocessedItems: {} });
    await get(); // fills the 30 s cache
    const res = await reset();
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(2);
    const writes = ddb.commandCalls(BatchWriteCommand).flatMap((c) => Object.values(c.args[0].input.RequestItems ?? {}).flat());
    expect(writes.map((w) => (w as { DeleteRequest: { Key: { pk: string; sk: string } } }).DeleteRequest.Key)).toEqual([
      { pk: "APP_SIGN_UP_VIEW", sk: "VIEW#facebook#page" },
      { pk: "APP_SIGN_UP_VIEW", sk: "VIEW##" },
    ]);
    // No other kind of write: accounts, sign-up sources and stores are untouched.
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    const put = ddb.commandCalls(PutCommand).map((c) => c.args[0].input);
    expect(put).toEqual([{ TableName: expect.any(String), Item: { pk: "APP_SIGN_UP_VIEW_RESET", sk: "RESET", resetAt: res.body.resetAt } }]);
    // The cached list was dropped, so the next read rebuilds it with the reset date.
    ddb.on(GetCommand, { Key: { pk: "APP_SIGN_UP_VIEW_RESET", sk: "RESET" } } as never).resolves({ Item: { resetAt: res.body.resetAt } });
    expect((await get()).body.countsSince).toBe(res.body.resetAt);
  });
});
