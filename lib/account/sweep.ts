import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { retireFiles } from '@/lib/artifact-service';
import { artifactFiles } from '@/lib/artifact-storage';
import { eraseAccount } from '@/lib/account/erase';
import { makeFile, removeExpiredFiles } from '@/lib/account/file';
import { runCleanups } from '@/lib/account/cleanup';

/**
 * The account work nobody is waiting on a page for: files being made, accounts whose days are over, what is still to delete
 * outside. One pass a minute; everything in it is claimed before it is done, so several Orbits can run it.
 */
const EVERY_MS = 60_000;
const BATCH = 10;

async function step(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'account', step: name } });
    console.error(`[Account] The ${name} step of the sweep failed:`, error instanceof Error ? error.message : 'unknown');
  }
}

export async function sweepAccounts(now: Date = new Date()): Promise<void> {
  await step('files', async () => {
    const wanted = await prisma.accountFile.findMany({ where: { status: 'making', OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] }, orderBy: { requestedAt: 'asc' }, take: BATCH, select: { userId: true } });
    for (const { userId } of wanted) await makeFile(userId, now);
  });
  await step('erase', async () => {
    const due = await prisma.accountDeletion.findMany({ where: { dueAt: { lte: now }, OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] }, orderBy: { dueAt: 'asc' }, take: BATCH, select: { userId: true } });
    for (const { userId } of due) await eraseAccount(userId, now);
  });
  await step('cleanups', () => runCleanups(now));
  await step('expired', async () => {
    await removeExpiredFiles(now);
    await prisma.accountConfirmation.deleteMany({ where: { expiresAt: { lte: now } } });
    if (await prisma.artifactRetiredFile.count()) await retireFiles({ files: artifactFiles, now });
  });
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startAccountSweep(): void {
  if (timer) return;
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void sweepAccounts().finally(() => {
      running = false;
    });
  }, EVERY_MS);
  timer.unref?.();
}
