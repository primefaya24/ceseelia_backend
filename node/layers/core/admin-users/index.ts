import { decodeTime } from "ulid";
import type { PoolUser } from "../../aws/cognito";
import type { GoLiveStep } from "../go-live";
import type { StoreLifecycle } from "../interfaces/store";
import type { SignUpSourceRow } from "../sign-up-source";

/*
 * Admin › Users (W.1): everyone who signed up and how far they are towards a live store. Pure:
 * the route reads Cognito and the table. People are grouped by account (one person can sign in
 * with Google and with a password); a login with no account rows is matched by email.
 * Each person is in exactly one stage, so the stages add up to everyone (Ceseelia's admins are
 * `team`, outside the funnel).
 */
export const USER_STAGES = ["unconfirmed", "no-store", "building", "ready", "in-review", "live", "attention", "team"] as const;
export type UserStage = (typeof USER_STAGES)[number];

export interface AdminUserStoreInput {
  storeId: string;
  storeName: string;
  storeSlug: string;
  orderCount: number;
  lifecycle: StoreLifecycle;
  suspended: boolean;
  subscriptionStatus: string | null;
  /** The Go Live checklist; null when it wasn't read (live stores). */
  steps: GoLiveStep[] | null;
  stripe: "NONE" | "STARTED" | "READY";
  members: { userId: string; role: string; createdAt: number }[];
}

export interface AdminUserStore {
  storeId: string;
  storeName: string;
  storeSlug: string;
  role: string;
  createdAt: number | null;
  /** This person made the store (false: invited, or an admin made it). */
  isCreator: boolean;
  memberSince: number | null;
  status: string;
  plan: string;
  suspended: boolean;
  orderCount: number;
  firstLiveAt: number | null;
  steps: GoLiveStep[] | null;
  stripe: AdminUserStoreInput["stripe"];
}

export interface AdminUser {
  /** The account id, or `login:<sub>` for a login with no account yet. */
  id: string;
  name: string;
  email: string;
  joinedAt: number;
  /** Last opened the app, to the hour; null = not since this was recorded. */
  lastSeenAt: number | null;
  /** "Email", "Google"… */
  signIn: string[];
  source: { source: string; campaign: string } | null;
  stage: UserStage;
  /** What happens next, in a few words. */
  next: string;
  store: AdminUserStore | null;
}

/* A ULID's own time: when the store was created. */
export function ulidTime(id: string): number | null {
  try {
    return decodeTime(id);
  } catch {
    return null;
  }
}

const PAST_DUE = new Set(["past_due", "unpaid"]);
const NEXT_STEP: Record<string, string> = {
  STORE_NAME: "Name the store",
  ITEMS: "Add an item",
  FULFILMENT: "Set tax and delivery",
};

export function storeStage(s: AdminUserStoreInput): { stage: UserStage; next: string } {
  const lc = s.lifecycle;
  if (s.suspended) return { stage: "attention", next: "Suspended by an admin" };
  if (s.subscriptionStatus && PAST_DUE.has(s.subscriptionStatus)) return { stage: "attention", next: "Payment overdue" };
  if (lc.status === "LIVE") return { stage: "live", next: "Selling" };
  if (lc.status === "IN_REVIEW") return { stage: "in-review", next: "Waiting for your review" };
  if (lc.reviewRejection) return { stage: "attention", next: "Turned down in review" };
  if (lc.pausedReason) return { stage: "attention", next: "Plan ended" };
  const missing = (s.steps ?? []).find((x) => !x.ok);
  if (!s.steps) return { stage: "building", next: "Setting up" };
  if (!missing) return { stage: "ready", next: lc.reviewApprovedAt ? "Approved: choose a plan" : "Press Go Live" };
  if (missing.id === "PAYMENTS") return { stage: "building", next: s.stripe === "STARTED" ? "Finish Stripe setup" : "Connect Stripe" };
  return { stage: "building", next: NEXT_STEP[missing.id] ?? "Setting up" };
}

