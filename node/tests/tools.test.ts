import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

vi.mock("../layers/aws/cognito", () => ({ verifyCognitoAccessToken: vi.fn() }));
vi.mock("../layers/aws/ses", () => ({ sendEmail: vi.fn() }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/dynamodb/dynamo-entities/user")>()),
  peekUserByEmail: vi.fn(),
  findUserIdByCognitoId: vi.fn(),
  fetchUserUUID: vi.fn(),
  recordLastSeen: vi.fn(async () => undefined),
}));

import { createApp } from "../app";
import { toolSaveLimit } from "../api/v1/user/tools";
import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { sendEmail } from "../layers/aws/ses";
import * as users from "../layers/aws/dynamodb/dynamo-entities/user";
import { claimStoreInvites } from "../layers/aws/dynamodb/dynamo-entities/membership";
import { claimToolInvites, listToolAccess, listUserToolIds, removeUserFromTools } from "../layers/aws/dynamodb/dynamo-entities/tool-access";
import { MAX_TOOL_DATA_BYTES } from "../layers/tools/registry";
import { fakeTable } from "./fake-table";

const table = fakeTable(mockClient(DynamoDBDocumentClient));
const app = createApp();
const T = "embroidery-costs";
const ADA = "01JBZ0000000000000000000AA";
const BOB = "01JBZ0000000000000000000BB";
const EMAILS: Record<string, string> = { "ada@x.co": ADA, "bob@x.co": BOB };

const call = (method: "get" | "post" | "put" | "delete", path: string, body?: object) => {
  const r = request(app)[method](`/api/v1${path}`).set("Host", "localhost").set("Authorization", "Bearer t");
  return body ? r.send(body) : r;
};
const as = (userId: string, admin = false) => {
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: `c-${userId}`, "cognito:groups": admin ? ["Admins"] : [] });
  vi.mocked(users.fetchUserUUID).mockResolvedValue(userId);
  vi.mocked(users.findUserIdByCognitoId).mockResolvedValue(userId);
};
const share = (email: string, notify = false) => call("post", `/admin/tools/${T}/share`, { email, notify });

beforeEach(() => {
  vi.clearAllMocks();
  table.start();
  toolSaveLimit.reset();
  vi.mocked(users.peekUserByEmail).mockImplementation(async (e) => (EMAILS[e] ? [{ pk: `USER#${EMAILS[e]}` }] : []));
  vi.mocked(sendEmail).mockResolvedValue({} as any);
  table.put({ pk: `USER#${ADA}`, sk: "PROFILE#INFO", userFirstName: "Ada", userLastName: "L", userEmailAddress: "ada@x.co" });
  table.put({ pk: `USER#${BOB}`, sk: "PROFILE#INFO", userFirstName: "Bob", userEmailAddress: "bob@x.co" });
  as("01JBZ0000000000000000000ZZ", true);
});

describe("access rules", () => {
  it.each([
    ["get", "/admin/tools", undefined],
    ["get", `/admin/tools/${T}/access`, undefined],
    ["post", `/admin/tools/${T}/share`, { email: "a@b.co", notify: false }],
    ["delete", `/admin/tools/${T}/people/${ADA}`, undefined],
    ["delete", `/admin/tools/${T}/invites/a%40b.co`, undefined],
  ] as const)("%s %s is for admins only", async (method, path, body) => {
    as(ADA);
    expect((await call(method, path, body)).status).toBe(403);
  });

  it("someone without the tool can't read or save, and an unknown tool is a 400", async () => {
    as(ADA);
    const get = await call("get", `/user/tools/${T}/data`);
    expect([get.status, get.body.code]).toEqual([403, "TOOL_ACCESS_DENIED"]);
    expect((await call("put", `/user/tools/${T}/data`, { data: {}, rev: 0 })).status).toBe(403);
    expect((await call("get", "/user/tools/constructor/data")).status).toBe(400);
    expect((await call("get", "/user/tools")).body).toEqual({ tools: [] });
  });

  it("admins have every tool without being on its list", async () => {
    expect((await call("get", "/user/tools")).body.tools).toContain(T);
    expect((await call("get", `/user/tools/${T}/data`)).body).toEqual({ data: null, rev: 0, updatedAt: null });
  });
});

