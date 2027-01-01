import type { AppConnection, Prisma } from '@prisma/client';
import { getAdapter } from '@/lib/app-adapter';
import { prisma } from '@/lib/db';
import { configuredOrigin } from '@/lib/origin-policy';

/** Only Disconnect writes this record, in the transaction dropping the person's connection.
 * A Brick losing its grant, a replacement or a cascade is not a request to disconnect.
 * An older sign-in with no recorded origin waits for review. No server guesses it made it.
 */
export async function recordDisconnectedSignIn(tx: Prisma.TransactionClient, connection: AppConnection): Promise<boolean> {
  const { id, source, ownerId, providerAccountId, providerToolkit, signInOrigin } = connection;
  if (source !== 'ready_made' || !ownerId || !providerAccountId || !providerToolkit) return false;
  await tx.disconnectedAppSignIn.create({
    data: { connectionId: id, ownerId, toolkit: providerToolkit, providerAccountId, origin: signInOrigin, nextAttempt: signInOrigin ? new Date() : null },
  });
  return true;
}

// The same transaction lock as both ways of connecting a ready-made App. Wait for a connect
// to commit before looking at the references, and keep the lock until the provider answers.
export async function lockReadyMadeApp(tx: Prisma.TransactionClient, ownerId: string, toolkit: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ready-made:${ownerId}:${toolkit}`}, 0))`;
}

const MINUTE = 60_000;
let working = 0;

/** A failed commit leaves the original work due. A repeat after a successful removal can
 * safely get "already gone". No error body, sign-in or account id belongs in a log. */
async function finish(connectionId: string, origin: string, now: Date) {
  const adapter = getAdapter();
  if (!adapter?.removeDisconnectedSignIn || working >= 3) return;
  const remove = adapter.removeDisconnectedSignIn;
  working++;
  try {
    await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ connection_id: string }[]>`
        SELECT connection_id FROM disconnected_app_sign_ins WHERE connection_id = ${connectionId}
          AND origin = ${origin} AND next_attempt <= ${now} FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return;
      const work = await tx.disconnectedAppSignIn.findUniqueOrThrow({ where: { connectionId } });
      await lockReadyMadeApp(tx, work.ownerId, work.toolkit);
      const inUse = await tx.appConnection.findFirst({ where: { providerAccountId: work.providerAccountId }, select: { id: true } });
      const outcome = inUse ? 'kept' : await remove(work.providerAccountId).catch(() => 'retry' as const);
      if (outcome === 'kept' || outcome === 'gone') {
        await tx.disconnectedAppSignIn.delete({ where: { connectionId } });
        return;
      }
      const delay = Math.min(24 * 60, 2 ** work.attempts) * MINUTE;
      const nextAttempt = outcome === 'review' ? null : new Date(now.getTime() + delay);
      await tx.disconnectedAppSignIn.update({ where: { connectionId }, data: { attempts: { increment: 1 }, nextAttempt } });
      if (!nextAttempt || work.attempts === 4) console.error('[Apps] A disconnected sign-in needs attention.');
    }, { timeout: 15_000 });
  } catch {
    console.error('[Apps] Could not finish a disconnected sign-in. It remains queued.');
  } finally {
    working--;
  }
}

export async function finishDisconnectedSignIn(connectionId: string) {
  const origin = configuredOrigin();
  if (!origin) return;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([finish(connectionId, origin, new Date()), new Promise<void>((resolve) => { deadline = setTimeout(resolve, 1000); })]);
  } finally {
    clearTimeout(deadline);
  }
}

export async function retryDisconnectedSignIns(now = new Date()) {
  const origin = configuredOrigin();
  if (!origin) return;
  const due = await prisma.disconnectedAppSignIn.findMany({
    where: { origin, nextAttempt: { lte: now } }, orderBy: { nextAttempt: 'asc' }, take: 50, select: { connectionId: true },
  });
  for (const { connectionId } of due) await finish(connectionId, origin, now);
}

const timers = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;
const sweep = Symbol.for('universe.apps.disconnected-sign-ins');

export function startDisconnectedSignIns() {
  if (timers[sweep]) return;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await retryDisconnectedSignIns();
    } catch {
      console.error('[Apps] Could not check disconnected sign-ins.');
    } finally {
      busy = false;
    }
  }, MINUTE);
  timer.unref?.();
  timers[sweep] = timer;
}