export function buildAdminUsers(input: {
  logins: PoolUser[];
  accounts: Map<string, { userId: string; deactivated: boolean }>;
  infos: Map<string, { name: string; email: string; createdAt: number; lastSeenAt?: number | null }>;
  adminSubs: ReadonlySet<string>;
  stores: AdminUserStoreInput[];
  sources: SignUpSourceRow[];
}): AdminUser[] {
  const userByEmail = new Map<string, string>();
  for (const l of input.logins) {
    const a = input.accounts.get(l.sub);
    if (a && l.email) userByEmail.set(l.email, a.userId);
  }
  const people = new Map<string, PoolUser[]>();
  for (const l of input.logins) {
    const userId = input.accounts.get(l.sub)?.userId ?? userByEmail.get(l.email);
    const key = userId ?? `email:${l.email || l.sub}`;
    people.set(key, [...(people.get(key) ?? []), l]);
  }
  const storeOf = new Map<string, AdminUserStoreInput>();
  for (const s of input.stores) for (const m of s.members) storeOf.set(m.userId, s);
  const sourceOf = new Map(input.sources.map((r) => [r.userId, r]));

  const users = [...people.entries()].map(([key, logins]): AdminUser => {
    const userId = key.startsWith("email:") ? null : key;
    const info = userId ? input.infos.get(userId) : undefined;
    const confirmed = logins.filter((l) => l.status !== "UNCONFIRMED");
    const s = userId ? storeOf.get(userId) : undefined;
    const member = s?.members.find((m) => m.userId === userId);
    const src = userId ? sourceOf.get(userId) : undefined;
    const dates = [...logins.map((l) => l.createdAt), info?.createdAt ?? 0].filter((t) => t > 0);

    let at: { stage: UserStage; next: string };
    if (logins.some((l) => input.adminSubs.has(l.sub))) at = { stage: "team", next: "Ceseelia admin" };
    else if (confirmed.length === 0) at = { stage: "unconfirmed", next: "Confirm their email" };
    else if (confirmed.every((l) => !l.enabled || input.accounts.get(l.sub)?.deactivated)) at = { stage: "attention", next: "Account deactivated" };
    else if (!s) at = { stage: "no-store", next: "Create a store" };
    else at = storeStage(s);

    return {
      id: userId ?? `login:${logins[0].sub}`,
      name: info?.name || logins.find((l) => l.name)?.name || "",
      email: info?.email || logins[0].email,
      joinedAt: dates.length ? Math.min(...dates) : 0,
      lastSeenAt: info?.lastSeenAt ?? null,
      signIn: [...new Set((confirmed.length ? confirmed : logins).map((l) => l.provider || "Email"))],
      source: src ? { source: src.source ?? src.ref ?? "", campaign: src.campaign ?? "" } : null,
      ...at,
      store: s
        ? {
            storeId: s.storeId,
            storeName: s.storeName,
            storeSlug: s.storeSlug,
            role: member?.role ?? "",
            createdAt: ulidTime(s.storeId),
            isCreator: s.lifecycle.createdByUserId === userId,
            memberSince: member?.createdAt || null,
            status: s.lifecycle.status,
            plan: s.lifecycle.plan,
            suspended: s.suspended,
            orderCount: s.orderCount,
            firstLiveAt: s.lifecycle.firstLiveAt ?? null,
            steps: s.steps,
            stripe: s.stripe,
          }
        : null,
    };
  });
  return users.sort((a, b) => b.joinedAt - a.joinedAt || a.id.localeCompare(b.id));
}

export function matchUsers(users: AdminUser[], q: string): AdminUser[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return users;
  return users.filter((u) => `${u.name} ${u.email} ${u.store?.storeName ?? ""} ${u.store?.storeSlug ?? ""}`.toLowerCase().includes(needle));
}
