import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

vi.mock("../layers/aws/cognito", () => ({ verifyCognitoAccessToken: vi.fn() }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/user", async (orig) => ({
  ...(await orig<object>()),
  fetchUserUUID: vi.fn(async () => "USER1"),
  getMyProfile: vi.fn(),
}));

import { verifyCognitoAccessToken } from "../layers/aws/cognito";
import { getMyProfile } from "../layers/aws/dynamodb/dynamo-entities/user";
import { cleanSignUpSource, computeSignUpSources, noSteps } from "../layers/core/sign-up-source";
import { createApp } from "../app";
import { signUpViewLimit } from "../api/v1/user/sign-up-view";

const ddb = mockClient(DynamoDBDocumentClient);
const app = createApp();
const post = (body: object) =>
  request(app).post("/api/v1/user/sign-up-source").set("Host", "localhost").set("Authorization", "Bearer good").send(body);
const age = (ms: number) => vi.mocked(getMyProfile).mockResolvedValue({ info: { userCreatedAt: Date.now() - ms } });

beforeEach(() => {
  ddb.reset();
  ddb.on(PutCommand).resolves({});
  ddb.on(UpdateCommand).resolves({});
  signUpViewLimit.reset();
  vi.mocked(verifyCognitoAccessToken).mockResolvedValue({ sub: "cognito-1", "cognito:groups": [] });
  age(60_000);
});

describe("sign-up source (V.1)", () => {
  it("keeps known fields only: no click ids, no keys from the body", () => {
    expect(cleanSignUpSource({ source: " Facebook\n", campaign: "x".repeat(300), gclid: "G1", pk: "EVIL", ref: "  ", term: 3 })).toEqual({
      source: "facebook",
      campaign: "x".repeat(100),
    });
  });

  it("saves once for a new account", async () => {
    expect((await post({ source: "google", gclid: "G1", userId: "OTHER" })).body).toEqual({ saved: true });
    const input = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(input.Item).toEqual({ pk: "APP_SIGN_UP", sk: "USER#USER1", userId: "USER1", source: "google", savedAt: expect.any(Number) });
    expect(input.ConditionExpression).toBe("attribute_not_exists(pk)");
    ddb.on(PutCommand).rejects(Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" }));
    expect((await post({ source: "other" })).body).toEqual({ saved: false });
  });

  it("an empty body counts as no campaign; an old account and bad types write nothing", async () => {
    expect((await post({})).body).toEqual({ saved: true });
    ddb.resetHistory();
    age(8 * 24 * 3600_000);
    expect((await post({ source: "google" })).body).toEqual({ saved: false });
    expect((await post({ source: 5 })).status).toBe(400);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("counts sign-ups, stores and paying people per source and campaign", () => {
    const rows = [
      { userId: "A", source: "google", campaign: "launch" },
      { userId: "B", source: "google", campaign: "launch" },
      { userId: "C" },
      { userId: "D" },
      { userId: "E" },
      { userId: "F", ref: "friend" },
    ];
    expect(computeSignUpSources(rows, new Set(["A", "B", "C"]), new Set(["A"]))).toEqual([
      { source: "google", campaign: "launch", views: 0, steps: noSteps(), signUps: 2, withStore: 2, paying: 1 },
      { source: "", campaign: "", views: 0, steps: noSteps(), signUps: 3, withStore: 1, paying: 0 },
      { source: "friend", campaign: "", views: 0, steps: noSteps(), signUps: 1, withStore: 0, paying: 0 },
    ]);
  });

  it("adds form views, also for a campaign with no sign-ups", () => {
    const rows = [{ userId: "A", source: "facebook", campaign: "calgary" }];
    const views = [
      { source: "facebook", campaign: "calgary", views: 9 },
      { source: "google", campaign: "", views: 4 },
    ];
    expect(computeSignUpSources(rows, new Set(), new Set(), views)).toEqual([
      { source: "facebook", campaign: "calgary", views: 9, steps: noSteps(), signUps: 1, withStore: 0, paying: 0 },
      { source: "google", campaign: "", views: 4, steps: noSteps(), signUps: 0, withStore: 0, paying: 0 },
    ]);
  });
});

describe("sign-up form views", () => {
  const view = (body: object) => request(app).post("/api/v1/user/sign-up-view").set("Host", "localhost").send(body);

  it("counts one view per source and campaign, without signing in and without keeping who", async () => {
    const res = await view({ source: "Facebook", medium: "paid", campaign: "Calgary", fbclid: "X1" });
    expect(res.status).toBe(204);
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.Key).toEqual({ pk: "APP_SIGN_UP_VIEW", sk: "VIEW#facebook#calgary" });
    expect(input.ExpressionAttributeValues).toEqual({ ":source": "facebook", ":campaign": "calgary", ":one": 1 });
    expect(JSON.stringify(input)).not.toMatch(/X1|paid/);
  });

  it("no campaign is its own row; # in a name can't break the key", async () => {
    await view({});
    await view({ ref: "a#b" });
    const keys = ddb.commandCalls(UpdateCommand).map((c) => c.args[0].input.Key?.sk);
    expect(keys).toEqual(["VIEW##", "VIEW#a%23b#"]);
  });

  it("stops counting after 30 an hour from one IP, still answering 204; bad types are refused", async () => {
    for (let i = 0; i < 32; i++) expect((await view({ source: "x" })).status).toBe(204);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(30);
    expect((await view({ source: 5 })).status).toBe(400);
  });

  it("a database error is logged, not shown", async () => {
    ddb.on(UpdateCommand).rejects(new Error("down"));
    expect((await view({ source: "x" })).status).toBe(204);
  });
});

describe("sign-up steps", () => {
  const step = (body: object) => request(app).post("/api/v1/user/sign-up-view").set("Host", "localhost").send(body);

  it("each step adds to its own counter on the campaign's row; opened stays views", async () => {
    for (const st of ["opened", "started", "submitted", "error", "codeSent", "confirmed", "google"]) {
      expect((await step({ step: st, source: "facebook", campaign: "calgary" })).status).toBe(204);
    }
    const calls = ddb.commandCalls(UpdateCommand).map((c) => c.args[0].input);
    expect(new Set(calls.map((i) => i.Key?.sk))).toEqual(new Set(["VIEW#facebook#calgary"]));
    expect(calls.map((i) => i.ExpressionAttributeNames?.["#count"])).toEqual(["views", "started", "submitted", "error", "codeSent", "confirmed", "google"]);
  });

  it("an unknown step is refused and counts nothing", async () => {
    expect((await step({ step: "views" })).status).toBe(400);
    expect((await step({ step: 3 })).status).toBe(400);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("the report adds steps per campaign", () => {
    const views = [
      { source: "facebook", campaign: "calgary", views: 9, steps: { started: 5, submitted: 3, error: 2, codeSent: 1, confirmed: 1, google: 2 } },
      { source: "facebook", campaign: "calgary", views: 1, steps: { started: 1 } },
    ];
    const [row] = computeSignUpSources([], new Set(), new Set(), views);
    expect(row.views).toBe(10);
    expect(row.steps).toEqual({ started: 6, submitted: 3, error: 2, codeSent: 1, confirmed: 1, google: 2 });
  });
});
