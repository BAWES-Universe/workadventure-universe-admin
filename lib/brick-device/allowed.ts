/**
 * Who may link a device while the device's own key storage is not yet proven (device link contract v2.2, part 7). Two
 * lists of accounts (email or account id, separated by commas), both empty to start with, which means nobody. A safety
 * fence, not a feature switch: it goes away when part 7 is met.
 *
 *  BRICK_DEVICE_TEST_ACCOUNTS  made-up accounts for trying it
 *  BRICK_DEVICE_ACCOUNTS       real accounts on their owner's own boards: their links open only with the owner's OK on
 *                              the phone (lib/brick-device/sessions.ts)
 */
type Who = { id: string; email?: string | null };

function named(list: string | undefined, user: Who): boolean {
  const entries = (list || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return entries.includes(user.id.toLowerCase()) || (!!user.email && entries.includes(user.email.toLowerCase()));
}

/** A made-up account. One that is also on the real list counts as real. */
export const isTestAccount = (user: Who): boolean => named(process.env.BRICK_DEVICE_TEST_ACCOUNTS, user) && !named(process.env.BRICK_DEVICE_ACCOUNTS, user);

export const mayLinkDevice = (user: Who): boolean => named(process.env.BRICK_DEVICE_TEST_ACCOUNTS, user) || named(process.env.BRICK_DEVICE_ACCOUNTS, user);
