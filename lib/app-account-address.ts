/**
 * What may be kept and shown as an account's address (lib/app-account.ts reads it): an email or a handle, whole or not at all. One that
 * is too long for its column is dropped, never cut (two cut addresses can read the same), and so is one with a control character or one
 * that reorders or hides text (bidi marks, zero-width characters): it could be read as another account.
 */
export const ACCOUNT_MAX = 320;

const UNSAFE = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;

export function cleanAccount(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const account = value.trim();
  if (!account || [...account].length > ACCOUNT_MAX || UNSAFE.test(account)) return null;
  return account;
}
