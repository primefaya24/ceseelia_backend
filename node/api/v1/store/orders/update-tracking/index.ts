import { Request, Response, Router } from "express";
import { appConstants } from "../../../../../constants";
import { getAuth, storeMember, validateAndExecuteHttpApiRoute } from "../../../../../layers/core/http";
import { isUlid } from "../../../../../layers/core/utils";
import { merchantOrderView } from "../../../../../layers/core/interfaces/store";
import { cleanTracking } from "../../../../../layers/core/tracking";
import { getOrderById, updateOrderTracking } from "../../../../../layers/aws/dynamodb/dynamo-entities/order";
import { log } from "../../../../../layers/core/logger";

/*
 * PUT /store/orders/update-tracking (store members, progress.md W.3)
 * Body { storeId, orderId, tracking: { carrier, carrierName?, number } | null } → 200 MerchantOrderView
 *
 * Adds, corrects or (null) removes the tracking of a delivery that's already Shipped or Completed;
 * marking it shipped can set it too (update-status). The shopper's order page shows it; no email.
 *   - 409 NOT_SHIPPED { order }: a pickup, a local delivery (W.4), or not shipped (or refunded meanwhile).
 *   - 404 ORDER_NOT_FOUND (also another store's order).
 */
export default function registerRoute(router: Router): void {
  router.put("/update-tracking", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      pureRequestParams,
      validRequestParams,
      executeRouteCore,
      true,
      storeMember((req) => req.body.storeId)
    );
  });
}

function pureRequestParams(req: Request): boolean {
  const b = req.body;
  return typeof b?.storeId === "string" && typeof b.orderId === "string" && typeof b.tracking === "object";
}

function validRequestParams(req: Request): boolean {
  const b = req.body;
  return isUlid(b.storeId) && isUlid(b.orderId) && (b.tracking === null || cleanTracking(b.tracking) !== null);
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  const { storeId, orderId } = req.body as { storeId: string; orderId: string };
  try {
    const order = await getOrderById(orderId);
    if (!order || order.storeId !== storeId) {
      res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ code: "ORDER_NOT_FOUND", message: "Order not found" });
      return;
    }
    const auth = getAuth(res);
    const input = cleanTracking(req.body.tracking);
    const now = Date.now();
    const tracking = input ? { ...input, at: now, by: auth.isAdmin ? "ADMIN" : (auth.userId ?? auth.cognitoId) } : null;
    const saved = order.storeOrderType === "DELIVERY" && order.storeOrderDeliveryKind !== "LOCAL" && (await updateOrderTracking(order, tracking, now));
    const current = (await getOrderById(orderId)) ?? order;
    if (!saved) {
      res.status(appConstants.HTTP_STATUS_CODE_CONFLICT).send({
        code: "NOT_SHIPPED",
        message: "Tracking can only be changed on a shipped delivery.",
        order: merchantOrderView(current),
      });
      return;
    }
    res.send(merchantOrderView(current));
  } catch (e) {
    log.error({ err: e }, "In store/orders/update-tracking");
    res
      .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
      .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
  }
}
