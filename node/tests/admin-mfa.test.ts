import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import {
  AdminGetUserCommand,
  AdminSetUserMFAPreferenceCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

vi.unmock("../layers/core/admin-mfa");
vi.mock("../layers/aws/cognito", async (orig) => ({
  ...(await orig<typeof import("../layers/aws/cognito")>()),
  verifyCognitoAccessToken: vi.fn(),
}));
vi.mock("../layers/aws/ses", async (orig) => ({ ...(await orig<object>()), sendEmail: vi.fn(async () => ({})) }));

import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { sendEmail } from "../layers/aws/ses";
import { COGNITO_USER_POOL_ID } from "../config";
import { ADMIN_MFA_CACHE_MS, adminMfaOk, forgetAdminMfa, isFederatedLogin } from "../layers/core/admin-mfa";
import { createApp } from "../app";

const USER = "01JBZ0000000000000000000AA";
const ddb = mockClient(DynamoDBDocumentClient);
const cognito = mockClient(CognitoIdentityProviderClient);
const app = createApp();
const call = (method: "get" | "post", path: string) =>
  request(app)[method](`/api/v1${path}`).set("Host", "localhost").set("Authorization", "Bearer t");
const ON = { UserMFASettingList: ["SOFTWARE_TOKEN_MFA"], Username: "x" };
const OFF = { Username: "x" };
const signedInAs = (sub: string, ...groups: string[]) =>
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub, "cognito:groups": groups });
const person = (...logins: { id: string; type?: string }[]) =>
  ddb.on(QueryCommand).resolves({ Items: logins.map((l) => ({ userCognitoId: l.id, userSocialProviderType: l.type ?? "" })) });
const infoRow = { pk: `USER#${USER}`, sk: "PROFILE#INFO", userFirstName: "Ann", userEmailAddress: "ann@x.co" };

beforeEach(() => {
  vi.clearAllMocks();
  ddb.reset();
  cognito.reset();
  ["boss", "g", "p"].forEach(forgetAdminMfa);
  signedInAs("boss", "Admins");
  ddb.on(QueryCommand).resolves({ Items: [] });
  ddb.on(GetCommand).resolves({});
  ddb.on(UpdateCommand).resolves({});
  ddb.on(BatchGetCommand).callsFake((i) => ({ Responses: { [Object.keys(i.RequestItems)[0]]: [infoRow] } }));
  cognito.on(AdminGetUserCommand).resolves(OFF);
  cognito.on(AdminGetUserCommand, { Username: "boss" }).resolves(ON);
  cognito.on(AdminSetUserMFAPreferenceCommand).resolves({});
});

describe("the admin rule (AC)", () => {
  const admin = { cognitoId: "boss", groups: ["Admins"] };

  it("remembers on for 5 minutes, looks once for several requests, and never remembers off", async () => {
    expect(await Promise.all([adminMfaOk(admin, 0), adminMfaOk(admin, 0), adminMfaOk(admin, 0)])).toEqual([true, true, true]);
    await adminMfaOk(admin, ADMIN_MFA_CACHE_MS - 1);
    expect(cognito.commandCalls(AdminGetUserCommand)).toHaveLength(1);
    cognito.on(AdminGetUserCommand, { Username: "boss" }).resolves(OFF);
    expect(await adminMfaOk(admin, ADMIN_MFA_CACHE_MS)).toBe(false);
    cognito.on(AdminGetUserCommand, { Username: "boss" }).resolves(ON);
    expect(await adminMfaOk(admin, ADMIN_MFA_CACHE_MS + 1)).toBe(true);
  });

  it("Google logins pass without a lookup; a look-alike group doesn't", async () => {
    expect(await adminMfaOk({ cognitoId: "g", groups: ["Admins", `${COGNITO_USER_POOL_ID}_Google`] })).toBe(true);
    expect(cognito.calls()).toHaveLength(0);
    expect(isFederatedLogin(["Admins", "Google", "us-east-1_other_Google"])).toBe(false);
  });
});

