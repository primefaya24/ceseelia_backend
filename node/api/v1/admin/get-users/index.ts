import { Request, Response, Router } from "express";
import { validateAndExecuteHttpApiRoute } from "../../../../layers/core/http";
import { CACHE_CONTROL, setCacheControl } from "../../../../layers/core/http/cache";
import { listPoolAdminSubs, listPoolUsers } from "../../../../layers/aws/cognito";
import { findLoginAccount, getUserInfos } from "../../../../layers/aws/dynamodb/dynamo-entities/user";
import { getAllStores } from "../../../../layers/aws/dynamodb/dynamo-entities/admin";
import { getStoreInventoryData } from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { getStoreAdminState, getStoreSummaries } from "../../../../layers/aws/dynamodb/dynamo-entities/store-admin";
import { listStoreMemberRows } from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import { listSignUpSources, listSignUpViews, signUpViewsResetAt } from "../../../../layers/aws/dynamodb/dynamo-entities/sign-up-source";
import { initStoreLifecycle } from "../../../../layers/core/interfaces/store";
import { goLiveChecklist } from "../../../../layers/core/go-live";
import { mapLimit } from "../../../../layers/core/admin-stats";
import { computeSignUpSources, SignUpSourceStats } from "../../../../layers/core/sign-up-source";
import { AdminUser, AdminUserStoreInput, buildAdminUsers, matchUsers, USER_STAGES, UserStage } from "../../../../layers/core/admin-users";
import { sendServerError } from "../route-errors";

/*
 * GET /admin/get-users?q=&stage=&limit=&cursor=  (admins; W.1)
 * → { users: AdminUser[], next, total, counts, sources, generatedAt }
 * Everyone in the user pool (also people who never confirmed their email), newest first, with
 * their store and how far it is towards going live (`layers/core/admin-users`). The steps are the
 * merchant's own Go Live checklist; Stripe's part is the cached flag its webhook keeps fresh, so
 * no Stripe calls here. `q` matches name, email, store name or link; `counts` = the matches per
 * stage. `sources` (V.1): sign-up form views and sign-ups per ad or link, all time, whatever the search or stage. Needs cognito-idp:ListUsers and ListUsersInGroup (iam/). The whole list is built at most
 * every 30 s (the page polls), and one build serves every request that arrives meanwhile.
 * `countsSince`: when the form views and steps were last reset (null = never), 2026-12-09.
 */
export const ADMIN_USERS_CACHE_MS = 30_000;
export const USERS_PAGE = 50;
interface UsersList {
  at: number;
  users: AdminUser[];
  sources: SignUpSourceStats[];
  countsSince: number | null;
}
let cached: UsersList | null = null;
let building: Promise<UsersList> | null = null;
/** Drops the cached list, so the next request rebuilds it (after a counts reset, and in tests). */
export const clearAdminUsersCache = () => {
  cached = null;
  building = null;
};
export const resetAdminUsersCacheForTests = clearAdminUsersCache;

export default function registerRoute(router: Router): void {
  router.get("/get-users", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      (r) => ["q", "stage", "limit", "cursor"].every((k) => r.query[k] === undefined || typeof r.query[k] === "string"),
      (r) =>
        (r.query.q === undefined || String(r.query.q).length <= 100) &&
        (r.query.stage === undefined || (USER_STAGES as readonly string[]).includes(String(r.query.stage))) &&
        (r.query.limit === undefined || /^\d{1,3}$/.test(String(r.query.limit))) &&
        (r.query.cursor === undefined || /^\d{1,7}$/.test(String(r.query.cursor))),
      executeRouteCore,
      true,
      /* admins only */ true
    );
  });
}

async function readStores(): Promise<AdminUserStoreInput[]> {
  const stores = await getAllStores();
  const summaries = await getStoreSummaries(stores.map((s) => String(s.storeId)));
  return mapLimit(stores, 8, async (s): Promise<AdminUserStoreInput> => {
    const storeId = String(s.storeId);
    const sum = summaries[storeId];
    const base = {
      storeId,
      storeName: String(s.storeName ?? ""),
      storeSlug: String(s.storeSlug ?? ""),
      orderCount: Number(s.storeOrderCount ?? 0),
      suspended: sum?.suspended === true,
      subscriptionStatus: sum?.subscription?.status ?? null,
    };
    const members = await listStoreMemberRows(storeId);
    // A live store passed the checklist: its items needn't be read.
    if (!sum || sum.status === "LIVE") {
      const state = sum ? await getStoreAdminState(storeId) : null;
      return { ...base, members, lifecycle: state?.lifecycle ?? initStoreLifecycle(), steps: null, stripe: sum?.stripeAccountId ? "READY" : "NONE" };
    }
    const data = await getStoreInventoryData(storeId);
    const payments = data.settings.payments;
    const ready = !!payments?.stripeAccountId && payments.chargesEnabled === true;
    return {
      ...base,
      members,
      lifecycle: data.settings.lifecycle!,
      steps: goLiveChecklist(data, { chargesEnabled: ready }),
      stripe: ready ? "READY" : payments?.stripeAccountId ? "STARTED" : "NONE",
    };
  });
}

async function build(): Promise<UsersList> {
  const [logins, adminSubs, stores, sources, views, countsSince] = await Promise.all([
    listPoolUsers(),
    listPoolAdminSubs(),
    readStores(),
    listSignUpSources(),
    listSignUpViews(),
    signUpViewsResetAt(),
  ]);
  const accounts = new Map<string, { userId: string; deactivated: boolean }>();
  await mapLimit(logins, 10, async (l) => {
    // Nobody has account rows before confirming their email.
    const a = l.status === "UNCONFIRMED" ? null : await findLoginAccount(l.sub);
    if (a) accounts.set(l.sub, a);
  });
  const infos = await getUserInfos([...new Set([...accounts.values()].map((a) => a.userId))]);
  const inStore = new Set(stores.flatMap((s) => s.members.map((m) => m.userId)));
  const paying = new Set(stores.filter((s) => s.subscriptionStatus === "active").flatMap((s) => s.members.map((m) => m.userId)));
  return {
    at: Date.now(),
    users: buildAdminUsers({ logins, accounts, infos, adminSubs: new Set(adminSubs), stores, sources }),
    sources: computeSignUpSources(sources, inStore, paying, views),
    countsSince,
  };
}

export async function allUsers(): Promise<UsersList> {
  if (cached && Date.now() - cached.at < ADMIN_USERS_CACHE_MS) return cached;
  building ??= build().finally(() => {
    building = null;
  });
  cached = await building;
  return cached;
}

async function executeRouteCore(req: Request, res: Response): Promise<void> {
  setCacheControl(res, CACHE_CONTROL.none);
  try {
    const { at, users, sources, countsSince } = await allUsers();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? USERS_PAGE)));
    const from = Number(req.query.cursor ?? 0);
    const stage = req.query.stage as UserStage | undefined;
    const matched = matchUsers(users, String(req.query.q ?? ""));
    const counts = Object.fromEntries(USER_STAGES.map((s) => [s, matched.filter((u) => u.stage === s).length]));
    const found = stage ? matched.filter((u) => u.stage === stage) : matched;
    res.send({
      users: found.slice(from, from + limit),
      next: from + limit < found.length ? String(from + limit) : null,
      total: found.length,
      counts,
      sources,
      countsSince,
      generatedAt: at,
    });
  } catch (e) {
    sendServerError(e, res, "In admin/get-users");
  }
}
