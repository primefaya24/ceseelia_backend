import { MAX_LENGTH } from "../../../constants/input-limits";

/*
 * A new account's first and last name (Z10, owner 2026-12-09). The sign-up form and Google both
 * set Cognito's standard `given_name` / `family_name`; older accounts may only have the
 * `custom:userName` "First Last" string. Keep in step with the OnUserRegister Lambda in
 * ../ceseelia_cloudformation (`lambda/layers/custom/.../user/index.js`, `namesFromAttributes`).
 */
export interface UserNames {
  firstName: string;
  lastName: string;
}

const clean = (s: unknown): string =>
  typeof s === "string"
    ? s
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_LENGTH.personName)
        .trim()
    : "";

export function namesFromCognito(attrs: Record<string, string | undefined>): UserNames {
  const firstName = clean(attrs["given_name"]);
  const lastName = clean(attrs["family_name"]);
  if (firstName || lastName) return { firstName, lastName };
  // Old accounts: "First Last" in one string; everything after the first word is the last name.
  const [first = "", ...rest] = clean(attrs["custom:userName"]).split(" ");
  return { firstName: clean(first), lastName: clean(rest.join(" ")) };
}

/** Both names known: the profile screen has nothing left to ask. */
export const namesComplete = (n: UserNames): boolean => n.firstName !== "" && n.lastName !== "";
