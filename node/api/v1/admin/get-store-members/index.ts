import { Request, Response, Router } from "express";
import { appConstants } from "../../../../constants";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { isUlid } from "../../../../layers/core/utils";
import {
  getStoreOverviewRow,
  listStoreInvites,
  listStoreMembers,
} from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import { listOwnerRecords } from "../../../../layers/aws/dynamodb/dynamo-entities/owner-record";
import { sendServerError } from "../route-errors";

/*
 * GET /admin/get-store-members/:storeId (admin, progress.md 1.4a)
 * → { members: StoreMemberView[], invites: StoreInvite[], pastOwners: StoreOwnerRecord[] }
 * pastOwners (W.2): the creator and ADMINs who left, newest first; not those who are back.
 */
export default function registerRoute(router: Router): void {
  router.get("/get-store-members/:storeId", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(req, res, pureRequestParams, () => true, executeRouteCore, true, /* admins only */ true);
  });
}

function pureRequestParams(req: Request): boolean {
  return isUlid(req.params.storeId);
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  try {
    const storeId = req.params.storeId as string;
    if (!(await getStoreOverviewRow(storeId))) {
      res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ message: "Store not found", code: "STORE_NOT_FOUND" });
      return;
    }
    const [members, invites, records] = await Promise.all([
      listStoreMembers(storeId),
      listStoreInvites(storeId),
      listOwnerRecords(storeId),
    ]);
    const current = new Set(members.map((m) => m.userId));
    res.send({ members, invites, pastOwners: records.filter((r) => !current.has(r.userId)) });
  } catch (e) {
    sendServerError(e, res, "In get-store-members");
  }
}
