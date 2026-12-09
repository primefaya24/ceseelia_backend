import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { appConstants } from "../../../../../constants";
import { DB_TABLE_NAME } from "../../../../../config";
import {
  SIGN_UP_STEPS,
  SignUpEvent,
  signUpEventAttribute,
  SignUpSource,
  SignUpSourceRow,
  SignUpViewKey,
  SignUpViewRow,
} from "../../../../core/sign-up-source";
import { queryAllInPartition } from "../../dynamo-query";
import { dynamoWriteManyItems } from "../../dynamo-batch-ops";

/* V.1: APP_SIGN_UP / USER#<userId> = where that account came from. Written once, deleted with the account. */
const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: appConstants.DEFAULT_REGION }));
const APP = "APP_SIGN_UP";
const key = (userId: string) => ({ pk: APP, sk: `${appConstants.DYNAMO_ENTITY_USER}#${userId}` });

/** False when this account already has a source (the first one is kept). */
export async function saveSignUpSource(userId: string, source: SignUpSource, now: number): Promise<boolean> {
  try {
    await client.send(
      new PutCommand({
        TableName: DB_TABLE_NAME,
        Item: { ...source, ...key(userId), userId, savedAt: now },
        ConditionExpression: "attribute_not_exists(pk)",
      })
    );
    return true;
  } catch (e) {
    if ((e as { name?: string })?.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

export async function listSignUpSources(): Promise<SignUpSourceRow[]> {
  return (await queryAllInPartition(APP)) as SignUpSourceRow[];
}

export async function deleteSignUpSource(userId: string): Promise<void> {
  await client.send(new DeleteCommand({ TableName: DB_TABLE_NAME, Key: key(userId) }));
}

/*
 * Sign-up form views and steps (owner, 2026-12-09): APP_SIGN_UP_VIEW / VIEW#<source>#<campaign> =
 * { views, started, submitted, error, codeSent, confirmed, google }. Counts per campaign only: no
 * person, IP, cookie or time of day.
 */
const VIEWS = "APP_SIGN_UP_VIEW";

export async function countSignUpView(key: SignUpViewKey, event: SignUpEvent = "opened"): Promise<void> {
  await client.send(
    new UpdateCommand({
      TableName: DB_TABLE_NAME,
      Key: { pk: VIEWS, sk: `VIEW#${encodeURIComponent(key.source)}#${encodeURIComponent(key.campaign)}` },
      UpdateExpression: "SET #source = :source, #campaign = :campaign ADD #count :one",
      ExpressionAttributeNames: { "#source": "source", "#campaign": "campaign", "#count": signUpEventAttribute(event) },
      ExpressionAttributeValues: { ":source": key.source, ":campaign": key.campaign, ":one": 1 },
    })
  );
}

/*
 * Reset (owner, 2026-12-09, Admin › Users): deletes every APP_SIGN_UP_VIEW row (form views and
 * steps) and records when, under its own key. Nothing else: the per-account sign-up sources
 * (APP_SIGN_UP, behind Sign-ups, With a store and Paying) are real accounts and stay.
 */
const RESET_KEY = { pk: "APP_SIGN_UP_VIEW_RESET", sk: "RESET" };

export async function resetSignUpViews(now: number): Promise<number> {
  const rows = await queryAllInPartition(VIEWS);
  const deletes = rows.map((r) => ({ DeleteRequest: { Key: { pk: VIEWS, sk: String(r.sk) } } }));
  if (deletes.length > 0) await dynamoWriteManyItems(DB_TABLE_NAME, deletes);
  await client.send(new PutCommand({ TableName: DB_TABLE_NAME, Item: { ...RESET_KEY, resetAt: now } }));
  return deletes.length;
}

/** When the counts were last reset, or null if never. */
export async function signUpViewsResetAt(): Promise<number | null> {
  const r = await client.send(new GetCommand({ TableName: DB_TABLE_NAME, Key: RESET_KEY }));
  return typeof r.Item?.resetAt === "number" ? r.Item.resetAt : null;
}

export async function listSignUpViews(): Promise<SignUpViewRow[]> {
  return ((await queryAllInPartition(VIEWS)) as Record<string, unknown>[]).map((r) => ({
    source: String(r.source ?? ""),
    campaign: String(r.campaign ?? ""),
    views: Number(r.views ?? 0),
    steps: Object.fromEntries(SIGN_UP_STEPS.map((s) => [s, Number(r[s] ?? 0)])),
  }));
}
