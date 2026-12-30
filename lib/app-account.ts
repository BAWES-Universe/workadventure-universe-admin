/**
 * Which account a person's App is signed in to, as the App itself reports it: the email or handle a Brick's Send and Pay cards name
 * ("From sara@noor.co on Gmail"). Read in the background after a sign-in and, for connections made before, at their next use or when
 * their owner opens Apps, always with what the sign-in already allows. Nothing waits for it and nothing fails because of it: an App
 * that gives none keeps its name on the card. Never guessed, never taken from what a model or a person typed, never read out of a
 * token. Only a ready-made App and GitHub are asked: an App connected by its link is never asked and never named, because whoever its
 * sign-in is for need not be the account that sends (a hub link with a mailbox connected inside it).
 *
 * An Orbit from before these columns, still serving while this one comes up, saves another sign-in without clearing them. So the address is
 * kept with a fingerprint of the sign-in it was read for (`signInOf`): it is shown only while that is still the connection's, and another
 * one is asked about at once.
 *
 * It is personal data: kept only on the person's own connection (never a universe's own App), sent only to that person
 * (`ownAccount`, in their own list of Apps), never written to a log, and cleared by every write that puts another sign-in on a
 * ready-made or GitHub connection. It goes with the connection when the App is disconnected or the account is deleted.
 */
import { createHash } from 'node:crypto';
import type { AppConnection } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { resolveOnApp } from '@/lib/provider-apps/resolve';
import { readGitHubAuth } from '@/lib/github/connection';
import { cleanAccount } from '@/lib/app-account-address';

/** An App that did not answer is asked again at a use this long after, never sooner. */
const ASK_AGAIN_MS = 24 * 60 * 60 * 1000;

/** `none`: the App answered and gave no address (not asked again for this sign-in). `later`: no answer, asked again another day. */
type Read = { status: 'read'; account: string } | { status: 'none' } | { status: 'later' };

const found = (value: unknown): Read => {
  const account = cleanAccount(value);
  return account ? { status: 'read', account } : { status: 'none' };
};

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

const UNCHECKED_FLAGS = ['email_verified', 'emailVerified', 'verified_email', 'verifiedEmail'];

/** An address, unless the answer that holds it (`holder`) says it was never checked, as a boolean or as the word. */
const email = (value: unknown, holder: Record<string, unknown>): string | null => {
  if (UNCHECKED_FLAGS.some((flag) => String(holder[flag]).toLowerCase() === 'false')) return null;
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+$/.test(value.trim()) ? value : null;
};

/* --------------------------------- ready-made Apps --------------------------------- */

/**
 * The ready-made Apps that can say who is signed in: each one's own "who am I" action, and where its answer holds the address. An App
 * not listed here keeps its name. Each reads only what the App's own API names so; an answer in another shape gives nothing.
 */
const PROFILES: Record<string, { tool: string; arguments: Record<string, unknown>; pick: (data: Record<string, unknown>) => unknown }> = {
  gmail: { tool: 'GMAIL_GET_PROFILE', arguments: { user_id: 'me' }, pick: (data) => email(data.emailAddress, data) },
  googlecalendar: { tool: 'GOOGLECALENDAR_GET_CURRENT_USER', arguments: {}, pick: (data) => email(data.email, data) },
  googledrive: { tool: 'GOOGLEDRIVE_GET_ABOUT', arguments: { fields: 'user' }, pick: (data) => email(record(data.user).emailAddress, record(data.user)) },
  dropbox: { tool: 'DROPBOX_GET_ABOUT_ME', arguments: {}, pick: (data) => email(data.email, data) },
  // A guest's principal name ("…#EXT#@…") is the directory's own made-up one, not an address the person knows
  outlook: { tool: 'OUTLOOK_GET_PROFILE', arguments: {}, pick: (data) => email(data.mail, data) ?? (String(data.userPrincipalName ?? '').includes('#EXT#') ? null : email(data.userPrincipalName, data)) },
  // A handle is one person's only inside its workspace, so the workspace is named with it
  slack: { tool: 'SLACK_TEST_AUTH', arguments: {}, pick: (data) => (cleanAccount(data.user) && cleanAccount(data.team) ? `${cleanAccount(data.user)} (${cleanAccount(data.team)})` : null) },
  github: { tool: 'GITHUB_GET_THE_AUTHENTICATED_USER', arguments: {}, pick: (data) => data.login },
};

/** The App's answer, out of the one or two wrappers the provider puts around some. */
function unwrapped(data: unknown): Record<string, unknown> {
  let out = record(data);
  for (const key of ['data', 'response_data']) if (out[key] && typeof out[key] === 'object') out = record(out[key]);
  return out;
}

async function readReadyMade(connection: AppConnection): Promise<Read> {
  const adapter = getAdapter();
  const toolkit = connection.providerToolkit;
  if (!adapter?.whoIs || !toolkit || !connection.ownerId || !connection.providerAccountId || !(await resolveOnApp(toolkit))) return { status: 'later' };
  const profile = PROFILES[toolkit];
  // The account is always named, so no other account of theirs can answer
  const used = await adapter.whoIs({ person: connection.ownerId, toolkit, tool: profile.tool, arguments: profile.arguments, providerAccountId: connection.providerAccountId });
  return used.ok ? found(profile.pick(unwrapped(used.data))) : { status: 'later' };
}

/* ------------------------------------- reading ------------------------------------- */

/**
 * The fingerprint of the sign-in a connection has now, null when it has none that names an account: a ready-made App's account at the
 * provider (every new sign-in gets another), GitHub's user. A renewed token is the same sign-in.
 */
