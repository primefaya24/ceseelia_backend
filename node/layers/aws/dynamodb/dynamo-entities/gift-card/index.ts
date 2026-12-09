import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  TransactWriteCommandInput,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import * as ULID from "ulid";
import { appConstants } from "../../../../../constants";
import { DB_TABLE_NAME } from "../../../../../config";
import {
  GIFT_CARD_ISSUE_MONTH_MINOR,
  GiftCard,
  GiftCardLog,
  hashGiftCode,
  newGiftCode,
  normalizeGiftCode,
} from "../../../../core/gift-cards";

/*
 * Gift cards (progress.md Stage X):
 *   STORE#<storeId> / GIFTCARD#<cardId>            the card (GiftCard), balance included
 *   STORE#<storeId> / GIFTCARD_CODE#<sha256>       { giftCardId }: how a code finds its card
 *   STORE#<storeId> / GIFTCARD_LOG#<cardId>#<id>   one line per change (GiftCardLog)
 *   STORE#<storeId> / GIFTCARD_ISSUED#<yyyy-mm>    { minor } issued by hand that month (UTC)
 *   APP_GIFTCARD_PENDING / <createdAt>#<cardId>    being bought, for the sweeper
 *   APP_GIFTCARD_DUE / <deliverAt>#<cardId>        to email, for the sweeper
 * The balance only changes together with its log line, and never goes below 0.
 */
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: appConstants.DEFAULT_REGION }));
const TABLE = DB_TABLE_NAME;
type TxItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

const storePk = (storeId: string) => `${appConstants.DYNAMO_ENTITY_STORE}#${storeId}`;
export const giftCardKey = (storeId: string, cardId: string) => ({ pk: storePk(storeId), sk: `GIFTCARD#${cardId}` });
const codeKey = (storeId: string, hash: string) => ({ pk: storePk(storeId), sk: `GIFTCARD_CODE#${hash}` });
const logKey = (storeId: string, cardId: string, id: string) => ({ pk: storePk(storeId), sk: `GIFTCARD_LOG#${cardId}#${id}` });
const monthKey = (storeId: string, now: number) => ({ pk: storePk(storeId), sk: `GIFTCARD_ISSUED#${new Date(now).toISOString().slice(0, 7)}` });
const PENDING_PK = "APP_GIFTCARD_PENDING";
const DUE_PK = "APP_GIFTCARD_DUE";
const pendingKey = (c: GiftCard) => ({ pk: PENDING_PK, sk: `${c.createdAt}#${c.giftCardId}` });
const dueKey = (c: GiftCard) => ({ pk: DUE_PK, sk: `${c.deliverAt}#${c.giftCardId}` });

const isConflict = (e: unknown) => {
  const name = (e as { name?: string })?.name;
  return name === "ConditionalCheckFailedException" || name === "TransactionCanceledException";
};
/** True when written, false when a condition refused it. */
async function write(items: TxItem[]): Promise<boolean> {
  for (let i = 0; ; i++) {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (e) {
      const codes = ((e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []).map((r) => r?.Code);
      // Two changes to one card at the same moment: not a refusal, try again.
      if (codes.includes("TransactionConflict") && !codes.includes("ConditionalCheckFailed") && i < 4) {
        await new Promise((r) => setTimeout(r, 30 * (i + 1)));
        continue;
      }
      if (isConflict(e) && codes.includes("ConditionalCheckFailed")) return false;
      throw e;
    }
  }
}

const logItem = (storeId: string, log: GiftCardLog): TxItem => ({
  Put: { TableName: TABLE, Item: { ...logKey(storeId, log.giftCardId, log.id), ...log }, ConditionExpression: "attribute_not_exists(pk)" },
});
const line = (c: Pick<GiftCard, "giftCardId">, kind: GiftCardLog["kind"], amountMinor: number, now: number, more: Partial<GiftCardLog> = {}): GiftCardLog => ({
  id: ULID.ulid(now),
  giftCardId: c.giftCardId,
  kind,
  amountMinor,
  at: now,
  ...more,
});

const strip = (row: Record<string, unknown> | undefined): GiftCard | null => {
  if (!row) return null;
  const { pk: _pk, sk: _sk, ...card } = row;
  return card as unknown as GiftCard;
};

export async function getGiftCard(storeId: string, cardId: string): Promise<GiftCard | null> {
  return strip((await ddb.send(new GetCommand({ TableName: TABLE, Key: giftCardKey(storeId, cardId), ConsistentRead: true })))?.Item);
}

export async function findGiftCardByCode(storeId: string, typed: unknown): Promise<GiftCard | null> {
  const code = normalizeGiftCode(typed);
  if (!code) return null;
  const hash = hashGiftCode(storeId, code);
  const row = (await ddb.send(new GetCommand({ TableName: TABLE, Key: codeKey(storeId, hash), ConsistentRead: true })))?.Item;
  if (typeof row?.giftCardId !== "string") return null;
  const card = await getGiftCard(storeId, row.giftCardId);
  return card && card.codeHash === hash ? card : null;
}

async function queryAll(pk: string, prefix: string, extra: object = {}): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
        ConsistentRead: true,
        ...extra,
        ...(start ? { ExclusiveStartKey: start } : {}),
      })
    );
    out.push(...(res?.Items ?? []).filter((i) => String(i.sk).startsWith(prefix)));
    start = res?.LastEvaluatedKey;
  } while (start);
  return out;
}

