// Stripe Billing setup (progress.md P.5): one product per paid plan and a yearly price per
// currency (Stage U, 2026-12-02: plans are billed yearly only), found by lookup key
// (`ceseelia_spark_cad` …), with the amounts from PLANS.yearlyPriceMinor (layers/core/plans).
// Safe to run more than once: prices that already match are left alone.
//
//   npm run build                                  # PLANS is read from dist/
//   node scripts/setup-billing-prices.mjs          # dry run: shows what it would do
//   node scripts/setup-billing-prices.mjs --write  # create what's missing
//   APP_SECRET_ID=ceseelia/prod node scripts/setup-billing-prices.mjs --write
//
// The key is read from Secrets Manager (the same secret the API uses). A price whose amount
// changed in PLANS gets a new price that takes over the lookup key (`transfer_lookup_key`):
// new subscriptions use it; existing ones keep the old price until moved in the dashboard. The
// price it replaces is then archived (active: false), and so is any other active Ceseelia plan
// price that isn't yearly (the monthly prices from before Stage U), so none can be sold again.
// Prices are tax-exclusive: Stripe Tax adds GST/HST on top at checkout.
import { createRequire } from "node:module";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import Stripe from "stripe";

const require = createRequire(import.meta.url);
const { PLANS, STORE_PLANS, planPriceLookupKey, PLAN_BILLING_INTERVAL } = require("../dist/layers/core/plans/index.js");
const INTERVAL = PLAN_BILLING_INTERVAL; // "year"
if (INTERVAL !== "year") throw new Error(`Unexpected billing interval ${INTERVAL}: rebuild (npm run build).`);

const WRITE = process.argv.includes("--write");
const SECRET_ID = process.env.APP_SECRET_ID || "ceseelia/dev";
const sm = new SecretsManagerClient({ region: process.env.AWS_REGION || "us-east-1" });
const { stripeSecretKey: secretKey } = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: SECRET_ID }))).SecretString);
const stripe = new Stripe(secretKey);
console.log(`${secretKey.includes("_live_") ? "LIVE" : "test"} mode · ${WRITE ? "writing" : "dry run"}`);

const products = [];
for await (const p of stripe.products.list({ active: true, limit: 100 })) products.push(p);

for (const plan of STORE_PLANS) { // every plan is paid (P.10)
  const def = PLANS[plan];
  let product = products.find((p) => p.metadata?.ceseelia_plan === plan);
  if (!product) {
    console.log(`+ product "Ceseelia ${def.name}"`);
    if (WRITE) {
      product = await stripe.products.create({
        name: `Ceseelia ${def.name}`,
        description: `${def.name} plan for one Ceseelia store`,
        metadata: { ceseelia_plan: plan },
      });
    }
  }
  const kept = new Set();
  for (const [currency, amount] of Object.entries(def.yearlyPriceMinor)) {
    const key = planPriceLookupKey(plan, currency);
    const { data } = await stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 });
    const price = data[0];
    const ok =
      price &&
      price.unit_amount === amount &&
      price.currency === currency.toLowerCase() &&
      price.recurring?.interval === INTERVAL &&
      price.recurring?.interval_count === 1;
    if (ok) {
      kept.add(price.id);
      console.log(`= ${key} ${amount} ${currency}/${INTERVAL}`);
      continue;
    }
    const was = price ? ` (was ${price.unit_amount} ${price.currency.toUpperCase()}/${price.recurring?.interval})` : "";
    console.log(`${price ? "~" : "+"} ${key} ${amount} ${currency}/${INTERVAL}${was}`);
    if (WRITE && product) {
      const created = await stripe.prices.create({
        product: product.id,
        currency: currency.toLowerCase(),
        unit_amount: amount,
        recurring: { interval: INTERVAL, interval_count: 1 },
        tax_behavior: "exclusive",
        lookup_key: key,
        transfer_lookup_key: true,
        metadata: { ceseelia_plan: plan },
      });
      kept.add(created.id);
    }
  }
  // Archive this plan's other active prices (the monthly ones, or a yearly one just replaced).
  if (product) {
    for await (const old of stripe.prices.list({ product: product.id, active: true, limit: 100 })) {
      if (kept.has(old.id)) continue;
      console.log(`- archive ${old.id} ${old.lookup_key ?? "(no key)"} ${old.unit_amount} ${old.currency.toUpperCase()}/${old.recurring?.interval ?? "once"}`);
      if (WRITE) await stripe.prices.update(old.id, { active: false });
    }
  }
}
console.log(WRITE ? "Done." : "Dry run: nothing was changed. Add --write to apply.");
