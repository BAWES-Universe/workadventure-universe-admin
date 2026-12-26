import * as Sentry from '@sentry/nextjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { readGitHubAuth, revokeGitHub } from '@/lib/github/connection';
import { decryptApiKey } from '@/lib/encryption';
import { parseOAuthConfig } from '@/lib/mcp/oauth-token';
import { revokeAtApp } from '@/lib/mcp/revoke';
import { accountStore } from '@/lib/account/file-store';
import { postHogIngestHost } from '@/lib/artifact-analytics/events';
import { askChat, ChatNotTheirs, type ChatTask } from '@/lib/account/chat';

/**
 * What an erased account leaves outside Orbit's database: sign-ins to take back at Apps, the person at PostHog, the list of
 * erased accounts in storage. Each is written down before the rows go and tried again until it works, with growing waits. One
 * that keeps failing stays listed for an admin (GET /api/admin/account-deletions) and is reported to Sentry, never dropped.
 */
export type Cleanup =
  | { kind: 'app-signin'; payload: { authType: string; authConfig: string } }
  | { kind: 'github-signin'; payload: { authConfig: string } }
  | { kind: 'app-account'; payload: { providerAccountId: string } }
  | { kind: 'posthog'; payload: { distinctIds: string[] } }
  | { kind: 'chat-account'; payload: ChatTask };

const MINUTE = 60_000;
const LONGEST_WAIT = 24 * 60 * MINUTE;
/** From this many failed tries on, each failure is reported. */
const LOUD_AFTER = 5;

export function queueCleanups(tx: Prisma.TransactionClient, code: string, tasks: Cleanup[], now: Date) {
  if (tasks.length === 0) return Promise.resolve({ count: 0 });
  return tx.accountCleanup.createMany({ data: tasks.map((task) => ({ code, kind: task.kind, payload: task.payload as Prisma.InputJsonValue, nextTryAt: now })) });
}

/** PostHog's own API for erasing people and what was recorded of them. */
async function erasePostHog(distinctIds: string[]): Promise<void> {
  const key = process.env.POSTHOG_PERSONAL_API_KEY?.trim();
  const project = process.env.POSTHOG_PROJECT_ID?.trim();
  // The same region the events go to; its API is at the address without the `i.`
  const host = postHogIngestHost().replace('.i.posthog.com', '.posthog.com');
  if (!key || !project) throw new Error('posthog_not_set_up: POSTHOG_PERSONAL_API_KEY and POSTHOG_PROJECT_ID are needed to erase a person there');
  const response = await fetch(`${host}/api/projects/${encodeURIComponent(project)}/persons/bulk_delete/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ distinct_ids: distinctIds, delete_events: true }),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`PostHog answered ${response.status}`);
}

/**
 * "Keep my account" takes the lock's row back, but a lock already on its way may land after the unlock, also when its answer was
 * lost. So another unlock is written down, to be tried until it works, unless they asked to be deleted again meanwhile.
 */
async function unlockIfKept(id: string, code: string, lock: ChatTask): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const [person] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "users" WHERE "uuid" = ${lock.subject} FOR UPDATE`;
    if (!person || (await tx.accountCleanup.count({ where: { id } })) > 0) return;
    if (await tx.accountDeletion.findUnique({ where: { userId: person.id }, select: { userId: true } })) return;
    await queueCleanups(tx, code, [{ kind: 'chat-account', payload: { ...lock, action: 'unlock' } }], new Date());
  });
}

/**
 * Throws when it has to be tried again. Returns when it is done, or when there is nothing anyone could do there; 'working'
 * when it was started and takes a while.
 */
