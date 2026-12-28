import { randomBytes, timingSafeEqual } from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { appConstants } from "../../../../../constants";
import { DB_TABLE_NAME } from "../../../../../config";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: appConstants.DEFAULT_REGION }));
const TABLE = DB_TABLE_NAME;

/*
 * Stage AD: the private link that opens a store that isn't live yet, as shoppers will see it.
 *   `STORE#<id> / PREVIEW_LINK` { token, createdAt, expiresAt, ttl }   one per store
 * The token is kept as it is (not hashed) so members get the same link again until it ends; all it
 * opens is a look at the store. A new one replaces it, which ends the old link at once.
 */
export const PREVIEW_LINK_MS = 24 * 60 * 60_000;

export interface PreviewLink {
  token: string;
  expiresAt: number;
}

const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const storePk = (storeId: string) => `${appConstants.DYNAMO_ENTITY_STORE}#${storeId}`;
const linkKey = (storeId: string) => ({ pk: storePk(storeId), sk: "PREVIEW_LINK" });

/** The store's link while it works, else null. */
export async function getPreviewLink(storeId: string, now: number): Promise<PreviewLink | null> {
  const row = (await ddb.send(new GetCommand({ TableName: TABLE, Key: linkKey(storeId) }))).Item;
  if (!row || typeof row.token !== "string" || !(Number(row.expiresAt) > now)) return null;
  return { token: row.token, expiresAt: Number(row.expiresAt) };
}

/** When this token's link ends (ms), or null when it opens nothing (wrong, replaced or ended). */
export async function previewTokenExpiry(storeId: string, token: string, now: number): Promise<number | null> {
  if (!TOKEN.test(token)) return null;
  const link = await getPreviewLink(storeId, now);
  if (!link || link.token.length !== token.length) return null;
  return timingSafeEqual(Buffer.from(link.token), Buffer.from(token)) ? link.expiresAt : null;
}

/**
 * The link that works now, or a new one for 24 hours; `renew` always makes a new one. Two requests
 * at once get the same link. Throws TransactionCanceledException when the store is gone.
 */
export async function openPreviewLink(storeId: string, now: number, renew = false): Promise<PreviewLink> {
  const current = renew ? null : await getPreviewLink(storeId, now);
  if (current) return current;
  const link = { token: randomBytes(24).toString("base64url"), expiresAt: now + PREVIEW_LINK_MS };
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: { pk: storePk(storeId), sk: appConstants.DYNAMO_ENTITY_SETTINGS },
              ConditionExpression: "attribute_exists(pk)",
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: { ...linkKey(storeId), ...link, createdAt: now, ttl: Math.ceil(link.expiresAt / 1000) },
              ...(renew
                ? {}
                : { ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now", ExpressionAttributeValues: { ":now": now } }),
            },
          },
        ],
      })
    );
    return link;
  } catch (e) {
    const other = renew ? null : await getPreviewLink(storeId, now);
    if (other) return other; // made by a request at the same moment
    throw e;
  }
}
