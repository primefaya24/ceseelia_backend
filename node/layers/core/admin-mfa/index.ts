import { COGNITO_USER_POOL_ID } from "../../../config";
import { loginHasMfa } from "../../aws/cognito";

/*
 * Stage AC: an admin who signs in with a password needs two-step verification (an authenticator
 * app) before any admin route, or any store they aren't a member of, answers them. Once it's on,
 * Cognito asks for the code at every sign-in, so having it on is what the API checks.
 *   - Google logins pass: Google does its own second step, and Cognito can't add one. Cognito puts
 *     every Google login in the group `<poolId>_Google`, which is in the signed token.
 *   - "On" is remembered 5 minutes, so an admin page isn't a Cognito call per request. "Off" never
 *     is: the console opens the moment it's set up.
 *   - A failed lookup throws (the route answers 500): never let through.
 */
export const ADMIN_MFA_REQUIRED = "ADMIN_MFA_REQUIRED";
export const ADMIN_MFA_CACHE_MS = 5 * 60_000;

const onUntil = new Map<string, number>();
const looking = new Map<string, Promise<boolean>>();

export function isFederatedLogin(groups: readonly string[]): boolean {
  return groups.some((g) => g.startsWith(`${COGNITO_USER_POOL_ID}_`));
}

export async function adminMfaOk(auth: { cognitoId: string; groups: readonly string[] }, now = Date.now()): Promise<boolean> {
  if (isFederatedLogin(auth.groups)) return true;
  const sub = auth.cognitoId;
  if ((onUntil.get(sub) ?? 0) > now) return true;
  // The console asks for several things at once: one lookup answers them all.
  let lookup = looking.get(sub);
  if (!lookup) {
    lookup = loginHasMfa(sub).finally(() => looking.delete(sub));
    looking.set(sub, lookup);
  }
  const on = await lookup;
  if (on) onUntil.set(sub, now + ADMIN_MFA_CACHE_MS);
  else onUntil.delete(sub);
  return on;
}

/* After a reset, the next request looks again. */
export function forgetAdminMfa(sub: string): void {
  onUntil.delete(sub);
}