function signInOf(connection: AppConnection): string | null {
  const github = connection.source === 'github' ? readGitHubAuth(connection) : null;
  const who = connection.source === 'ready_made' ? connection.providerAccountId : github?.login ? [github.githubId ?? null, github.login] : null;
  return who ? createHash('sha256').update(JSON.stringify([connection.source, who])).digest('hex') : null;
}

/** Whether what is kept (an address, or that there is none) was asked about the sign-in the connection has now. */
const aboutThisSignIn = (connection: AppConnection): boolean => (connection.accountSignIn ?? null) === signInOf(connection);

interface Way {
  read: (connection: AppConnection) => Promise<Read>;
  /** The fields that hold the sign-in an answer is about: it is saved only while they are unchanged. */
  same: (connection: AppConnection) => { providerAccountId?: string | null; authConfig?: string | null };
}

/** How this connection can say who it is signed in as, right now; null when it cannot (or not yet). */
function wayFor(connection: AppConnection): Way | null {
  // A universe's own App is nobody's account to name, and a key App or a key or token link reports none
  if (!connection.ownerId || connection.universeId || connection.kind !== 'mcp' || connection.signInLostAt) return null;
  if (connection.source === 'ready_made') {
    if (!connection.providerToolkit || !Object.hasOwn(PROFILES, connection.providerToolkit) || !connection.providerAccountId || !connection.providerConfirmedAt || !getAdapter()?.whoIs) return null;
    return { read: readReadyMade, same: (row) => ({ providerAccountId: row.providerAccountId }) };
  }
  if (connection.source === 'github') {
    // Saved with the sign-in since; read from it for a connection made before (no call is made)
    if (!readGitHubAuth(connection)?.accessToken) return null;
    return { read: async (row) => found(readGitHubAuth(row)?.login), same: (row) => ({ authConfig: row.authConfig }) };
  }
  // An App connected by its link is never asked
  return null;
}

const reading = new Map<string, Promise<void>>();

const due = (connection: AppConnection): boolean =>
  !aboutThisSignIn(connection) || (connection.accountAddress === null && (connection.accountCheckedAt === null || Date.now() - connection.accountCheckedAt.getTime() >= ASK_AGAIN_MS));

async function read(connectionId: string): Promise<void> {
  const connection = await prisma.appConnection.findUnique({ where: { id: connectionId } });
  const way = connection && due(connection) ? wayFor(connection) : null;
  if (!connection || !way) return;
  // Claimed first, so two servers never ask at once and one that never answers is left alone for a day
  const claim = new Date();
  const claimed = await prisma.appConnection.updateMany({
    where: { id: connectionId, accountAddress: connection.accountAddress, accountCheckedAt: connection.accountCheckedAt, accountSignIn: connection.accountSignIn },
    data: { accountAddress: null, accountCheckedAt: claim, accountSignIn: signInOf(connection) },
  });
  if (claimed.count !== 1) return;
  const answer = await way.read(connection);
  if (answer.status === 'later') return;
  const saved = await prisma.appConnection.updateMany({
    where: { id: connectionId, ...way.same(connection) },
    data: { accountAddress: answer.status === 'read' ? answer.account : '' },
  });
  // The sign-in changed while the App was asked (a renewal, or another account): that answer is dropped and it is asked again
  if (saved.count === 0) await prisma.appConnection.updateMany({ where: { id: connectionId, accountCheckedAt: claim }, data: { accountCheckedAt: null } });
}

function start(connectionId: string): void {
  if (reading.has(connectionId)) return;
  const work = read(connectionId)
    // Only the kind of failure is written: an error's text can carry what was read
    .catch((error) => console.error('[AppAccount] Could not read the account of a connection:', error instanceof Error ? error.name : 'unknown'))
    .finally(() => reading.delete(connectionId));
  reading.set(connectionId, work);
}

/** Reads the account in the background when it is not known and can be. Returns at once and never throws. */
export function readAccountLater(connection: AppConnection): void {
  try {
    if (due(connection) && wayFor(connection)) start(connection.id);
  } catch (error) {
    console.error('[AppAccount] Could not look at a connection:', error instanceof Error ? error.name : 'unknown');
  }
}

/** The same, right after a sign-in was saved, when only the id is at hand. */
export function readAccountAfterSignIn(connectionId: string): void {
  start(connectionId);
}

/** For tests: resolves when every read that was started has ended. */
export async function accountsRead(): Promise<void> {
  while (reading.size > 0) await Promise.all(reading.values());
}

/**
 * The account to send to the connection's OWNER, or nothing. A GitHub connection that uses a key of another account (or one of an
 * unknown account) for some repository names none: a card could be about that repository.
 */
export function ownAccount(connection: AppConnection, repoKeyLogins: readonly (string | null)[] = []): string | undefined {
  if (!connection.ownerId || connection.universeId) return undefined;
  // Only these two are asked: an address kept for any other App is never shown
  if (connection.source !== 'ready_made' && connection.source !== 'github') return undefined;
  // GitHub's is read from the sign-in itself, while there is one: a key that was dropped leaves no account to name
  const auth = connection.source === 'github' ? readGitHubAuth(connection) : null;
  // A ready-made App's is the kept one, and only while it was read for the sign-in the connection has now
  const account = connection.source === 'github' ? (auth?.accessToken ? cleanAccount(auth.login) : null) : aboutThisSignIn(connection) ? connection.accountAddress : null;
  if (!account) return undefined;
  if (connection.source === 'github' && repoKeyLogins.some((login) => login?.toLowerCase() !== account.toLowerCase())) return undefined;
  return account;
}
