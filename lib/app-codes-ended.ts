import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { parseOAuthConfig } from '@/lib/mcp/oauth-token';
import { addNotice } from '@/lib/notices';
import { superAdminEmails } from '@/lib/super-admin';

/**
 * An App that wanted Universe registered first was given a Client ID and secret by a super admin. When the App stops accepting them, its
 * sign-in answers `invalid_client`: the super admins are told once, with a link to the App's page, where new codes are pasted. Nobody has
 * to remember a date.
 */

const KIND = 'app-codes-ended';
const ofApp = (key: string) => `app-codes:${key}:`;
/** One notice for each client of an App: what is cleared about codes that were replaced is never what was said about the new ones. */
const dedupeKey = (key: string, client: UsedClient) =>
  `${ofApp(key)}${createHash('sha256').update(JSON.stringify([client.clientId, client.clientSecret ?? '', client.tokenUrl])).digest('hex').slice(0, 16)}`;

interface ByHand {
  key: string;
  name: string;
  developerUrl: string | null;
  /** An App with its own page; one added by a super admin is changed from the list of Apps instead. */
  ownPage: boolean;
}

/** The client a sign-in or a renewal was made with. */
export interface UsedClient {
  clientId?: string | null;
  clientSecret?: string | null;
  tokenUrl?: string | null;
}

/** What was kept about a client a super admin typed in, or null for one Orbit registered itself (or none). */
function byHand(authConfig: string | null): (UsedClient & { clientId: string; developerUrl: string | null }) | null {
  if (!authConfig) return null;
  try {
    const config = parseOAuthConfig(decryptApiKey(authConfig)) as (UsedClient & { byHand?: boolean; developerUrl?: string | null }) | null;
    return config?.byHand && config.clientId
      ? { clientId: config.clientId, clientSecret: config.clientSecret, tokenUrl: config.tokenUrl, developerUrl: config.developerUrl ?? null }
      : null;
  } catch {
    return null;
  }
}

/** Whether a kept sign-in runs on codes a super admin typed in. */
export const typedInByHand = (authConfig: string | null): boolean => byHand(authConfig) !== null;

/** The App whose kept codes these are: Client ID, secret and token address together. */
async function appOfClient(used: UsedClient): Promise<ByHand | null> {
  const entries = await prisma.appCatalogEntry.findMany({
    where: { authConfig: { not: null }, OR: [{ ownSignIn: true, ownSignInOn: true }, { access: 'signin', enabled: true }] },
    select: { key: true, name: true, authConfig: true, ownSignIn: true },
  });
  for (const entry of entries) {
    const kept = byHand(entry.authConfig);
    if (entry.key && kept && kept.clientId === used.clientId && kept.tokenUrl === used.tokenUrl && (kept.clientSecret ?? '') === (used.clientSecret ?? '')) {
      return { key: entry.key, name: entry.name, developerUrl: kept.developerUrl, ownPage: entry.ownSignIn };
    }
  }
  return null;
}

/** Called when a sign-in or a renewal was answered `invalid_client`. Never throws: telling is beside the sign-in, not part of it. */
export async function tellCodesEnded(used: UsedClient): Promise<void> {
  if (!used.clientId) return;
  try {
    const app = await appOfClient(used);
    if (!app) return;
    const emails = superAdminEmails();
    if (emails.length === 0) return;
    const admins = await prisma.user.findMany({ where: { OR: emails.map((email) => ({ email: { equals: email, mode: 'insensitive' as const } })) }, select: { id: true } });
    for (const admin of admins) {
      await addNotice({
        userId: admin.id,
        kind: KIND,
        dedupeKey: dedupeKey(app.key, used),
        title: `${app.name} stopped accepting Universe’s codes`,
        body: `People can’t sign in to ${app.name} until new codes are added. ${app.ownPage ? 'Open its page to add them.' : 'On Apps, edit it and add them under Advanced.'}`,
        href: app.ownPage ? `/admin/ai-providers/apps/${encodeURIComponent(app.key)}` : '/admin/ai-providers/apps',
      });
    }
    // New codes may have been saved while this was being written, after they cleared what was said: then it is about codes that are gone.
    // Looked at after the write, so whichever of the two came last removes it
    if (!(await appOfClient(used))) await prisma.userNotice.deleteMany({ where: { kind: KIND, dedupeKey: dedupeKey(app.key, used) } });
  } catch (error) {
    console.error('[Apps sign-in] Could not tell that an App’s codes ended:', error instanceof Error ? error.message : 'unknown');
  }
}

/** For the App's page: the codes it was given are no longer accepted. */
export async function codesEnded(key: string, authConfig: string | null): Promise<{ developerUrl: string | null } | null> {
  const kept = byHand(authConfig);
  if (!kept) return null;
  const told = await prisma.userNotice.count({ where: { kind: KIND, dedupeKey: dedupeKey(key, kept) } });
  return told > 0 ? { developerUrl: kept.developerUrl } : null;
}

/** Codes are being saved: what was said before about these same ones is over, so their next ending is told again. */
export async function forgetCodesEndedOf(key: string, saved: UsedClient, db: Pick<Prisma.TransactionClient, 'userNotice'> = prisma): Promise<void> {
  await db.userNotice.deleteMany({ where: { kind: KIND, dedupeKey: dedupeKey(key, saved) } });
}

/** The App is gone: nothing said about its codes is left. */
export async function forgetCodesEndedFor(key: string, db: Pick<Prisma.TransactionClient, 'userNotice'>): Promise<void> {
  await db.userNotice.deleteMany({ where: { kind: KIND, dedupeKey: { startsWith: ofApp(key) } } });
}

/** New codes are saved: what was said about older ones is over. What may already have been said about the new ones stays. */
export async function forgetCodesEndedBefore(key: string, saved: UsedClient, db: Pick<Prisma.TransactionClient, 'userNotice'> = prisma): Promise<void> {
  await db.userNotice.deleteMany({ where: { kind: KIND, dedupeKey: { startsWith: ofApp(key), not: dedupeKey(key, saved) } } });
}
