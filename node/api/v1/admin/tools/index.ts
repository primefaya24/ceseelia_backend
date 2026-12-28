import { Request, Response, Router } from "express";
import { MAX_LENGTH } from "../../../../constants/input-limits";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { isUlid } from "../../../../layers/core/utils";
import { isEmailOrEmpty } from "../../../../layers/core/utils/validation";
import { peekUserByEmail } from "../../../../layers/aws/dynamodb/dynamo-entities/user";
import { normalizeEmail } from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import {
  cancelToolInvite,
  inviteToTool,
  listToolAccess,
  shareTool,
  ToolAccessError,
  unshareTool,
} from "../../../../layers/aws/dynamodb/dynamo-entities/tool-access";
import { sendToolSharedEmail } from "../../../../layers/notifications/tool-emails";
import { isToolId, TOOL_IDS } from "../../../../layers/tools/registry";
import { sendServerError } from "../route-errors";

/*
 * Stage AB: sharing tools (admins only).
 *   GET    /admin/tools                          → { tools: [{ toolId, people, invites }] } (counts)
 *   GET    /admin/tools/:toolId/access           → { people, invites }
 *   POST   /admin/tools/:toolId/share            { email, notify }
 *            → { result: "ADDED" | "INVITED", email, emailSent: boolean | null (not asked for) }
 *            "INVITED": no account yet; the tool is theirs from their first sign-in.
 *            409 ALREADY_SHARED
 *   DELETE /admin/tools/:toolId/people/:userId   404 NOT_SHARED
 *   DELETE /admin/tools/:toolId/invites/:email   404 NOT_INVITED
 * What someone saves in a tool is never returned here: only they can read it.
 */
const toolOk = (req: Request) => isToolId(req.params.toolId);
const emailOk = (v: unknown) =>
  typeof v === "string" && v.trim().length > 0 && v.trim().length <= MAX_LENGTH.email && isEmailOrEmpty(v.trim());

function sendToolError(e: unknown, res: Response, where: string): void {
  if (e instanceof ToolAccessError) {
    res.status(e.reason === "ALREADY_SHARED" ? 409 : 404).send({ code: e.reason, message: e.message });
  } else {
    sendServerError(e, res, where);
  }
}

export default function registerRoute(router: Router): void {
  const route = (
    method: "get" | "post" | "delete",
    path: string,
    valid: (req: Request) => boolean,
    core: (req: Request, res: Response) => Promise<unknown>
  ) =>
    router[method](path, (req: Request, res: Response): void => {
      validateAndExecuteHttpApiRoute(
        req,
        res,
        () => true,
        valid,
        async (req, res) => {
          setCacheControl(res, CACHE_CONTROL.none);
          try {
            res.send(await core(req, res));
          } catch (e) {
            sendToolError(e, res, `In admin${path}`);
          }
        },
        true,
        /* admins only */ true
      );
    });

  route("get", "/tools", () => true, async () => ({
    tools: await Promise.all(
      TOOL_IDS.map(async (toolId) => {
        const { people, invites } = await listToolAccess(toolId);
        return { toolId, people: people.length, invites: invites.length };
      })
    ),
  }));

  route("get", "/tools/:toolId/access", toolOk, (req) => listToolAccess(String(req.params.toolId)));

  route(
    "post",
    "/tools/:toolId/share",
    (req) => toolOk(req) && emailOk(req.body.email) && typeof req.body.notify === "boolean",
    async (req) => {
      const toolId = String(req.params.toolId);
      const email = normalizeEmail(req.body.email);
      const account = ((await peekUserByEmail(email)) ?? [])[0];
      if (account) await shareTool(toolId, String(account.pk).split("#")[1], email);
      else await inviteToTool(toolId, email);
      // Saved either way; a failed email is reported so it can be sent again.
      const emailSent = req.body.notify ? await sendToolSharedEmail(email, toolId, !!account) : null;
      return { result: account ? "ADDED" : "INVITED", email, emailSent };
    }
  );

  route("delete", "/tools/:toolId/people/:userId", (req) => toolOk(req) && isUlid(req.params.userId), async (req) => {
    await unshareTool(String(req.params.toolId), String(req.params.userId));
    return { ok: true };
  });

  route("delete", "/tools/:toolId/invites/:email", (req) => toolOk(req) && emailOk(req.params.email), async (req) => {
    await cancelToolInvite(String(req.params.toolId), String(req.params.email));
    return { ok: true };
  });
}
