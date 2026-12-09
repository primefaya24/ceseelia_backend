// Privacy Policy update, 2026-12-09: Microsoft Clarity on ceseelia.com (wording approved by the owner).
export const subject = "A small update to Ceseelia's Privacy Policy";
export const preheader = "We're adding Microsoft Clarity to ceseelia.com. Nothing changes in your dashboard or store.";
const POLICY = "https://app.ceseelia.com/legal/privacy-policy";

export function html(greetingName, esc) {
  const p = (t) => `<p style="margin:0 0 14px">${t}</p>`;
  return [
    p(`Hi ${esc(greetingName)},`),
    p("A quick heads-up: we've updated our Privacy Policy. On our own website, ceseelia.com, we're adding Microsoft Clarity. It shows us how visitors move through the site (scrolling and clicks) so we can make it easier to use. Text on the page and anything typed are hidden."),
    p("Nothing changes in your dashboard or your store: Clarity isn't used there, and your customers aren't tracked."),
    `<p style="margin:20px 0"><a href="${POLICY}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:linear-gradient(100deg,#7c3aed,#c026a3 60%,#ea580c);background-color:#7c3aed;color:#ffffff;text-decoration:none;font-weight:600">Read the updated policy</a></p>`,
    p("Questions? Just reply to this email."),
  ].join("\n");
}

export function text(greetingName) {
  return `Hi ${greetingName},

A quick heads-up: we've updated our Privacy Policy. On our own website, ceseelia.com, we're adding Microsoft Clarity. It shows us how visitors move through the site (scrolling and clicks) so we can make it easier to use. Text on the page and anything typed are hidden.

Nothing changes in your dashboard or your store: Clarity isn't used there, and your customers aren't tracked.

The updated policy: ${POLICY}

Questions? Just reply to this email.`;
}