async function run(id: string, code: string, task: Cleanup): Promise<'working' | void> {
  if (task.kind === 'chat-account') {
    try {
      const { state, roomsLeft } = await askChat(task.payload);
      // Asking again would not change it: it is written down for whoever runs the chat server
      if (roomsLeft > 0) {
        console.error(`[Account] A chat account was closed, but ${roomsLeft} room(s) still show the name or picture. Account:`, code);
        Sentry.captureException(new Error('A closed chat account is still named in some rooms'), { tags: { area: 'account', step: 'cleanup' }, extra: { account: code, rooms: roomsLeft } });
      }
      return state === 'working' ? 'working' : undefined;
    } finally {
      if (task.payload.action === 'lock') await unlockIfKept(id, code, task.payload);
    }
  }
  if (task.kind === 'app-signin') {
    const config = parseOAuthConfig(decryptApiKey(task.payload.authConfig)) as { revocationUrl?: unknown; accessToken?: string; refreshToken?: string } | null;
    // An App that named no way to take a sign-in back: there is nothing to call
    if (task.payload.authType !== 'oauth' || typeof config?.revocationUrl !== 'string' || !(config.accessToken || config.refreshToken)) return;
    if (!(await revokeAtApp(task.payload))) throw new Error('The App did not take the sign-in back');
    return;
  }
  if (task.kind === 'github-signin') {
    const auth = readGitHubAuth(task.payload);
    // A key the person pasted is theirs: only they can delete it at GitHub
    if (!auth?.accessToken || auth.ownKey) return;
    if (!(await revokeGitHub({ source: 'github', authConfig: task.payload.authConfig }))) throw new Error('GitHub did not take the sign-in back');
    return;
  }
  if (task.kind === 'app-account') {
    const adapter = getAdapter();
    if (!adapter?.endConnectedAccount) throw new Error('The App company is not set up on this Orbit');
    if (!(await adapter.endConnectedAccount(task.payload.providerAccountId))) throw new Error('The App company did not end the connection');
    return;
  }
  if (task.kind === 'posthog') return erasePostHog(task.payload.distinctIds);
}

/** `only`: one account's steps of one kind, for what should not wait for the next pass. */
export async function runCleanups(now: Date = new Date(), batch = 50, only?: { code: string; kind: Cleanup['kind'] }): Promise<{ done: number; failed: number }> {
  const rows = await prisma.accountCleanup.findMany({ where: { doneAt: null, nextTryAt: { lte: now }, ...only }, orderBy: { nextTryAt: 'asc' }, take: batch });
  let done = 0;
  let failed = 0;
  for (const row of rows) {
    const wait = Math.min(LONGEST_WAIT, MINUTE * 2 ** Math.min(row.attempts + 1, 11));
    // Claimed by moving its next try on, so two Orbits do not make the same call
    const claimed = await prisma.accountCleanup.updateMany({ where: { id: row.id, nextTryAt: row.nextTryAt, doneAt: null }, data: { nextTryAt: new Date(now.getTime() + wait), attempts: { increment: 1 } } });
    if (claimed.count !== 1) continue;
    try {
      if ((await run(row.id, row.code, { kind: row.kind, payload: row.payload } as Cleanup)) === 'working') {
        // Not a failure: asked again in a minute, and the waits do not grow
        await prisma.accountCleanup.updateMany({ where: { id: row.id }, data: { nextTryAt: new Date(now.getTime() + MINUTE), attempts: row.attempts, lastError: null } });
        continue;
      }
      // Nothing of the person is kept once it is done: the whole row goes
      await prisma.accountCleanup.deleteMany({ where: { id: row.id } });
      done += 1;
    } catch (error) {
      // Asking again cannot change it by itself (the tries allow for a mistake at the chat server being put right)
      if (error instanceof ChatNotTheirs && row.attempts + 1 >= LOUD_AFTER) {
        const { action } = row.payload as unknown as ChatTask;
        // A removal is not done, so it stays on the admin's list and is asked again daily: somebody who runs the chat server
        // can tie the person's sign-in to the account, or an admin says it is not theirs (DELETE there). A lock or unlock of it has nothing left to do
        if (action === 'keep' || action === 'erase') {
          await prisma.accountCleanup.updateMany({ where: { id: row.id }, data: { lastError: error.message, nextTryAt: new Date(now.getTime() + LONGEST_WAIT) } });
        } else {
          await prisma.accountCleanup.deleteMany({ where: { id: row.id } });
        }
        if (row.attempts + 1 === LOUD_AFTER) {
          console.error('[Account] A chat account could not be shown to be theirs, so it was left as it is. Account:', row.code);
          Sentry.captureException(new Error('A chat account was left as it is: it could not be shown to be the person’s'), { tags: { area: 'account', step: 'cleanup' }, extra: { account: row.code } });
        }
        failed += 1;
        continue;
      }
      failed += 1;
      const message = error instanceof Error ? error.message.slice(0, 200) : 'unknown';
      await prisma.accountCleanup.updateMany({ where: { id: row.id }, data: { lastError: message } });
      console.error(`[Account] A clean-up (${row.kind}) failed and will be tried again:`, message);
      if (row.attempts + 1 >= LOUD_AFTER) Sentry.captureException(new Error(`Account clean-up still failing: ${row.kind}`), { tags: { area: 'account', step: 'cleanup' }, extra: { attempts: row.attempts + 1, message } });
    }
  }
  return { done, failed };
}