describe("admin routes without two-step verification (AC)", () => {
  const STORE = "01JBZ0000000000000000000BB";

  it("are refused, admin console and stores alike, and read no data", async () => {
    cognito.on(AdminGetUserCommand, { Username: "boss" }).resolves(OFF);
    for (const path of ["/admin/get-users", "/admin/get-all-stores", `/store/orders/list/${STORE}`]) {
      const res = await call("get", path);
      expect([path, res.status, res.body.code]).toEqual([path, 403, "ADMIN_MFA_REQUIRED"]);
    }
    expect(ddb.calls()).toHaveLength(0);
  });

  it("open as soon as it's on", async () => {
    cognito.on(AdminGetUserCommand, { Username: "boss" }).resolvesOnce(OFF).resolves(ON);
    person({ id: "p" });
    expect((await call("get", `/admin/user-mfa/${USER}`)).status).toBe(403);
    expect((await call("get", `/admin/user-mfa/${USER}`)).status).toBe(200);
  });

  it("a failed lookup never lets anyone in", async () => {
    cognito.on(AdminGetUserCommand, { Username: "boss" }).rejects(new Error("throttled"));
    expect((await call("get", "/admin/get-all-stores")).status).toBe(500);
    expect(ddb.calls()).toHaveLength(0);
  });

  it("merchants are never asked", async () => {
    signedInAs("p");
    const res = await call("get", `/store/orders/list/${STORE}`);
    expect(res.body.code).toBe("STORE_ACCESS_DENIED");
    expect(cognito.calls()).toHaveLength(0);
  });
});

describe("get-my-profile (AC)", () => {
  const signIn = async () => {
    ddb.on(QueryCommand).callsFake((i) =>
      i.IndexName ? { Items: [{ pk: `USER#${USER}`, sk: "PROFILE#COGNITO_DATA#boss" }] } : { Items: [{ ...infoRow }] });
    return (await call("get", "/user/get-my-profile")).body;
  };

  it("tells an admin to set it up, still signs them in, and says nothing to merchants", async () => {
    expect(await signIn()).toMatchObject({ info: { userIsAdmin: true }, adminMfaRequired: false });
    forgetAdminMfa("boss");
    cognito.on(AdminGetUserCommand, { Username: "boss" }).resolves(OFF);
    expect(await signIn()).toMatchObject({ info: { userIsAdmin: true }, adminMfaRequired: true });
    cognito.on(AdminGetUserCommand, { Username: "boss" }).rejects(new Error("down"));
    expect(await signIn()).toMatchObject({ info: { userIsAdmin: true } });
    signedInAs("p");
    expect(await signIn()).not.toHaveProperty("adminMfaRequired");
  });
});

describe("/admin/user-mfa/:userId (AC)", () => {
  it.each<[string, { id: string; type?: string }[], object, string]>([
    ["a password login with it on", [{ id: "p" }, { id: "g", type: "Google" }], ON, "on"],
    ["a password login without", [{ id: "p" }], OFF, "off"],
    ["Google only", [{ id: "g", type: "Google" }], ON, "google"],
  ])("%s", async (_n, logins, setting, state) => {
    person(...logins);
    cognito.on(AdminGetUserCommand, { Username: "p" }).resolves(setting);
    expect((await call("get", `/admin/user-mfa/${USER}`)).body).toEqual({ state });
  });

  it("reset turns off only the password login and emails them", async () => {
    person({ id: "p" }, { id: "g", type: "Google" });
    cognito.on(AdminGetUserCommand, { Username: "p" }).resolves(ON);
    const res = await call("post", `/admin/user-mfa/${USER}/reset`);
    expect([res.status, res.body]).toEqual([200, { reset: true, emailed: true }]);
    const calls = cognito.commandCalls(AdminSetUserMFAPreferenceCommand).map((c) => c.args[0].input);
    expect(calls).toEqual([{ UserPoolId: COGNITO_USER_POOL_ID, Username: "p", SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false } }]);
    expect(vi.mocked(sendEmail).mock.calls[0][2]).toBe("ann@x.co");
  });

  it("a failed email is reported, not an error; nothing to reset is a 409", async () => {
    person({ id: "p" });
    cognito.on(AdminGetUserCommand, { Username: "p" }).resolves(ON);
    vi.mocked(sendEmail).mockResolvedValueOnce(undefined as never);
    expect((await call("post", `/admin/user-mfa/${USER}/reset`)).body).toEqual({ reset: true, emailed: false });
    cognito.on(AdminGetUserCommand, { Username: "p" }).resolves(OFF);
    const res = await call("post", `/admin/user-mfa/${USER}/reset`);
    expect([res.status, res.body.code]).toEqual([409, "MFA_NOT_ON"]);
  });

  it("is for admins only and checks the id", async () => {
    expect((await call("post", "/admin/user-mfa/login:abc/reset")).status).toBe(400);
    signedInAs("p");
    expect((await call("get", `/admin/user-mfa/${USER}`)).status).toBe(403);
    expect((await call("post", `/admin/user-mfa/${USER}/reset`)).status).toBe(403);
    expect(cognito.commandCalls(AdminSetUserMFAPreferenceCommand)).toHaveLength(0);
  });
});