/** Every card of the store, newest first (the ones still being bought too). */
export async function listGiftCards(storeId: string): Promise<GiftCard[]> {
  const rows = await queryAll(storePk(storeId), "GIFTCARD#");
  return rows.map((r) => strip(r)!).sort((a, b) => b.createdAt - a.createdAt);
}

export async function listGiftCardLog(storeId: string, cardId: string): Promise<GiftCardLog[]> {
  const rows = await queryAll(storePk(storeId), `GIFTCARD_LOG#${cardId}#`);
  return rows.map(({ pk: _pk, sk: _sk, ...log }) => log as unknown as GiftCardLog).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

export async function issuedThisMonthMinor(storeId: string, now: number): Promise<number> {
  return Number((await ddb.send(new GetCommand({ TableName: TABLE, Key: monthKey(storeId, now) })))?.Item?.minor ?? 0);
}

/* ---------------- Buying and issuing ---------------- */

export async function createPendingGiftCard(card: GiftCard): Promise<void> {
  const ok = await write([
    { Put: { TableName: TABLE, Item: { ...giftCardKey(card.storeId, card.giftCardId), ...card }, ConditionExpression: "attribute_not_exists(pk)" } },
    { Put: { TableName: TABLE, Item: { ...pendingKey(card), storeId: card.storeId, giftCardId: card.giftCardId } } },
  ]);
  if (!ok) throw new Error(`Gift card ${card.giftCardId} exists`);
}

const dueItem = (card: GiftCard): TxItem => ({
  Put: { TableName: TABLE, Item: { ...dueKey(card), storeId: card.storeId, giftCardId: card.giftCardId, tries: 0, claimedAt: 0 } },
});

/** Paid: PENDING → ACTIVE, once (false for a repeated event). It's then due to be emailed. */
export async function activateGiftCard(card: GiftCard, paymentIntentId: string, now: number): Promise<boolean> {
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :active, balanceMinor = :start, stripe.paymentIntentId = :pi, paidAt = :now, updatedAt = :now",
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":active": "ACTIVE", ":pending": "PENDING", ":start": card.startMinor, ":pi": paymentIntentId, ":now": now },
      },
    },
    logItem(card.storeId, line(card, "SOLD", card.startMinor, now)),
    dueItem(card),
  ]);
}

/** Never paid: the record goes. */
export async function deletePendingGiftCard(card: GiftCard): Promise<void> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":pending": "PENDING" },
      })
    );
  } catch (e) {
    if (!isConflict(e)) throw e;
  }
}

/** Made by hand. False when it would pass the month's limit. */
export async function issueGiftCard(card: GiftCard, now: number): Promise<boolean> {
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: monthKey(card.storeId, now),
        UpdateExpression: "ADD minor :a",
        ConditionExpression: "attribute_not_exists(minor) OR minor <= :room",
        ExpressionAttributeValues: { ":a": card.startMinor, ":room": GIFT_CARD_ISSUE_MONTH_MINOR - card.startMinor },
      },
    },
    { Put: { TableName: TABLE, Item: { ...giftCardKey(card.storeId, card.giftCardId), ...card }, ConditionExpression: "attribute_not_exists(pk)" } },
    logItem(card.storeId, line(card, "ISSUED", card.startMinor, now, { by: card.issuedBy })),
    dueItem(card),
  ]);
}

/* ---------------- Emailing: a new code each time ---------------- */

