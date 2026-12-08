import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { appConstants } from "../../../../../constants";
import { DB_TABLE_NAME } from "../../../../../config";
import { queryAllWithPrefix } from "../../dynamo-query";

/*
 * Who created a store and who its admins were, kept after they leave it (W.2, owner 2026-12-08:
 * tax audits and KYC questions). Two rows, written together:
 *   STORE#<storeId> / OWNER_RECORD#<userId>   the record (StoreOwnerRecord)
 *   USER#<userId>   / PAST_STORE#<storeId>    { storeId }: finds it when the account is deleted
 * Written when a store ADMIN (or the creator, in any role) is removed from a store or deletes
 * their account. Deleting an account keeps the records of stores with paid orders and deletes
 * the others (the Privacy Policy says so). A store with paid orders can't be deleted.
 */
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: appConstants.DEFAULT_REGION }));
const TABLE = DB_TABLE_NAME;
export const OWNER_RECORD = "OWNER_RECORD";
export const PAST_STORE = "PAST_STORE";
const storePk = (storeId: string) => `${appConstants.DYNAMO_ENTITY_STORE}#${storeId}`;
const userPk = (userId: string) => `${appConstants.DYNAMO_ENTITY_USER}#${userId}`;
export const ownerRecordKey = (storeId: string, userId: string) => ({ pk: storePk(storeId), sk: `${OWNER_RECORD}#${userId}` });
export const pastStoreKey = (userId: string, storeId: string) => ({ pk: userPk(userId), sk: `${PAST_STORE}#${storeId}` });

export interface StoreOwnerRecord {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdStore: boolean;
  /** When they joined the store, and when their account was made (ms; null = not known). */
  memberSince: number | null;
  accountCreatedAt: number | null;
  /** When they left the store (ms). */
  leftAt: number;
}

const numberOrNull = (v: unknown) => (typeof v === "number" ? v : null);

/* Keep a record of this member before they leave. False when there's nothing to keep (not a member, or neither an ADMIN nor the creator). */
export async function keepOwnerRecord(storeId: string, userId: string, now = Date.now()): Promise<boolean> {
  const get = (Key: { pk: string; sk: string }) => ddb.send(new GetCommand({ TableName: TABLE, Key, ConsistentRead: true }));
  const [member, settings, info] = await Promise.all([
    get({ pk: storePk(storeId), sk: `${appConstants.DYNAMO_ENTITY_MEMBER}#${userId}` }),
    get({ pk: storePk(storeId), sk: appConstants.DYNAMO_ENTITY_SETTINGS }),
    get({ pk: userPk(userId), sk: `${appConstants.DYNAMO_ENTITY_PROFILE}#${appConstants.DYNAMO_ENTITY_INFO}` }),
  ]);
  if (!member.Item) return false;
  const role = String(member.Item.storeMemberPermission ?? "");
  const createdStore = settings.Item?.lifecycle?.createdByUserId === userId;
  if (role !== "ADMIN" && !createdStore) return false;
  const record: StoreOwnerRecord = {
    userId,
    name: [info.Item?.userFirstName, info.Item?.userLastName].map((s) => String(s ?? "").trim()).filter(Boolean).join(" "),
    email: String(info.Item?.userEmailAddress ?? ""),
    role,
    createdStore,
    memberSince: numberOrNull(member.Item.storeMemberCreatedAt),
    accountCreatedAt: numberOrNull(info.Item?.userCreatedAt),
    leftAt: now,
  };
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: TABLE, Item: { ...ownerRecordKey(storeId, userId), ...record } } },
        { Put: { TableName: TABLE, Item: { ...pastStoreKey(userId, storeId), storeId } } },
      ],
    })
  );
  return true;
}

export async function listOwnerRecords(storeId: string): Promise<StoreOwnerRecord[]> {
  const rows = await queryAllWithPrefix(storePk(storeId), `${OWNER_RECORD}#`, TABLE);
  return rows.map(({ pk: _pk, sk: _sk, ...r }) => r as StoreOwnerRecord).sort((a, b) => b.leftAt - a.leftAt);
}

/* Stores this user left that still hold a record of them. */
export async function pastStoreIds(userId: string): Promise<string[]> {
  return (await queryAllWithPrefix(userPk(userId), `${PAST_STORE}#`, TABLE)).map((r) => String(r.storeId));
}

export async function deleteOwnerRecord(storeId: string, userId: string): Promise<void> {
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        { Delete: { TableName: TABLE, Key: ownerRecordKey(storeId, userId) } },
        { Delete: { TableName: TABLE, Key: pastStoreKey(userId, storeId) } },
      ],
    })
  );
}
