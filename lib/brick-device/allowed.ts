import { prisma } from '@/lib/db';
import { digestOf, SEALED_ALGORITHM } from './crypto';

/**
 * Who may link a device. Two lists, both empty at first, which means nobody:
 *  - BRICK_DEVICE_TEST_ACCOUNTS: the test accounts (their email or account id), with either kind of device key.
 *  - BRICK_DEVICE_SEALED_KEYS: the SHA-256 (hex) of each allowed sealed key's text. Any account may link one of these.
 *    An entry that isn't 64 hex characters counts for nothing.
 * Any other account with any other key may not. A safety fence, not a feature switch.
 */
const listed = (value: string | undefined): string[] =>
  (value || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

function isTestAccount(user: { id: string; email?: string | null }): boolean {
  const named = listed(process.env.BRICK_DEVICE_TEST_ACCOUNTS);
  return named.includes(user.id.toLowerCase()) || (!!user.email && named.includes(user.email.toLowerCase()));
}

const sealedKeys = (): string[] => listed(process.env.BRICK_DEVICE_SEALED_KEYS).filter((entry) => /^[0-9a-f]{64}$/.test(entry));

/** Whether any sealed key is allowed at all, so that an account that isn't a test one could link something. */
export const someSealedKeyListed = (): boolean => sealedKeys().length > 0;

/** May this person link, or stay linked with, this device? Without a device: whether they are a test account. */
export function mayLinkDevice(user: { id: string; email?: string | null }, device?: { publicKey: string; algorithm: string } | null): boolean {
  if (isTestAccount(user)) return true;
  return device?.algorithm === SEALED_ALGORITHM && sealedKeys().includes(digestOf(device.publicKey));
}

/** The same for the device behind a link being made, found by the link's secret. */
export async function mayLinkWith(user: { id: string; email?: string | null }, secret: string | null | undefined): Promise<boolean> {
  if (isTestAccount(user)) return true;
  if (!someSealedKeyListed() || !secret) return false;
  const device = await prisma.brickDevicePairing.findUnique({ where: { secretDigest: digestOf(secret) }, select: { publicKey: true, algorithm: true } });
  return mayLinkDevice(user, device);
}
