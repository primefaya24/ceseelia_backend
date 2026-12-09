import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommandInput, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { appConstants } from "../../../../../constants";
import { DB_TABLE_NAME } from "../../../../../config";
import { Offer, OFFERS_SHOWN, offerView } from "../../../../core/offers";
import { Conversation, conversationTokenMatches } from "../conversation";
import { getOrderById, orderTokenMatches } from "../order";

/*
 * A store's prices for custom orders (progress.md Stage Y):
 *   STORE#<storeId> / CONVO_OFFER#<conversationId>#<offerId>   one offer (Offer)
 * Written with the chat message that shows it (`addMessage`). An offer isn't marked paid: it points
 * at the last order made for it, and that order's own status says so.
 */
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: appConstants.DEFAULT_REGION }));
const TABLE = DB_TABLE_NAME;
type TxItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

const prefix = (conversationId: string) => `CONVO_OFFER#${conversationId}#`;
const key = (o: Pick<Offer, "storeId" | "conversationId" | "offerId">) => ({
  pk: `${appConstants.DYNAMO_ENTITY_STORE}#${o.storeId}`,
  sk: `${prefix(o.conversationId)}${o.offerId}`,
});
const fromRow = ({ pk: _pk, sk: _sk, ...o }: Record<string, unknown>) => o as unknown as Offer;

export const offerPut = (o: Offer): TxItem => ({ Put: { TableName: TABLE, Item: { ...key(o), ...o }, ConditionExpression: "attribute_not_exists(pk)" } });

export async function getOffer(storeId: string, conversationId: string, offerId: string): Promise<Offer | null> {
  const r = await ddb.send(new GetCommand({ TableName: TABLE, Key: key({ storeId, conversationId, offerId }), ConsistentRead: true }));
  return r.Item ? fromRow(r.Item) : null;
}

/** The conversation's newest offers. */
export async function listOffers(storeId: string, conversationId: string): Promise<Offer[]> {
  const r = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `${appConstants.DYNAMO_ENTITY_STORE}#${storeId}`, ":prefix": prefix(conversationId) },
      ScanIndexForward: false,
      Limit: OFFERS_SHOWN,
    })
  );
  return (r.Items ?? []).map(fromRow);
}

export async function offerViews(storeId: string, conversationId: string, now = Date.now()) {
  const offers = await listOffers(storeId, conversationId);
  return Promise.all(offers.map(async (o) => offerView(o, o.orderId ? await getOrderById(o.orderId) : null, now)));
}

/** Does this token open the inquiry? Its own, or that of an order paid from it (the order page shows this chat). */
export async function opensInquiry(c: Conversation, token: string): Promise<boolean> {
  if (conversationTokenMatches(c, token)) return true;
  if (!c.hasOffers || !token) return false;
  for (const { orderId } of await listOffers(c.storeId, c.conversationId)) {
    const order = orderId ? await getOrderById(orderId) : null;
    if (order && typeof order.storeOrderPaidAt === "number" && orderTokenMatches(order, token)) return true;
  }
  return false;
}

/* Nothing happened to the offer since it was read: still open, and no other order was made for it. */
function unchanged(o: Offer) {
  return {
    ConditionExpression: `#st = :open AND ${o.orderId ? "orderId = :seen" : "attribute_not_exists(orderId)"}`,
    ExpressionAttributeNames: { "#st": "status" },
    ExpressionAttributeValues: { ":open": "OPEN", ...(o.orderId ? { ":seen": o.orderId } : {}) },
  };
}

/** In the new order's own transaction, so two checkouts can't both take one offer. */
export function claimOfferItem(o: Offer, orderId: string): TxItem {
  const c = unchanged(o);
  return {
    Update: {
      TableName: TABLE,
      Key: key(o),
      UpdateExpression: "SET orderId = :order",
      ...c,
      ExpressionAttributeValues: { ...c.ExpressionAttributeValues, ":order": orderId },
    },
  };
}

/** False when it changed meanwhile (withdrawn already, or a shopper just started paying). */
export async function withdrawOffer(o: Offer): Promise<boolean> {
  const c = unchanged(o);
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key(o),
        UpdateExpression: "SET #st = :withdrawn",
        ...c,
        ExpressionAttributeValues: { ...c.ExpressionAttributeValues, ":withdrawn": "WITHDRAWN" },
      })
    );
    return true;
  } catch (e) {
    if ((e as { name?: string }).name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}
