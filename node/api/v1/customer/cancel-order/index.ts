import { Request, Response, Router } from "express";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { getClientIp, isUlid } from "../../../../layers/core/utils";
import { cancelPendingOrder, getOrderById, orderTokenMatches } from "../../../../layers/aws/dynamodb/dynamo-entities/order";
import { getStripe } from "../../../../layers/payments/stripe";
import { sendServerError } from "../../admin/route-errors";
import { orderStatusLimit } from "../order-status";

/*
 * POST /customer/cancel-order { orderId } + X-Order-Token (public; Stage X) → 200 { cancelled }
 * The shopper came back from Stripe without paying: closes the payment page and gives back the
 * gift card money (and points) the order was holding, instead of after 30 minutes. Stripe closes
 * the page first, so a paid order is never cancelled. `cancelled: false`: paid, being paid, or
 * already settled. 404 ORDER_NOT_FOUND like order-status.
 */
export default function registerRoute(router: Router): void {
  router.post("/cancel-order", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, (r) => typeof r.header("x-order-token") === "string", (r) => isUlid(r.body?.orderId), executeRouteCore, false);
  });
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  const limited = orderStatusLimit.take(`ip:${getClientIp(req) ?? "unknown"}`);
  if (!limited.ok) {
    res.set("Retry-After", String(limited.retryAfterSeconds));
    res.status(429).send({ code: "RATE_LIMITED", message: "Too many requests. Please try again shortly." });
    return;
  }
  try {
    const order = await getOrderById(req.body.orderId);
    if (!order || !orderTokenMatches(order, req.header("x-order-token") ?? "")) {
      res.status(404).send({ code: "ORDER_NOT_FOUND", message: "Order not found" });
      return;
    }
    const { accountId, checkoutSessionId } = order.storeOrderStripe;
    if (order.storeOrderStatus !== "PENDING_PAYMENT" || !checkoutSessionId) {
      res.send({ cancelled: order.storeOrderStatus === "CANCELLED" });
      return;
    }
    try {
      await (await getStripe()).checkout.sessions.expire(checkoutSessionId, {}, { stripeAccount: accountId });
    } catch {
      res.send({ cancelled: false }); // paid or ended meanwhile: the webhook or the sweeper settles it
      return;
    }
    res.send({ cancelled: await cancelPendingOrder(order, "PAYMENT_EXPIRED") });
  } catch (e) {
    sendServerError(e, res, "In customer/cancel-order");
  }
}
