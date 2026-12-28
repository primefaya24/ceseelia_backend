import { Request, Response, Router } from "express";
import { appConstants } from "../../../../constants";
import { getAuth, validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { createRateLimiter } from "../../../../layers/core/http/rate-limit";
import { log } from "../../../../layers/core/logger";
import { fetchUserUUID } from "../../../../layers/aws/dynamodb/dynamo-entities/user";
import {
  getToolData,
  hasTool,
  listUserToolIds,
  saveToolData,
  ToolAccessError,
} from "../../../../layers/aws/dynamodb/dynamo-entities/tool-access";
import { isToolId, MAX_TOOL_DATA_BYTES, TOOL_IDS } from "../../../../layers/tools/registry";
import { sendUserLookupError } from "../user-errors";

/*
 * Stage AB: the signed-in user's tools and their own saved numbers.
 *   GET /user/tools               → { tools: string[] }   the ids shared with them (admins: all)
 *   GET /user/tools/:toolId/data  → { data, rev, updatedAt }   data null and rev 0 = nothing saved
 *   PUT /user/tools/:toolId/data  { data, rev } → { rev }      409 DATA_CHANGED: saved elsewhere since
 * Both data routes: 403 TOOL_ACCESS_DENIED without the tool. Always the caller's own numbers.
 */
export const TOOL_ACCESS_DENIED = "TOOL_ACCESS_DENIED";
/* The webapp saves about a second after typing stops, so a person can't reach this. */
export const toolSaveLimit = createRateLimiter({ windowMs: 60_000, max: 90 });

export default function registerRoute(router: Router): void {
  const route = (
    method: "get" | "put",
    path: string,
    pure: (req: Request) => boolean,
    valid: (req: Request) => boolean,
    core: (req: Request, res: Response) => Promise<void>
  ) =>
    router[method](path, (req: Request, res: Response): void => {
      validateAndExecuteHttpApiRoute(req, res, pure, valid, async (req, res) => {
        setCacheControl(res, CACHE_CONTROL.none);
        try {
          await core(req, res);
        } catch (e) {
          if (sendUserLookupError(e, res)) return;
          if (e instanceof ToolAccessError) {
            res.status(409).send({ code: e.reason, message: e.message });
            return;
          }
          log.error({ err: e }, `In user${path}`);
          res
            .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
            .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
        }
      });
    });
  const toolOk = (req: Request) => isToolId(req.params.toolId);

  route("get", "/tools", () => true, () => true, async (_req, res) => {
    const { isAdmin, cognitoId } = getAuth(res);
    res.send({ tools: isAdmin ? TOOL_IDS : await listUserToolIds(await fetchUserUUID(cognitoId)) });
  });

  route("get", "/tools/:toolId/data", () => true, toolOk, async (req, res) => {
    const userId = await userWithTool(req, res);
    if (userId) res.send(await getToolData(userId, String(req.params.toolId)));
  });

  route(
    "put",
    "/tools/:toolId/data",
    (req) => typeof req.body.data === "object" && req.body.data !== null && !Array.isArray(req.body.data) && Number.isSafeInteger(req.body.rev),
    (req) => toolOk(req) && req.body.rev >= 0 && Buffer.byteLength(JSON.stringify(req.body.data)) <= MAX_TOOL_DATA_BYTES,
    async (req, res) => {
      const limit = toolSaveLimit.take(getAuth(res).cognitoId);
      if (!limit.ok) {
        res.set("Retry-After", String(limit.retryAfterSeconds));
        res.status(429).send({ code: "TOO_MANY", message: "Too many saves. Please wait a moment." });
        return;
      }
      const userId = await userWithTool(req, res);
      if (userId) res.send({ rev: await saveToolData(userId, String(req.params.toolId), JSON.stringify(req.body.data), req.body.rev) });
    }
  );
}

/* The caller's user id if they may use the tool; otherwise answers 403 and returns null. */
async function userWithTool(req: Request, res: Response): Promise<string | null> {
  const { cognitoId, isAdmin } = getAuth(res);
  const userId: string = await fetchUserUUID(cognitoId);
  if (isAdmin || (await hasTool(userId, String(req.params.toolId)))) return userId;
  res.status(appConstants.HTTP_STATUS_CODE_FORBIDDEN).send({ code: TOOL_ACCESS_DENIED, message: "You don't have this tool." });
  return null;
}
