// The Ceseelia email layout for account-holder emails sent by hand (policy updates): a white card
// on grey like the order emails, then the signature banner (ceseelia.com/assets/img/email-signature.png,
// made from the ad sources: "Do it your way.") and a small footer.
const SITE = "https://ceseelia.com";

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function layout({ title, preheader, bodyHtml }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
<span style="display:none!important;opacity:0;color:transparent;height:0;width:0;overflow:hidden">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="background:#ffffff;border-radius:12px 12px 0 0;padding:28px 28px 8px;font-size:16px;line-height:1.55">
${bodyHtml}
<p style="margin:24px 0 4px">Thanks,<br><strong>The Ceseelia team</strong></p>
</td></tr>
<tr><td style="background:#ffffff;padding:16px 28px 28px;border-radius:0 0 12px 12px">
<a href="${SITE}/" style="text-decoration:none"><img src="${SITE}/assets/img/email-signature.png" width="504" alt="Ceseelia: Do it your way. Online stores for makers, made in Alberta." style="display:block;width:100%;max-width:504px;height:auto;border:0;border-radius:10px"></a>
</td></tr>
<tr><td style="padding:14px 8px 0;font-size:12px;line-height:1.5;color:#6b7280;text-align:center">
You're receiving this because you have a Ceseelia account.<br>
Ceseelia by Primefaya Computer Services · Alberta, Canada · <a href="mailto:support@ceseelia.com" style="color:#6b7280">support@ceseelia.com</a>
</td></tr>
</table></td></tr></table>
</body></html>`;
}

export function textFooter() {
  return "\n\nThanks,\nThe Ceseelia team\nDo it your way. · https://ceseelia.com\n\nYou're receiving this because you have a Ceseelia account.\nCeseelia by Primefaya Computer Services, Alberta, Canada · support@ceseelia.com\n";
}