/** A fresh code for the card; the one before stops working. Null when the card changed meanwhile. */
export async function rotateGiftCode(card: GiftCard, now: number): Promise<string | null> {
  const code = newGiftCode();
  const hash = hashGiftCode(card.storeId, code);
  const ok = await write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET codeHash = :hash, last4 = :last4, updatedAt = :now",
        ConditionExpression: card.codeHash ? "codeHash = :old" : "attribute_exists(pk) AND attribute_not_exists(codeHash)",
        ExpressionAttributeValues: { ":hash": hash, ":last4": code.slice(-4), ":now": now, ...(card.codeHash ? { ":old": card.codeHash } : {}) },
      },
    },
    { Put: { TableName: TABLE, Item: { ...codeKey(card.storeId, hash), giftCardId: card.giftCardId }, ConditionExpression: "attribute_not_exists(pk)" } },
    ...(card.codeHash ? [{ Delete: { TableName: TABLE, Key: codeKey(card.storeId, card.codeHash) } }] : []),
  ]);
  return ok ? code : null;
}

export async function markGiftCardSent(card: GiftCard, now: number, by?: string): Promise<void> {
  await write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET sentAt = :now, updatedAt = :now",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":now": now },
      },
    },
    logItem(card.storeId, line(card, "SENT", 0, now, by ? { by } : {})),
  ]);
}

export async function setGiftCardRecipient(card: GiftCard, email: string, now: number): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: giftCardKey(card.storeId, card.giftCardId),
      UpdateExpression: "SET recipient.email = :email, updatedAt = :now",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: { ":email": email, ":now": now },
    })
  );
}

const CLAIM_MS = 5 * 60_000;
/** One sender at a time (the webhook and the sweeper would each make a new code). Returns the try's number, or 0. */
export async function claimGiftCardDue(card: GiftCard, now: number): Promise<number> {
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: dueKey(card),
        UpdateExpression: "SET claimedAt = :now, tries = tries + :one",
        ConditionExpression: "attribute_exists(pk) AND claimedAt < :stale",
        ExpressionAttributeValues: { ":now": now, ":one": 1, ":stale": now - CLAIM_MS },
        ReturnValues: "ALL_NEW",
      })
    );
    return Number(res?.Attributes?.tries ?? 1);
  } catch (e) {
    if (isConflict(e)) return 0;
    throw e;
  }
}
export const clearGiftCardDue = (card: GiftCard) => ddb.send(new DeleteCommand({ TableName: TABLE, Key: dueKey(card) }));

export interface GiftCardRow {
  pk: string;
  sk: string;
  storeId: string;
  giftCardId: string;
}
async function rowsBefore(pk: string, before: number, limit: number): Promise<GiftCardRow[]> {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND sk < :before",
      ExpressionAttributeValues: { ":pk": pk, ":before": String(before) },
      Limit: limit,
    })
  );
  return (res?.Items ?? []) as GiftCardRow[];
}
export const listDueGiftCards = (now: number, limit = 100) => rowsBefore(DUE_PK, now + 1, limit);
export const listStalePendingGiftCards = (before: number, limit = 100) => rowsBefore(PENDING_PK, before, limit);
export const deleteGiftCardRow = (row: GiftCardRow) => ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: row.pk, sk: row.sk } }));

/* ---------------- Spending ---------------- */

const takeItem = (card: GiftCard, amountMinor: number, now: number): TxItem => ({
  Update: {
    TableName: TABLE,
    Key: giftCardKey(card.storeId, card.giftCardId),
    UpdateExpression: "SET balanceMinor = balanceMinor - :a, updatedAt = :now",
    // The same code still, so one that was replaced can't spend.
    ConditionExpression: "#status = :active AND balanceMinor >= :a AND codeHash = :hash",
    ExpressionAttributeNames: { "#status": "status" },
    ExpressionAttributeValues: { ":a": amountMinor, ":now": now, ":active": "ACTIVE", ":hash": card.codeHash ?? "" },
  },
});
/** Back onto the card, whatever its status (then `reopenGiftCard`). */
const giveItem = (card: { storeId: string; giftCardId: string }, amountMinor: number, now: number): TxItem => ({
  Update: {
    TableName: TABLE,
    Key: giftCardKey(card.storeId, card.giftCardId),
    UpdateExpression: "SET balanceMinor = balanceMinor + :a, updatedAt = :now",
    ConditionExpression: "attribute_exists(pk)",
    ExpressionAttributeValues: { ":a": amountMinor, ":now": now },
  },
});

