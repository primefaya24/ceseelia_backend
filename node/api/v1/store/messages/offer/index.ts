import { Request, Response, Router } from "express";
import * as ULID from "ulid";
import { getAuth, storeMember, validateAndExecuteHttpApiRoute } from "../../../../../layers/core/http";
import { mainCurrency } from "../../../../../layers/core/fx";
import { isUlid } from "../../../../../layers/core/utils";
import { markImagesKept } from "../../../../../layers/aws/s3/image-upload";
import { getStoreOverviewRow } from "../../../../../layers/aws/dynamodb/dynamo-entities/membership";
import { getStoreInventoryData } from "../../../../../layers/aws/dynamodb/dynamo-entities/store";
import { ConversationClosedError, addMessage, cleanMessageText, getConversation, isMessageImageKey } from "../../../../../layers/aws/dynamodb/dynamo-entities/conversation";
import { getOffer, offerPut, offerViews, withdrawOffer } from "../../../../../layers/aws/dynamodb/dynamo-entities/offer";
import { Offer, OFFER_AMOUNT, OFFER_DAYS, OFFER_NOTE_MAX, OFFER_TITLE_MAX } from "../../../../../layers/core/offers";
import { messageLimits, storeConversationView, storeMessageView } from "../../../../../layers/core/messages";
import { notifyShopperOfOffer } from "../../../../../layers/notifications/message-notify";
import { money } from "../../../../../layers/notifications/order-email-templates";
import { settleOfferOrder } from "../../../../../layers/payments/offer-payment";
import { sendServerError } from "../../../admin/route-errors";

/*
 * A price in a conversation (store members; progress.md Stage Y). Inquiries only (custom orders and
 * Contact us); an order's conversation already has its order.
 *
 * POST /store/messages/offer { storeId, conversationId, title, amountMinor, note?, days, images? }
 *   → 201 { conversation, message, offers }. In the store's main currency; `days` 3, 7, 14 or 30;
 *   up to one photo (image-upload-urls). The shopper always gets an email.
 *   404 CONVERSATION_NOT_FOUND · 409 PAYMENTS_UNAVAILABLE, CONVERSATION_CLOSED · 429
 * POST /store/messages/offer/withdraw { storeId, conversationId, offerId } → { offers }
 *   404 OFFER_NOT_FOUND · 409 OFFER_PAID, OFFER_PAYING, OFFER_CHANGED, each with { offers }
 */
const str = (v: unknown): v is string => typeof v === "string";
const line = (s: string) => cleanMessageText(s).replace(/\s+/g, " ");
const member = storeMember((req) => req.body?.storeId);

export default function registerRoute(router: Router): void {
  router.post("/offer", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      ({ body: b }) =>
        str(b?.conversationId) && str(b.title) && Number.isInteger(b.amountMinor) && (b.note === undefined || str(b.note)) && (b.images === undefined || (Array.isArray(b.images) && b.images.every(str))),
      ({ body: b }) =>
        isUlid(b.conversationId) &&
        line(b.title).length > 0 &&
        line(b.title).length <= OFFER_TITLE_MAX &&
        cleanMessageText(b.note ?? "").length <= OFFER_NOTE_MAX &&
        b.amountMinor >= OFFER_AMOUNT.min &&
        b.amountMinor <= OFFER_AMOUNT.max &&
        (OFFER_DAYS as readonly number[]).includes(b.days) &&
        (b.images ?? []).length <= 1 &&
        (b.images ?? []).every((k: string) => isMessageImageKey(b.storeId, b.conversationId, k)),
      sendOffer,
      true,
      member
    );
  });
  router.post("/offer/withdraw", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      ({ body: b }) => str(b?.conversationId) && str(b.offerId),
      ({ body: b }) => isUlid(b.conversationId) && isUlid(b.offerId),
      withdraw,
      true,
      member
    );
  });
}

const fail = (res: Response, status: number, code: string, message: string, extra: object = {}) => void res.status(status).send({ code, message, ...extra });

async function sendOffer(req: Request, res: Response): Promise<void> {
  const { storeId, conversationId, amountMinor } = req.body as { storeId: string; conversationId: string; amountMinor: number };
  const limited = messageLimits.storeSendPerStore.take(`store:${storeId}`);
  if (!limited.ok) {
    res.set("Retry-After", String(limited.retryAfterSeconds));
    return fail(res, 429, "RATE_LIMITED", "Too many messages. Please try again shortly.");
  }
  try {
    const conversation = await getConversation(storeId, conversationId);
    if (!conversation || conversation.kind !== "INQUIRY") return fail(res, 404, "CONVERSATION_NOT_FOUND", "Conversation not found");
    const { settings } = await getStoreInventoryData(storeId);
    const currency = mainCurrency(settings.currencies);
    if (!currency || !settings.payments?.stripeAccountId || settings.payments.chargesEnabled !== true) {
      return fail(res, 409, "PAYMENTS_UNAVAILABLE", "Connect Stripe in Settings before you send a price.");
    }
    const auth = getAuth(res);
    const byUserId = auth.userId ?? (auth.isAdmin ? "ADMIN" : auth.cognitoId);
    const now = Date.now();
    const offer: Offer = {
      offerId: ULID.ulid(now),
      storeId,
      conversationId,
      title: line(req.body.title),
      note: cleanMessageText(req.body.note ?? ""),
      currency,
      amountMinor,
      status: "OPEN",
      byUserId,
      createdAt: now,
      expiresAt: now + req.body.days * 24 * 3600_000,
    };
    const images: string[] = req.body.images ?? [];
    await markImagesKept(images);
    const authorName = String((await getStoreOverviewRow(storeId))?.storeName ?? "") || "The store";
    const result = await addMessage(
      storeId,
      conversationId,
      { from: "STORE", authorName, body: `${offer.title}: ${money(amountMinor, currency)}`, images, byUserId, offerId: offer.offerId },
      now,
      offerPut(offer)
    );
    void notifyShopperOfOffer(result.conversation, offer);
    res.status(201).send({ conversation: storeConversationView(result.conversation), message: storeMessageView(result.message), offers: await offerViews(storeId, conversationId) });
  } catch (e) {
    if (e instanceof ConversationClosedError) return fail(res, 409, "CONVERSATION_CLOSED", "This conversation was closed by Ceseelia.");
    sendServerError(e, res, "In store/messages/offer");
  }
}

async function withdraw(req: Request, res: Response): Promise<void> {
  const { storeId, conversationId, offerId } = req.body as Record<string, string>;
  try {
    const offer = await getOffer(storeId, conversationId, offerId);
    if (!offer) return fail(res, 404, "OFFER_NOT_FOUND", "Price not found");
    const refuse = async (code: string, message: string) => fail(res, 409, code, message, { offers: await offerViews(storeId, conversationId) });
    if (offer.status === "OPEN") {
      const settled = await settleOfferOrder(offer);
      if (settled === "PAID") return await refuse("OFFER_PAID", "The customer has already paid. You can refund the order instead.");
      if (settled === "PAYING") return await refuse("OFFER_PAYING", "The customer is paying right now. Try again in a minute.");
      if (!(await withdrawOffer(offer))) return await refuse("OFFER_CHANGED", "The customer just opened the payment page. Try again.");
    }
    res.send({ offers: await offerViews(storeId, conversationId) });
  } catch (e) {
    sendServerError(e, res, "In store/messages/offer/withdraw");
  }
}
