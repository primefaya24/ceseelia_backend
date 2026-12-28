import { WEBAPP_URL } from "../../config";
import { sendEmail } from "../aws/ses";

/*
 * Stage AC: Ceseelia support turned someone's two-step verification off (lost phone). Says what
 * changed, how to turn it on again, and what to do if they didn't ask. Returns whether SES took it.
 */
export async function sendMfaResetEmail(to: string): Promise<boolean> {
  const link = `${WEBAPP_URL.replace(/\/$/, "")}/auth/sign-in`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
<p style="margin:0 0 8px;font-size:14px;color:#6f00ff;font-weight:600">Ceseelia account security</p>
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.25">Two-step verification was reset</h1>
<p style="margin:0 0 12px;line-height:1.55">Ceseelia support turned off two-step verification on your account. You can now sign in with just your email and password.</p>
<p style="margin:0 0 12px;line-height:1.55">To protect your account again, sign in, open <strong>Profile</strong> and set up two-step verification on your new phone.</p>
<p style="margin:22px 0"><a href="${link}" style="display:inline-block;padding:12px 22px;border-radius:999px;background:#6f00ff;color:#ffffff;text-decoration:none;font-weight:600">Sign in</a></p>
<p style="margin:0;font-size:13px;line-height:1.5;color:#6b7280"><strong>Didn't ask for this?</strong> Change your password now and reply to this email.</p>
</div></body></html>`;
  return (await sendEmail("Two-step verification was reset on your Ceseelia account", "Ceseelia", to, html)) !== undefined;
}