/** For create-order's own transaction: the money is held from the moment the order exists. */
export const spendGiftCardItems = (card: GiftCard, amountMinor: number, order: { orderId: string; orderCode: string }, now: number): TxItem[] => [
  takeItem(card, amountMinor, now),
  logItem(card.storeId, line(card, "SPENT", -amountMinor, now, order)),
];
export const returnGiftCardItems = (
  card: { storeId: string; giftCardId: string },
  kind: "RELEASED" | "ORDER_REFUND",
  amountMinor: number,
  order: { orderId: string; orderCode: string },
  now: number
): TxItem[] => [giveItem(card, amountMinor, now), logItem(card.storeId, line(card, kind, amountMinor, now, order))];

/**
 * Money came back onto a cancelled card. One that was sold works again (the store still owes it);
 * an issued one the store took back stays cancelled, unless the store itself refunded an order onto
 * it (`refund`). A card lost to a dispute never comes back.
 */
export async function reopenGiftCard(storeId: string, cardId: string, now: number, refund = false): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: giftCardKey(storeId, cardId),
        UpdateExpression: "SET #status = :active, updatedAt = :now",
        ConditionExpression: `#status = :cancelled AND balanceMinor > :zero AND (attribute_not_exists(disputeStatus) OR disputeStatus <> :lost)${refund ? "" : " AND #source = :sold"}`,
        ExpressionAttributeNames: { "#status": "status", ...(refund ? {} : { "#source": "source" }) },
        ExpressionAttributeValues: { ":active": "ACTIVE", ":cancelled": "CANCELLED", ":zero": 0, ":lost": "lost", ":now": now, ...(refund ? {} : { ":sold": "SOLD" }) },
      })
    );
  } catch (e) {
    if (!isConflict(e)) throw e;
  }
}

/** In person. `requestId` makes a double tap one charge: "REPEATED". */
export async function chargeGiftCard(card: GiftCard, amountMinor: number, requestId: string, by: string, now: number): Promise<"OK" | "REFUSED" | "REPEATED"> {
  const log = line(card, "IN_PERSON", -amountMinor, now, { id: requestId, by });
  if (await write([takeItem(card, amountMinor, now), logItem(card.storeId, log)])) return "OK";
  const seen = (await ddb.send(new GetCommand({ TableName: TABLE, Key: logKey(card.storeId, card.giftCardId, requestId), ConsistentRead: true })))?.Item;
  return seen ? "REPEATED" : "REFUSED";
}

/** Takes one in-person charge back, once. */
export async function undoGiftCardCharge(card: GiftCard, logId: string, by: string, now: number): Promise<boolean> {
  const key = logKey(card.storeId, card.giftCardId, logId);
  const log = (await ddb.send(new GetCommand({ TableName: TABLE, Key: key, ConsistentRead: true })))?.Item as GiftCardLog | undefined;
  if (!log || log.kind !== "IN_PERSON" || log.undone) return false;
  const ok = await write([
    {
      Update: {
        TableName: TABLE,
        Key: key,
        UpdateExpression: "SET undone = :true",
        ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(undone)",
        ExpressionAttributeValues: { ":true": true },
      },
    },
    giveItem(card, -log.amountMinor, now),
    logItem(card.storeId, line(card, "UNDONE", -log.amountMinor, now, { by })),
  ]);
  if (ok) await reopenGiftCard(card.storeId, card.giftCardId, now);
  return ok;
}

/* ---------------- Freezing, cancelling, refunding the sale ---------------- */

/** The sale's payment is disputed: nobody can spend the card until that's settled. */
export async function freezeGiftCard(card: GiftCard, disputeStatus: string, now: number): Promise<boolean> {
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :to, disputeStatus = :dispute, updatedAt = :now",
        ConditionExpression: "#status = :active",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":to": "FROZEN", ":active": "ACTIVE", ":dispute": disputeStatus, ":now": now },
      },
    },
    logItem(card.storeId, line(card, "FROZEN", 0, now)),
  ]);
}

/** The store won the dispute: the card works again. */
export async function unfreezeGiftCard(card: GiftCard, disputeStatus: string, now: number): Promise<boolean> {
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :active, disputeStatus = :dispute, updatedAt = :now",
        ConditionExpression: "#status = :frozen",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":active": "ACTIVE", ":frozen": "FROZEN", ":dispute": disputeStatus, ":now": now },
      },
    },
    logItem(card.storeId, line(card, "UNFROZEN", 0, now)),
  ]);
}

/** The store lost the dispute: the bank gave the money back, so the card ends. Once. */
export async function cancelDisputedGiftCard(card: GiftCard, now: number): Promise<boolean> {
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :to, balanceMinor = :zero, disputeStatus = :lost, updatedAt = :now",
        ConditionExpression: "#status = :from AND balanceMinor = :seen",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":to": "CANCELLED", ":from": card.status, ":zero": 0, ":seen": card.balanceMinor, ":lost": "lost", ":now": now },
      },
    },
    logItem(card.storeId, line(card, "CANCELLED", -card.balanceMinor, now)),
  ]);
}

