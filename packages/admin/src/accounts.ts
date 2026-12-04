/**
 * Player-account helpers shared by the accounts screen and the API functions.
 */

/** Link passwords are 8–16 ASCII letters or digits (the server's rule). */
export const LINK_PASSWORD_PATTERN = /^[A-Za-z0-9]{8,16}$/;

/** Hint shown under the typed-password input; mirrors `LINK_PASSWORD_PATTERN`. */
export const LINK_PASSWORD_HINT = '8–16 letters or digits';

/** Public user ids are trimmed and upper-cased before they reach the server. */
export function normalizePublicUserId(raw: string): string {
  return raw.trim().toUpperCase();
}

/** True when `value` satisfies the link-password rule. */
export function isValidLinkPassword(value: string): boolean {
  return LINK_PASSWORD_PATTERN.test(value);
}
