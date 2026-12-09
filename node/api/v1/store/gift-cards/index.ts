import { Request, Response, Router } from "express";
import * as ULID from "ulid";
import { MAX_LENGTH } from "../../../../constants/input-limits";
import { getAuth, storeMember, validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { GIFT_CARD_AMOUNT, GIFT_CARD_ISSUE_MONTH_MINOR, GiftCard, giftCardView, hasLink, isGiftCardAmount } from "../../../../layers/core/gift-cards";
import { mainCurrency } from "../../../../layers/core/fx";
import { isUlid } from "../../../../layers/core/utils";
import {
  chargeGiftCard,
  clearGiftCardDue,
  closeGiftCard,
  findGiftCardByCode,
  getGiftCard,
  issuedThisMonthMinor,
  issueGiftCard,
  listGiftCardLog,
  listGiftCards,
  setGiftCardRecipient,
  undoGiftCardCharge,
} from "../../../../layers/aws/dynamodb/dynamo-entities/gift-card";
import { getStoreInventoryData } from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { deliverGiftCard, emailGiftCard } from "../../../../layers/notifications/gift-card-emails";
import { money } from "../../../../layers/notifications/order-email-templates";
import { refundGiftCard } from "../../../../layers/payments/gift-card-sale";
import { cleanPerson, isPersonValid } from "../../customer/gift-cards";
import { sendServerError } from "../../admin/route-errors";

/*
 * A store's gift cards (Stage X). Any member can see cards and take in-person payments; issuing,
 * cancelling / refunding and sending again are for store ADMINs. Nobody at the store ever sees a
 * whole code: it's only in the email to the recipient.
 *
 * GET  /store/gift-cards/list/:storeId → { cards, issuedMinor, issueLimitMinor } (issued this month)
 * GET  /store/gift-cards/card/:storeId/:giftCardId → { card, log }, newest first
 * POST /store/gift-cards/lookup { storeId, code } → { card }                  404 GIFT_CARD_NOT_FOUND
 * POST /store/gift-cards/charge { storeId, code, amountMinor, requestId } → { card }
 *   In person. `requestId` (a ULID the page makes once per sale) makes a double tap one charge.
 *   409 GIFT_CARD_UNUSABLE { card } · 409 BALANCE_TOO_LOW { card }
 * POST /store/gift-cards/undo { storeId, giftCardId, logId } → { card }       409 CANNOT_UNDO
 * POST /store/gift-cards/issue { storeId, amountMinor, recipient, message? } → 201 { card }
 *   409 GIFT_CARDS_OFF (never set up) · 409 ISSUE_LIMIT { leftMinor } · 400 MESSAGE_LINK
 * POST /store/gift-cards/resend { storeId, giftCardId, email? } → { card }    a new code, sent now
 *   409 GIFT_CARD_UNUSABLE · 502 EMAIL_FAILED
 * POST /store/gift-cards/cancel { storeId, giftCardId, balanceMinor } → { card }
 *   An issued card ends; a sold one's balance goes back to its buyer through Stripe. `balanceMinor`
 *   is what the merchant saw. 409 GIFT_CARD_CHANGED { card } · 409 GIFT_CARD_UNUSABLE ·
 *   502 REFUND_FAILED · 502 REFUND_UNKNOWN
 */
export const storeGiftCardLimits = {
  lookup: createRateLimiter({ windowMs: 60_000, max: 60 }),
  send: createRateLimiter({ windowMs: 60 * 60_000, max: 30 }),
};

type Handler = (req: Request, res: Response) => Promise<void>;
const guarded = (name: string, fn: Handler): Handler => async (req, res) => {
  setCacheControl(res, CACHE_CONTROL.none);
  try {
    await fn(req, res);
  } catch (e) {
    sendServerError(e, res, `In store/gift-cards/${name}`);
  }
};
const fail = (res: Response, status: number, code: string, message: string, extra: object = {}) => void res.status(status).send({ code, message, ...extra });
const notFound = (res: Response) => fail(res, 404, "GIFT_CARD_NOT_FOUND", "We couldn't find that gift card.");
const by = (res: Response) => {
  const a = getAuth(res);
  return a.isAdmin ? "ADMIN" : (a.userId ?? a.cognitoId);
};
const fresh = async (card: GiftCard) => giftCardView((await getGiftCard(card.storeId, card.giftCardId)) ?? card);
const isCode = (v: unknown) => typeof v === "string" && v.length <= 60;

export default function registerGiftCardRoutes(router: Router): void {
  const post = (path: string, ok: (b: any) => boolean, fn: Handler, role?: "ADMIN") =>
    router.post(`/${path}`, (req: Request, res: Response): void => {
      validateAndExecuteHttpApiRoute(req, res, (r) => isUlid(r.body?.storeId), (r) => ok(r.body), guarded(path, fn), true, storeMember((r) => r.body?.storeId, role));
    });
  const get = (path: string, ok: (r: Request) => boolean, fn: Handler) =>
    router.get(path, (req: Request, res: Response): void => {
      validateAndExecuteHttpApiRoute(req, res, () => true, ok, guarded(path, fn), true, storeMember((r) => r.params.storeId));
    });

  get("/list/:storeId", () => true, list);
  get("/card/:storeId/:giftCardId", (r) => isUlid(r.params.giftCardId), one);
  post("lookup", (b) => isCode(b.code), lookup);
  post("charge", (b) => isCode(b.code) && Number.isSafeInteger(b.amountMinor) && b.amountMinor > 0 && isUlid(b.requestId), charge);
  post("undo", (b) => isUlid(b.giftCardId) && isUlid(b.logId), undo);
  post(
    "issue",
    (b) =>
      isGiftCardAmount(b.amountMinor) &&
      typeof b.recipient?.name === "string" &&
      typeof b.recipient.email === "string" &&
      isPersonValid(b.recipient, false) &&
      (b.message === undefined || (typeof b.message === "string" && b.message.trim().length <= MAX_LENGTH.giftCardMessage)),
    issue,
    "ADMIN"
  );
  post("resend", (b) => isUlid(b.giftCardId) && (b.email === undefined || (typeof b.email === "string" && isPersonValid({ name: "", email: b.email }, false))), resend, "ADMIN");
  post("cancel", (b) => isUlid(b.giftCardId) && Number.isSafeInteger(b.balanceMinor), cancel, "ADMIN");
}

async function list(req: Request, res: Response): Promise<void> {
  const storeId = String(req.params.storeId);
  const [cards, issuedMinor] = await Promise.all([listGiftCards(storeId), issuedThisMonthMinor(storeId, Date.now())]);
  res.send({ cards: cards.filter((c) => c.status !== "PENDING").map(giftCardView), issuedMinor, issueLimitMinor: GIFT_CARD_ISSUE_MONTH_MINOR });
}

async function one(req: Request, res: Response): Promise<void> {
  const card = await getGiftCard(String(req.params.storeId), String(req.params.giftCardId));
  if (!card || card.status === "PENDING") return notFound(res);
  res.send({ card: giftCardView(card), log: await listGiftCardLog(card.storeId, card.giftCardId) });
}

function limited(res: Response, kind: keyof typeof storeGiftCardLimits, storeId: string): boolean {
  const r = storeGiftCardLimits[kind].take(`store:${storeId}`);
  if (r.ok) return false;
  res.set("Retry-After", String(r.retryAfterSeconds));
  fail(res, 429, "RATE_LIMITED", "Too many tries. Please try again later.");
  return true;
}

async function lookup(req: Request, res: Response): Promise<void> {
  if (limited(res, "lookup", req.body.storeId)) return;
  const card = await findGiftCardByCode(req.body.storeId, req.body.code);
  if (!card) return notFound(res);
  res.send({ card: giftCardView(card) });
}

async function charge(req: Request, res: Response): Promise<void> {
  if (limited(res, "lookup", req.body.storeId)) return;
  const card = await findGiftCardByCode(req.body.storeId, req.body.code);
  if (!card) return notFound(res);
  const result = await chargeGiftCard(card, req.body.amountMinor, req.body.requestId, by(res), Date.now());
  const now = await fresh(card);
  if (result === "REFUSED") {
    if (now.status !== "ACTIVE") return fail(res, 409, "GIFT_CARD_UNUSABLE", "This gift card can't be used.", { card: now });
    return fail(res, 409, "BALANCE_TOO_LOW", "There isn't enough left on this card.", { card: now });
  }
  res.send({ card: now });
}

async function undo(req: Request, res: Response): Promise<void> {
  const card = await getGiftCard(req.body.storeId, req.body.giftCardId);
  if (!card) return notFound(res);
  if (!(await undoGiftCardCharge(card, req.body.logId, by(res), Date.now()))) return fail(res, 409, "CANNOT_UNDO", "This was already undone.");
  res.send({ card: await fresh(card) });
}

async function issue(req: Request, res: Response): Promise<void> {
  const { storeId, amountMinor } = req.body as { storeId: string; amountMinor: number };
  const message = (req.body.message ?? "").trim();
  if (hasLink(message)) return fail(res, 400, "MESSAGE_LINK", "Messages can't have links.");
  const { settings } = await getStoreInventoryData(storeId);
  const currency = mainCurrency(settings.currencies);
  if (!settings.general?.giftCards || !currency) return fail(res, 409, "GIFT_CARDS_OFF", "Set up gift cards first.");
  if (limited(res, "send", storeId)) return;
  const now = Date.now();
  const card: GiftCard = {
    giftCardId: ULID.ulid(now),
    storeId,
    source: "ISSUED",
    status: "ACTIVE",
    currency,
    startMinor: amountMinor,
    balanceMinor: amountMinor,
    refundedMinor: 0,
    buyer: { name: "", email: "" },
    recipient: cleanPerson(req.body.recipient),
    message,
    deliverAt: now,
    issuedBy: by(res),
    feeMinor: 0,
    createdAt: now,
    updatedAt: now,
  };
  if (!(await issueGiftCard(card, now))) {
    const leftMinor = Math.max(0, GIFT_CARD_ISSUE_MONTH_MINOR - (await issuedThisMonthMinor(storeId, now)));
    const most = Math.min(leftMinor, GIFT_CARD_AMOUNT.max);
    const text =
      most < GIFT_CARD_AMOUNT.min
        ? "You've reached this month's limit for cards you make yourself. You can make more next month."
        : `That's over this month's limit for cards you make yourself. You can make a card for up to ${money(most, currency)}.`;
    return fail(res, 409, "ISSUE_LIMIT", text, { leftMinor });
  }
  await deliverGiftCard(storeId, card.giftCardId); // if it fails, the sweeper tries again
  res.status(201).send({ card: await fresh(card) });
}

async function resend(req: Request, res: Response): Promise<void> {
  const card = await getGiftCard(req.body.storeId, req.body.giftCardId);
  if (!card || card.status === "PENDING") return notFound(res);
  if (card.status !== "ACTIVE") return fail(res, 409, "GIFT_CARD_UNUSABLE", "This gift card can't be used.", { card: giftCardView(card) });
  if (limited(res, "send", card.storeId)) return;
  const email = (req.body.email ?? card.recipient.email).trim();
  if (email !== card.recipient.email) await setGiftCardRecipient(card, email, Date.now());
  if (!(await emailGiftCard({ ...card, recipient: { ...card.recipient, email } }, by(res)))) return fail(res, 502, "EMAIL_FAILED", "The email couldn't be sent. Please try again.");
  await clearGiftCardDue(card);
  res.send({ card: await fresh(card) });
}

async function cancel(req: Request, res: Response): Promise<void> {
  const card = await getGiftCard(req.body.storeId, req.body.giftCardId);
  if (!card || card.status === "PENDING") return notFound(res);
  if (card.status !== "ACTIVE" || card.balanceMinor <= 0) return fail(res, 409, "GIFT_CARD_UNUSABLE", "There's nothing on this card to cancel.", { card: giftCardView(card) });
  const changed = async () => fail(res, 409, "GIFT_CARD_CHANGED", "This card was just used. Please check its balance.", { card: await fresh(card) });
  if (card.balanceMinor !== req.body.balanceMinor) return changed();
  if (card.source === "ISSUED") {
    if (!(await closeGiftCard(card, by(res), Date.now()))) return changed();
  } else {
    const result = await refundGiftCard(card, by(res));
    if (result === "CHANGED") return changed();
    if (result === "REFUSED") return fail(res, 502, "REFUND_FAILED", "Stripe couldn't make the refund, so the card still works. Check your Stripe balance and try again.");
    if (result === "UNKNOWN") return fail(res, 502, "REFUND_UNKNOWN", "We couldn't confirm the refund. The card is closed; check the payment in Stripe.");
  }
  res.send({ card: await fresh(card) });
}
