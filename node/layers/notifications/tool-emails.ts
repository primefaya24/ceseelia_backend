import { WEBAPP_URL } from "../../config";
import { sendEmail } from "../aws/ses";
import { escapeHtml as e } from "../core/utils/validation";
import { TOOLS } from "../tools/registry";

/*
 * Stage AB: tell someone a tool is theirs to use. With an account it opens the tool; without one it
 * opens sign-up with their email filled in, and the tool is there once they sign in.
 * Returns whether SES took it.
 */
export async function sendToolSharedEmail(to: string, toolId: string, hasAccount: boolean): Promise<boolean> {
  const tool = TOOLS[toolId];
  const base = WEBAPP_URL.replace(/\/$/, "");
  const link = hasAccount ? `${base}/merchant/tools/${toolId}` : `${base}/auth/sign-up?email=${encodeURIComponent(to)}`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
<p style="margin:0 0 8px;font-size:14px;color:#6f00ff;font-weight:600">Ceseelia Tools</p>
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.25">${e(tool.name)} is ready for you</h1>
<p style="margin:0 0 12px;line-height:1.55">${e(tool.summary)}</p>
<p style="margin:0 0 12px;line-height:1.55">${
    hasAccount
      ? "You'll find it under <strong>Tools</strong> in your Ceseelia menu."
      : `Create your free account with this email address (${e(to)}) and you'll find it under <strong>Tools</strong> in the menu.`
  } Only you can see the numbers you enter.</p>
<p style="margin:22px 0"><a href="${e(link)}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#6f00ff;color:#ffffff;text-decoration:none;font-weight:600">${
    hasAccount ? "Open the tool" : "Create your account"
  }</a></p>
<p style="margin:0;font-size:13px;color:#6b7280">If you weren't expecting this, you can ignore this email.</p>
</div></body></html>`;
  return (await sendEmail(`${tool.name} is ready for you on Ceseelia`, "Ceseelia", to, html)) !== undefined;
}
