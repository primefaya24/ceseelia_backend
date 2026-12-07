/*
 * Where new accounts came from (V.1, owner 2026-12-06): the campaign names on the link that
 * brought someone to sign-up (`utm_*`, `ref`). Names only, never ad click ids (gclid, fbclid):
 * those identify a person, and the Privacy Policy says we don't keep them.
 */
export const SIGN_UP_SOURCE_FIELDS = ["source", "medium", "campaign", "term", "content", "ref"] as const;
export type SignUpSourceField = (typeof SIGN_UP_SOURCE_FIELDS)[number];
export type SignUpSource = Partial<Record<SignUpSourceField, string>>;
export const MAX_SIGN_UP_SOURCE_LENGTH = 100;
/** Only a new account can be given a source. */
export const SIGN_UP_SOURCE_WINDOW_MS = 7 * 24 * 3600_000;

/** Known fields only, lower case, no control characters, cut to length; empty ones dropped. */
export function cleanSignUpSource(input: Record<string, unknown>): SignUpSource {
  const out: SignUpSource = {};
  for (const f of SIGN_UP_SOURCE_FIELDS) {
    const v = input[f];
    if (typeof v !== "string") continue;
    // eslint-disable-next-line no-control-regex
    const clean = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().toLowerCase().slice(0, MAX_SIGN_UP_SOURCE_LENGTH).trim();
    if (clean) out[f] = clean;
  }
  return out;
}

export interface SignUpSourceRow extends SignUpSource {
  userId: string;
}

export interface SignUpSourceStats {
  /** utm_source, else ref; "" = no campaign on the link. */
  source: string;
  campaign: string;
  signUps: number;
  /** Of those people, how many are in a store, and in a store with an active subscription. */
  withStore: number;
  paying: number;
}

/** All-time sign-ups per source and campaign, most paying first, then most sign-ups. */
export function computeSignUpSources(
  rows: SignUpSourceRow[],
  inStore: ReadonlySet<string>,
  paying: ReadonlySet<string>
): SignUpSourceStats[] {
  const by = new Map<string, SignUpSourceStats>();
  for (const r of rows) {
    const source = r.source ?? r.ref ?? "";
    const campaign = r.campaign ?? "";
    const key = JSON.stringify([source, campaign]);
    const s = by.get(key) ?? { source, campaign, signUps: 0, withStore: 0, paying: 0 };
    s.signUps++;
    if (inStore.has(r.userId)) s.withStore++;
    if (paying.has(r.userId)) s.paying++;
    by.set(key, s);
  }
  return [...by.values()].sort(
    (a, b) => b.paying - a.paying || b.signUps - a.signUps || a.source.localeCompare(b.source) || a.campaign.localeCompare(b.campaign)
  );
}
