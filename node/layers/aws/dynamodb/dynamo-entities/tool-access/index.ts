// Who can use which tool, and each person's own saved numbers (Stage AB).
//
// Access, two rows written and deleted together:
//   TOOL#<toolId>  / USER#<userId>    { toolId, userId, toolSharedAt }   lists a tool's people
//   USER#<userId>  / TOOL#<toolId>    { toolId, toolSharedAt }           lists a person's tools
// Invites for an email with no account yet, also two rows:
//   TOOL#<toolId>          / INVITE#<email>   { toolId, toolInviteEmail, toolSharedAt }
//   TOOL_INVITE#<email>    / TOOL#<toolId>    { toolId, toolSharedAt }
// (not under INVITE#<email>: claimStoreInvites treats every row there as a store invite).
// Saved numbers, one row per person and tool. Kept when access is removed, so sharing again brings
// them back; they go with the account, like every USER# row:
//   USER#<userId>  / TOOL_DATA#<toolId>  { toolData (JSON text), toolDataRev, toolDataUpdatedAt }
// Nobody but that person can read them: there is no admin route for it.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { appConstants } from "../../../../../constants";
import { DB_TABLE_NAME } from "../../../../../config";
import { isToolId } from "../../../../tools/registry";
import { dynamGetManyItems } from "../../dynamo-batch-ops";
import { queryAllWithPrefix } from "../../dynamo-query";
import { normalizeEmail } from "../membership";

const dynamoDbDocumentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: appConstants.DEFAULT_REGION }));
const TABLE = DB_TABLE_NAME;

const USER = `${appConstants.DYNAMO_ENTITY_USER}#`;
const TOOL = "TOOL#";
const INVITE = `${appConstants.DYNAMO_ENTITY_INVITE}#`;
const TOOL_INVITE = "TOOL_INVITE#";
const TOOL_DATA = "TOOL_DATA#";

export interface ToolPerson {
  userId: string;
  name: string;
  email: string;
  sharedAt: number;
}
export interface ToolInvite {
  email: string;
  sharedAt: number;
}
export interface ToolData {
  data: unknown;
  /** Goes up by one with every save; 0 = nothing saved yet. */
  rev: number;
  updatedAt: number | null;
}

export class ToolAccessError extends Error {
  constructor(readonly reason: "ALREADY_SHARED" | "NOT_SHARED" | "NOT_INVITED" | "DATA_CHANGED", message: string) {
    super(message);
    this.name = "ToolAccessError";
  }
}

const conditionFailed = (e: unknown): boolean => {
  const err = e as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return (
    err?.name === "ConditionalCheckFailedException" ||
    (err?.name === "TransactionCanceledException" &&
      (err.CancellationReasons ?? []).some((r) => r?.Code === "ConditionalCheckFailed"))
  );
};
const transact = (TransactItems: any[]) => dynamoDbDocumentClient.send(new TransactWriteCommand({ TransactItems }));

const accessPuts = (toolId: string, userId: string, now: number, mustBeNew: boolean) => [
  {
    Put: {
      TableName: TABLE,
      Item: { pk: TOOL + toolId, sk: USER + userId, toolId, userId, toolSharedAt: now },
      ...(mustBeNew ? { ConditionExpression: "attribute_not_exists(pk)" } : {}),
    },
  },
  { Put: { TableName: TABLE, Item: { pk: USER + userId, sk: TOOL + toolId, toolId, toolSharedAt: now } } },
];
const inviteDeletes = (toolId: string, email: string, mustExist: boolean) => [
  {
    Delete: {
      TableName: TABLE,
      Key: { pk: TOOL + toolId, sk: INVITE + email },
      ...(mustExist ? { ConditionExpression: "attribute_exists(pk)" } : {}),
    },
  },
  { Delete: { TableName: TABLE, Key: { pk: TOOL_INVITE + email, sk: TOOL + toolId } } },
];

/* ---- sharing ---- */

/* Give an account the tool; a leftover invite for its email goes. Throws ALREADY_SHARED. */
export async function shareTool(toolId: string, userId: string, rawEmail: string, now = Date.now()): Promise<void> {
  try {
    await transact([...accessPuts(toolId, userId, now, true), ...inviteDeletes(toolId, normalizeEmail(rawEmail), false)]);
  } catch (e) {
    if (conditionFailed(e)) throw new ToolAccessError("ALREADY_SHARED", "This person already has the tool");
    throw e;
  }
}

/* Take the tool away. Their saved numbers stay for if it's shared again. Throws NOT_SHARED. */
export async function unshareTool(toolId: string, userId: string): Promise<void> {
  try {
    await transact([
      { Delete: { TableName: TABLE, Key: { pk: TOOL + toolId, sk: USER + userId }, ConditionExpression: "attribute_exists(pk)" } },
      { Delete: { TableName: TABLE, Key: { pk: USER + userId, sk: TOOL + toolId } } },
    ]);
  } catch (e) {
    if (conditionFailed(e)) throw new ToolAccessError("NOT_SHARED", "This person doesn't have the tool");
    throw e;
  }
}

/* Invite an email with no account. Inviting it again just renews the date, so it can be resent. */
export async function inviteToTool(toolId: string, rawEmail: string, now = Date.now()): Promise<void> {
  const email = normalizeEmail(rawEmail);
  await transact([
    { Put: { TableName: TABLE, Item: { pk: TOOL + toolId, sk: INVITE + email, toolId, toolInviteEmail: email, toolSharedAt: now } } },
    { Put: { TableName: TABLE, Item: { pk: TOOL_INVITE + email, sk: TOOL + toolId, toolId, toolSharedAt: now } } },
  ]);
}