/**
 * Ends a card from the balance the merchant saw: an issued one is CANCELLED, a sold one REFUNDED
 * (the money then goes back through Stripe, recorded here first so nobody spends it meanwhile).
 */
export async function closeGiftCard(card: GiftCard, by: string, now: number): Promise<boolean> {
  const sold = card.source === "SOLD";
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :to, balanceMinor = :zero, refundedMinor = refundedMinor + :back, updatedAt = :now",
        ConditionExpression: "#status = :from AND balanceMinor = :seen",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":to": "CANCELLED", ":from": card.status, ":zero": 0, ":seen": card.balanceMinor, ":back": sold ? card.balanceMinor : 0, ":now": now },
      },
    },
    logItem(card.storeId, line(card, sold ? "REFUNDED" : "CANCELLED", -card.balanceMinor, now, { by })),
  ]);
}

/** Stripe couldn't give the money back (now, or later): it's on the card again. */
export async function restoreGiftCardRefund(card: { storeId: string; giftCardId: string }, amountMinor: number, refundId: string, now: number): Promise<boolean> {
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :active, balanceMinor = balanceMinor + :a, refundedMinor = refundedMinor - :a, updatedAt = :now",
        ConditionExpression: "refundedMinor >= :a AND #status IN (:active, :cancelled)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":active": "ACTIVE", ":cancelled": "CANCELLED", ":a": amountMinor, ":now": now },
      },
    },
    // Named after the refund, so a repeated event can't give it back twice.
    logItem(card.storeId, line(card, "REFUND_FAILED", amountMinor, now, { id: `refund-${refundId}` })),
  ]);
}

/** Refunds the merchant made in their Stripe dashboard: the card loses as much as it still has. */
export async function recordGiftCardStripeRefunds(card: GiftCard, liveRefundedMinor: number, now: number): Promise<boolean> {
  const more = liveRefundedMinor - card.refundedMinor;
  if (more <= 0) return true;
  const taken = Math.min(card.balanceMinor, more);
  return write([
    {
      Update: {
        TableName: TABLE,
        Key: giftCardKey(card.storeId, card.giftCardId),
        UpdateExpression: "SET #status = :to, balanceMinor = :left, refundedMinor = :live, updatedAt = :now",
        ConditionExpression: "#status = :from AND balanceMinor = :seen AND refundedMinor = :was",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":to": card.status === "ACTIVE" && card.balanceMinor === taken ? "CANCELLED" : card.status,
          ":from": card.status,
          ":left": card.balanceMinor - taken,
          ":seen": card.balanceMinor,
          ":live": liveRefundedMinor,
          ":was": card.refundedMinor,
          ":now": now,
        },
      },
    },
    logItem(card.storeId, line(card, "REFUNDED", -taken, now)),
  ]);
}

/* ---------------- For the rest of the platform ---------------- */

/** Like `storeOrdersState` (W.2): cards that were sold or issued are records to keep. */
export async function storeGiftCardsState(storeId: string): Promise<"NONE" | "PENDING" | "KEEP"> {
  const cards = await listGiftCards(storeId);
  return cards.some((c) => c.status !== "PENDING") ? "KEEP" : cards.length > 0 ? "PENDING" : "NONE";
}

/** Currencies a store can't drop: cards in them still have a balance. */
export async function giftCardCurrenciesInUse(storeId: string): Promise<string[]> {
  const cards = await listGiftCards(storeId);
  return [...new Set(cards.filter((c) => c.status === "PENDING" || ((c.status === "ACTIVE" || c.status === "FROZEN") && c.balanceMinor > 0)).map((c) => c.currency))];
}

/**
 * The commission on cards sold from `from` on, shaped like orders for the admin's numbers: a total
 * of 0, so each adds its commission but no order and no sales (those count when the card is spent).
 */
export async function giftCardFeeOrders(storeId: string, from: number) {
  return (await listGiftCards(storeId))
    .filter((c) => c.source === "SOLD" && (c.paidAt ?? 0) >= from && c.feeMinor > 0)
    .map((c) => ({
      storeOrderId: c.giftCardId,
      storeOrderStatus: "COMPLETED" as const,
      storeOrderPaidAt: c.paidAt,
      storeOrderTotalMinor: 0,
      storeOrderRefundedMinor: 0,
      storeOrderCurrency: c.currency,
      storeOrderPlatformFeeMinor: c.feeMinor,
    }));
}