describe("sharing", () => {
  it("gives an existing account the tool, and only emails when asked", async () => {
    expect((await share(" Ada@X.co ")).body).toEqual({ result: "ADDED", email: "ada@x.co", emailSent: null });
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await share("bob@x.co", true)).body.emailSent).toBe(true);
    expect(vi.mocked(sendEmail).mock.calls[0][3]).toContain(`/merchant/tools/${T}`);
    const access = (await call("get", `/admin/tools/${T}/access`)).body;
    expect(access.people.map((p: any) => [p.name, p.email]).sort()).toEqual([["Ada L", "ada@x.co"], ["Bob", "bob@x.co"]]);
    expect((await call("get", "/admin/tools")).body.tools).toEqual([{ toolId: T, people: 2, invites: 0 }]);
    as(ADA);
    expect((await call("get", "/user/tools")).body).toEqual({ tools: [T] });
  });

  it("409 when they already have it; a failed email is reported, not lost", async () => {
    vi.mocked(sendEmail).mockResolvedValue(undefined);
    expect((await share("ada@x.co", true)).body.emailSent).toBe(false);
    const again = await share("ada@x.co");
    expect([again.status, again.body.code]).toEqual([409, "ALREADY_SHARED"]);
  });

  it("invites an email with no account; the first profile load turns it into access", async () => {
    expect((await share("new@x.co", true)).body).toEqual({ result: "INVITED", email: "new@x.co", emailSent: true });
    expect(vi.mocked(sendEmail).mock.calls[0][3]).toContain("/auth/sign-up?email=new%40x.co");
    expect((await share("new@x.co")).status).toBe(200); // sending it again is fine
    table.put({ pk: `USER#${ADA}`, sk: "PROFILE#INFO", userEmailAddress: "New@x.co" });
    as(ADA);
    const profile = await call("get", "/user/get-my-profile");
    expect(profile.body.tools).toEqual([T]);
    expect(await listToolAccess(T)).toMatchObject({ people: [{ userId: ADA }], invites: [] });
  });

  it("claiming store invites leaves tool invites alone", async () => {
    await share("new@x.co");
    await claimStoreInvites(ADA, "new@x.co");
    await claimToolInvites(ADA, "new@x.co");
    expect(await listUserToolIds(ADA)).toEqual([T]);
  });

  it("a cancelled invite gives nothing; bad emails and bodies are refused", async () => {
    await share("new@x.co");
    expect((await call("delete", `/admin/tools/${T}/invites/new%40x.co`)).status).toBe(200);
    expect((await call("delete", `/admin/tools/${T}/invites/new%40x.co`)).body.code).toBe("NOT_INVITED");
    await claimToolInvites(ADA, "new@x.co");
    expect(await listUserToolIds(ADA)).toEqual([]);
    expect((await share("nope")).status).toBe(400);
    expect((await call("post", `/admin/tools/${T}/share`, { email: "a@b.co" })).status).toBe(400);
  });
});

describe("saved numbers", () => {
  const put = (data: object, rev: number) => call("put", `/user/tools/${T}/data`, { data, rev });

  it("saves, reads back, and refuses to overwrite a newer save", async () => {
    await share("ada@x.co");
    as(ADA);
    expect((await put({ a: "1" }, 0)).body).toEqual({ rev: 1 });
    expect((await put({ a: "2" }, 1)).body).toEqual({ rev: 2 });
    const stale = await put({ a: "old tab" }, 1);
    expect([stale.status, stale.body.code]).toEqual([409, "DATA_CHANGED"]);
    expect((await put({ a: "new device" }, 0)).status).toBe(409);
    expect((await call("get", `/user/tools/${T}/data`)).body).toMatchObject({ data: { a: "2" }, rev: 2 });
  });

  it("everyone has their own numbers, admins included", async () => {
    await share("ada@x.co");
    await share("bob@x.co");
    as(ADA);
    await put({ secret: "margin" }, 0);
    as(BOB);
    expect((await call("get", `/user/tools/${T}/data`)).body.data).toBeNull();
    as("01JBZ0000000000000000000ZZ", true);
    expect((await call("get", `/user/tools/${T}/data`)).body.data).toBeNull();
    expect(JSON.stringify((await call("get", `/admin/tools/${T}/access`)).body)).not.toContain("margin");
  });

  it("removing access hides the numbers straight away, and sharing again brings them back", async () => {
    await share("ada@x.co");
    as(ADA);
    await put({ a: "1" }, 0);
    as("01JBZ0000000000000000000ZZ", true);
    expect((await call("delete", `/admin/tools/${T}/people/${ADA}`)).status).toBe(200);
    expect((await call("delete", `/admin/tools/${T}/people/${ADA}`)).body.code).toBe("NOT_SHARED");
    as(ADA);
    expect((await call("get", `/user/tools/${T}/data`)).status).toBe(403);
    as("01JBZ0000000000000000000ZZ", true);
    await share("ada@x.co");
    as(ADA);
    expect((await call("get", `/user/tools/${T}/data`)).body).toMatchObject({ data: { a: "1" }, rev: 1 });
  });

  it("refuses too much, the wrong shape, and too many saves", async () => {
    expect((await put({ a: "x".repeat(MAX_TOOL_DATA_BYTES) }, 0)).status).toBe(400);
    expect((await put([] as any, 0)).status).toBe(400);
    expect((await put({}, -1)).status).toBe(400);
    for (let i = 0; i < 90; i++) toolSaveLimit.take("c-01JBZ0000000000000000000ZZ");
    expect((await put({}, 0)).status).toBe(429);
  });

  it("deleting an account takes it off each tool's list", async () => {
    await share("ada@x.co");
    await removeUserFromTools(ADA);
    expect((await listToolAccess(T)).people).toEqual([]);
  });
});
