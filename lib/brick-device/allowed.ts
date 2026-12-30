/**
 * Who may link a device while the device's own key storage is not yet proven (device link contract v2.2, part 7):
 * only the accounts named in BRICK_DEVICE_TEST_ACCOUNTS (their email or account id, separated by commas). Empty, which
 * is how it starts, means nobody. A safety fence, not a feature switch: it goes away when part 7 is met.
 */
export function mayLinkDevice(user: { id: string; email?: string | null }): boolean {
  const named = (process.env.BRICK_DEVICE_TEST_ACCOUNTS || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (named.length === 0) return false;
  return named.includes(user.id.toLowerCase()) || (!!user.email && named.includes(user.email.toLowerCase()));
}
