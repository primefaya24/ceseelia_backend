// Sends a policy-update email to every account in a user pool (owner, 2026-12-09: Claude sends
// these to everyone, the Ceseelia team included). One email per address (an email login and a
// Google login with the same address get one), confirmed and enabled logins with a verified email.
// Prints counts and masked addresses only.
//
//   node scripts/policy-email/send.mjs messages/2026-12-09-clarity.mjs                 # dry run, prod pool
//   node scripts/policy-email/send.mjs messages/2026-12-09-clarity.mjs --to a@b.co     # one test email
//   node scripts/policy-email/send.mjs messages/2026-12-09-clarity.mjs --send          # everyone
//   POOL=us-east-1_8P3eUW341 ...                                                       # dev pool
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";
import { esc, layout, textFooter } from "./layout.mjs";

const POOL = process.env.POOL || "us-east-1_YLhkkYbV5"; // ceseelia-prod
const FROM = "Ceseelia <support@ceseelia.com>";
const args = process.argv.slice(2);
const msgPath = args.find((a) => a.endsWith(".mjs"));
if (!msgPath) throw new Error("Give the message file, e.g. messages/2026-12-09-clarity.mjs");
const msg = await import(new URL(msgPath, import.meta.url));
const toIdx = args.indexOf("--to");
const testTo = toIdx >= 0 ? args[toIdx + 1] : null;
const SEND = args.includes("--send");
const mask = (e) => e.slice(0, 2) + "***@" + e.split("@")[1];

const cognito = new CognitoIdentityProviderClient({ region: "us-east-1" });
const ses = new SESClient({ region: "us-east-1" });

async function recipients() {
  const byEmail = new Map();
  let PaginationToken;
  do {
    const r = await cognito.send(new ListUsersCommand({ UserPoolId: POOL, PaginationToken }));
    for (const u of r.Users ?? []) {
      const a = Object.fromEntries((u.Attributes ?? []).map((x) => [x.Name, x.Value]));
      const email = (a.email ?? "").trim().toLowerCase();
      const ok = u.Enabled !== false && ["CONFIRMED", "EXTERNAL_PROVIDER"].includes(u.UserStatus) && a.email_verified === "true";
      if (!email || !ok) continue;
      const name = (a.given_name ?? "").trim();
      const prev = byEmail.get(email);
      byEmail.set(email, { email, name: prev?.name || name });
    }
    PaginationToken = r.PaginationToken;
  } while (PaginationToken);
  return [...byEmail.values()];
}

async function sendOne({ email, name }) {
  const greeting = name || "there";
  const Html = layout({ title: msg.subject, preheader: msg.preheader, bodyHtml: msg.html(greeting, esc) });
  const Text = msg.text(greeting) + textFooter();
  await ses.send(new SendEmailCommand({
    Source: FROM,
    ReplyToAddresses: ["support@ceseelia.com"],
    Destination: { ToAddresses: [email] },
    Message: { Subject: { Data: msg.subject, Charset: "UTF-8" }, Body: { Html: { Data: Html, Charset: "UTF-8" }, Text: { Data: Text, Charset: "UTF-8" } } },
  }));
}

if (testTo) {
  await sendOne({ email: testTo, name: "" });
  console.log("test sent to", mask(testTo));
} else {
  const list = await recipients();
  console.log(`${list.length} recipient(s) in ${POOL}:`, list.map((r) => mask(r.email) + (r.name ? " (named)" : "")).join(", "));
  if (!SEND) console.log("Dry run. Add --send to send.");
  else {
    let sent = 0;
    for (const r of list) {
      try { await sendOne(r); sent++; console.log("sent", mask(r.email)); }
      catch (e) { console.error("FAILED", mask(r.email), e.name, e.message); }
    }
    console.log(`done: ${sent}/${list.length} sent`);
  }
}