export async function cancelToolInvite(toolId: string, rawEmail: string): Promise<void> {
  try {
    await transact(inviteDeletes(toolId, normalizeEmail(rawEmail), true));
  } catch (e) {
    if (conditionFailed(e)) throw new ToolAccessError("NOT_INVITED", "No pending invite for this email");
    throw e;
  }
}

/*
 * Turn an email's invites into access (from get-my-profile; the email must be the account's
 * verified one, never from a request). An invite cancelled at the same moment is skipped.
 */
export async function claimToolInvites(userId: string, rawEmail: string, now = Date.now()): Promise<void> {
  const email = normalizeEmail(rawEmail ?? "");
  if (!email) return;
  for (const invite of await queryAllWithPrefix(TOOL_INVITE + email, TOOL, TABLE)) {
    try {
      await transact([...inviteDeletes(invite.toolId, email, true), ...accessPuts(invite.toolId, userId, now, false)]);
    } catch (e) {
      if (!conditionFailed(e)) throw e;
    }
  }
}

/* ---- reading ---- */

/* The tools an account has, oldest first. Tools that no longer exist are left out. */
export async function listUserToolIds(userId: string): Promise<string[]> {
  const rows = await queryAllWithPrefix(USER + userId, TOOL, TABLE);
  return rows
    .filter((r) => isToolId(r.toolId))
    .sort((a, b) => a.toolSharedAt - b.toolSharedAt)
    .map((r) => String(r.toolId));
}

export async function hasTool(userId: string, toolId: string): Promise<boolean> {
  const res = await dynamoDbDocumentClient.send(
    new GetCommand({ TableName: TABLE, Key: { pk: USER + userId, sk: TOOL + toolId }, ConsistentRead: true })
  );
  return !!res.Item;
}

/* Everyone with the tool and every open invite, newest first. */
export async function listToolAccess(toolId: string): Promise<{ people: ToolPerson[]; invites: ToolInvite[] }> {
  const [users, invites] = await Promise.all([
    queryAllWithPrefix(TOOL + toolId, USER, TABLE),
    queryAllWithPrefix(TOOL + toolId, INVITE, TABLE),
  ]);
  const info = `${appConstants.DYNAMO_ENTITY_PROFILE}#${appConstants.DYNAMO_ENTITY_INFO}`;
  const profiles = users.length ? await dynamGetManyItems(TABLE, users.map((r) => ({ pk: USER + r.userId, sk: info }))) : [];
  const byPk = new Map(profiles.map((p: any) => [p.pk as string, p]));
  return {
    people: users
      .map((r) => {
        const p: Record<string, any> = byPk.get(USER + r.userId) ?? {};
        return {
          userId: String(r.userId),
          name: [p.userFirstName, p.userLastName].map((s) => String(s ?? "").trim()).filter(Boolean).join(" "),
          email: String(p.userEmailAddress ?? ""),
          sharedAt: Number(r.toolSharedAt),
        };
      })
      .sort((a, b) => b.sharedAt - a.sharedAt),
    invites: invites
      .map((r) => ({ email: String(r.toolInviteEmail), sharedAt: Number(r.toolSharedAt) }))
      .sort((a, b) => b.sharedAt - a.sharedAt),
  };
}

/* ---- saved numbers ---- */

export async function getToolData(userId: string, toolId: string): Promise<ToolData> {
  const { Item } = await dynamoDbDocumentClient.send(
    new GetCommand({ TableName: TABLE, Key: { pk: USER + userId, sk: TOOL_DATA + toolId }, ConsistentRead: true })
  );
  if (!Item) return { data: null, rev: 0, updatedAt: null };
  return { data: JSON.parse(Item.toolData), rev: Item.toolDataRev, updatedAt: Item.toolDataUpdatedAt };
}

/*
 * Save over the version the caller last saw (`rev`; 0 = nothing yet). Throws DATA_CHANGED when
 * another tab or device saved since, so neither silently wins. Returns the new rev.
 */
export async function saveToolData(userId: string, toolId: string, json: string, rev: number, now = Date.now()): Promise<number> {
  try {
    await dynamoDbDocumentClient.send(
      new PutCommand({
        TableName: TABLE,
        Item: { pk: USER + userId, sk: TOOL_DATA + toolId, toolId, toolData: json, toolDataRev: rev + 1, toolDataUpdatedAt: now },
        ...(rev === 0
          ? { ConditionExpression: "attribute_not_exists(pk)" }
          : { ConditionExpression: "toolDataRev = :rev", ExpressionAttributeValues: { ":rev": rev } }),
      })
    );
  } catch (e) {
    if (conditionFailed(e)) throw new ToolAccessError("DATA_CHANGED", "These numbers were changed somewhere else.");
    throw e;
  }
  return rev + 1;
}

/* Account deletion: the tools' own lists of people. The USER# rows go with deleteUserRows. */
export async function removeUserFromTools(userId: string): Promise<void> {
  for (const r of await queryAllWithPrefix(USER + userId, TOOL, TABLE)) {
    await unshareTool(String(r.toolId), userId).catch((e) => {
      if (!(e instanceof ToolAccessError)) throw e;
    });
  }
}
