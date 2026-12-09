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
  /** Times the sign-up form was opened with this source (once per browser tab). */
  views: number;
  /** The later steps on the way to an account, each once per tab (owner, 2026-12-09). */
  steps: SignUpSteps;
  signUps: number;
  /** Of those people, how many are in a store, and in a store with an active subscription. */
  withStore: number;
  paying: number;
}

/** Where a sign-up form view is counted: utm_source (else ref) and campaign only. */
export interface SignUpViewKey {
  source: string;
  campaign: string;
}
/*
 * Sign-up steps (owner, 2026-12-09), after "opened" (`views`): where people stop on the way to an
 * account. The webapp sends each once per browser tab. Counts per campaign only, like views.
 */
export const SIGN_UP_STEPS = ["started", "submitted", "error", "codeSent", "confirmed", "google"] as const;
export type SignUpStep = (typeof SIGN_UP_STEPS)[number];
export type SignUpSteps = Record<SignUpStep, number>;
/** What the endpoint takes: "opened" is the old view count. */
export const SIGN_UP_EVENTS = ["opened", ...SIGN_UP_STEPS] as const;
export type SignUpEvent = (typeof SIGN_UP_EVENTS)[number];
/** The counter attribute for an event ("opened" keeps its first name, `views`). */
export const signUpEventAttribute = (e: SignUpEvent): string => (e === "opened" ? "views" : e);

export const noSteps = (): SignUpSteps => Object.fromEntries(SIGN_UP_STEPS.map((s) => [s, 0])) as SignUpSteps;

export interface SignUpViewRow extends SignUpViewKey {
  views: number;
  steps?: Partial<SignUpSteps>;
}

export function signUpViewKey(source: SignUpSource): SignUpViewKey {
  return { source: source.source ?? source.ref ?? "", campaign: source.campaign ?? "" };
}

/**
 * All-time sign-ups per source and campaign, most paying first, then most sign-ups, then most
 * form views. A source whose form was opened but nobody signed up still gets a row.
 */
export function computeSignUpSources(
  rows: SignUpSourceRow[],
  inStore: ReadonlySet<string>,
  paying: ReadonlySet<string>,
  views: SignUpViewRow[] = []
): SignUpSourceStats[] {
  const by = new Map<string, SignUpSourceStats>();
  const entry = (source: string, campaign: string) => {
    const key = JSON.stringify([source, campaign]);
    const s = by.get(key) ?? { source, campaign, views: 0, steps: noSteps(), signUps: 0, withStore: 0, paying: 0 };
    by.set(key, s);
    return s;
  };
  for (const v of views) {
    const s = entry(v.source, v.campaign);
    s.views += Number(v.views) || 0;
    for (const step of SIGN_UP_STEPS) s.steps[step] += Number(v.steps?.[step]) || 0;
  }
  for (const r of rows) {
    const { source, campaign } = signUpViewKey(r);
    const s = entry(source, campaign);
    s.signUps++;
    if (inStore.has(r.userId)) s.withStore++;
    if (paying.has(r.userId)) s.paying++;
  }
  return [...by.values()].sort(
    (a, b) => b.paying - a.paying || b.signUps - a.signUps || b.views - a.views || a.source.localeCompare(b.source) || a.campaign.localeCompare(b.campaign)
  );
}
