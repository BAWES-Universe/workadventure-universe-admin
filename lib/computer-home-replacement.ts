import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { computersArePaused } from '@/lib/capability-pause';
import type { ComputerProvider } from '@/lib/computer-provider';
import { openPowerOpOf, rowLockWait } from '@/lib/computer-power';

type Provider = ComputerProvider & Required<Pick<ComputerProvider, 'homeRevision' | 'homeLauncher' | 'freshHomeOpen' | 'confirmRemoved'>>;
function canInspect(provider: ComputerProvider): provider is Provider {
  return !!(provider.homeRevision && provider.homeLauncher && provider.freshHomeOpen && provider.confirmRemoved);
}
type Outcome = 'current' | 'unknown' | 'deferred' | 'replaced';
type Claim = { oldRef: string; revision: number; step: 'pending' | 'removing' | 'creating'; machine: string };
type Db = Prisma.TransactionClient;

async function stopped(db: Db) {
  const row = await db.appSetting.findUnique({ where: { key: 'computer-wind-down' } });
  return (row?.value as { on?: boolean } | null)?.on === true || await computersArePaused(db);
}

/**
 * Admission takes this same computer row before writing running. Lock the exact provider reference and
 * owner too. A second worker skips a busy row. The durable renewing state protects gaps between steps,
 * including a restart after a delete was sent but before its acknowledgement was recorded.
 */
async function lockClaim(tx: Db, botId: string, provider: Provider): Promise<Claim | null> {
  const [item] = await tx.$queryRaw<Claim[]>`
    SELECT r.old_ref AS "oldRef", r.revision, r.step, c.machine
    FROM computer_home_replacements r
    JOIN brick_computers c ON c.bot_id = r.bot_id AND c.provider_ref = r.old_ref
    JOIN bots b ON b.id = r.bot_id AND b.owner_id = r.owner_id
    WHERE r.bot_id = ${botId} AND c.provider = ${provider.kind} AND c.enabled
      AND b.deleted_at IS NULL AND b.gone_at IS NULL AND b.room_id IS NULL
      AND c.control_state = 'agent' AND c.turn_unproven_since IS NULL
      AND c.park_pending_job_id IS NULL AND NOT c.park_pending_wipe AND c.pack_stage IS NULL
      AND c.clean_claimed_at IS NULL AND c.rest_claimed_at IS NULL AND c.files_claimed_at IS NULL
    FOR UPDATE OF c, b, r SKIP LOCKED`;
  if (!item || await stopped(tx) || await openPowerOpOf(tx, item.oldRef)) return null;
  // Pending handovers also need their old files until the ending is closed.
  const active = await tx.computerJob.count({ where: { botId, OR: [
    { status: { in: ['running', 'waiting'] } }, { status: 'done', writes: true, endClosedAt: null },
  ] } });
  if (active > 0) return null;
  if (item.step === 'pending' ? !['resting', 'stopped', 'working'].includes(item.machine) : item.machine !== 'renewing') return null;
  return item;
}

async function advance(tx: Db, botId: string, provider: Provider): Promise<Outcome | 'next'> {
  const item = await lockClaim(tx, botId, provider);
  if (!item) return 'deferred';
  const { oldRef, revision, step } = item;
  const forget = () => tx.$executeRaw`DELETE FROM computer_home_replacements WHERE bot_id = ${botId}`;
  const stillMine = async () => (await lockClaim(tx, botId, provider)) !== null;

  if (step === 'creating') {
    if (provider.replacementReady && !(await provider.replacementReady())) return 'deferred';
    // create() adopts a machine already made for this Brick, including one whose reply was lost.
    const { ref } = await provider.create(botId);
    if (ref === oldRef) return 'deferred';
    try {
      const fresh = await provider.homeRevision(botId, ref);
      if (!fresh || fresh === 'gone' || fresh.revision !== fresh.current) return 'deferred';
      await provider.wake(ref, { stillMine });
      await provider.ready(ref, { stillMine });
      if (await provider.homeLauncher(ref) !== 'home' || !(await provider.freshHomeOpen(ref))) return 'deferred';
    } finally {
      await provider.rest(ref);
    }
    await tx.brickComputer.update({ where: { botId }, data: {
      providerRef: ref, machine: 'resting', madeAt: new Date(), makeTriedAt: new Date(),
      markBootId: null, markTicks: null, wakeEpoch: { increment: 1 }, controlEpoch: { increment: 1 },
    } });
    await forget();
    return 'replaced';
  }

  const seen = await provider.homeRevision(botId, oldRef);
  if (seen !== 'gone') {
    if (!seen || seen.revision !== revision || seen.revision >= seen.current) {
      if (step === 'removing') return 'deferred';
      await forget();
      return 'unknown';
    }
    // Inspect before issuing removal and again on every retry. A lower template revision alone is
    // insufficient. A computer with Home on an older image follows the ordinary non-destructive path.
    let removalSent = false;
    try {
      await provider.wake(oldRef, { stillMine });
      const launcher = await provider.homeLauncher(oldRef);
      if (launcher !== 'pre_home') {
        if (step === 'removing') return 'deferred';
        await forget();
        return launcher === 'home' ? 'current' : 'unknown';
      }
      if (step === 'pending') {
        await tx.brickComputer.update({ where: { botId }, data: { machine: 'renewing', wakeEpoch: { increment: 1 } } });
        await tx.$executeRaw`UPDATE computer_home_replacements SET step = 'removing' WHERE bot_id = ${botId}`;
        return 'next';
      }
      // Last look under both row locks after the provider waits. Never target all machines or use the
      // result of a name search. A timed-out transaction cannot pass this check.
      if (provider.replacementReady && !(await provider.replacementReady())) return 'deferred';
      const latest = await provider.homeRevision(botId, oldRef);
      if (!latest || latest === 'gone' || latest.revision !== revision || latest.current <= revision || !(await stillMine())) return 'deferred';
      await provider.remove(oldRef);
      removalSent = true;
    } finally {
      if (!removalSent && item.machine !== 'working') await provider.rest(oldRef);
    }
  }
  if (step !== 'removing' || await provider.confirmRemoved(oldRef) !== 'gone') return 'deferred';
  await tx.$executeRaw`UPDATE computer_home_replacements SET step = 'creating' WHERE bot_id = ${botId}`;
  return 'next';
}

async function resume(botId: string, provider: Provider): Promise<Outcome> {
  try {
    // At most one transition per stage. Use the same lock budget as a leader's stop in computer-power.
    let result: Outcome | 'next';
    do {
      result = await prisma.$transaction((tx) => advance(tx, botId, provider), rowLockWait());
    } while (result === 'next');
    return result;
  } catch {
    // Keep the claim. A later sweep can resolve even an ambiguous removal or an interrupted create.
  }
  return 'deferred';
}

type Candidate = { botId: string; providerRef: string | null; machine: string };
export async function ensureComputerHome(row: Candidate, provider: ComputerProvider, ownerId: string | null): Promise<Outcome> {
  if (!row.providerRef || !ownerId || !canInspect(provider)) return row.machine === 'renewing' ? 'deferred' : 'unknown';
  if (row.machine === 'renewing') return resume(row.botId, provider);
  const image = await provider.homeRevision(row.botId, row.providerRef).catch(() => null);
  if (!image || image === 'gone') return 'unknown';
  if (image.revision >= image.current) return 'current';
  // Snapshot who owns the machine before it is queued. A stale request never follows an owner or reference change.
  await prisma.$executeRaw`
    INSERT INTO computer_home_replacements (bot_id, owner_id, old_ref, revision)
    SELECT c.bot_id, b.owner_id, c.provider_ref, ${image.revision} FROM brick_computers c JOIN bots b ON b.id = c.bot_id
    WHERE c.bot_id = ${row.botId} AND c.provider_ref = ${row.providerRef} AND c.provider = ${provider.kind}
      AND b.owner_id = ${ownerId} AND b.deleted_at IS NULL AND b.gone_at IS NULL AND b.room_id IS NULL
    ON CONFLICT DO NOTHING`;
  return resume(row.botId, provider);
}

/** Sweeps revisit requested machines, never scan or wake the entire fleet. */
export async function retryHomeReplacements(provider: ComputerProvider | null, batch: number): Promise<void> {
  if (!provider || !canInspect(provider)) return;
  const rows = await prisma.$queryRaw<{ botId: string }[]>`
    SELECT r.bot_id AS "botId" FROM computer_home_replacements r JOIN brick_computers c ON c.bot_id = r.bot_id
    WHERE c.provider = ${provider.kind} ORDER BY r.tried_at, r.bot_id LIMIT ${batch}`;
  for (const { botId } of rows) {
    await prisma.$executeRaw`UPDATE computer_home_replacements SET tried_at = CURRENT_TIMESTAMP WHERE bot_id = ${botId}`;
    await resume(botId, provider);
  }
}

/** Counts only. Inspection reads metadata without waking. Only the separate owner operation requests repairs. */
export async function homeFleet(provider: ComputerProvider, action: 'count' | 'repair', outcomes?: Partial<Record<Outcome, number>>) {
  if (!canInspect(provider)) throw new Error('home_inspection_unavailable');
  const counts: Record<string, number> = {};
  const rows = await prisma.brickComputer.findMany({
    where: { provider: provider.kind, providerRef: { not: null } },
    select: { botId: true, providerRef: true, machine: true, bot: { select: { ownerId: true } } },
  });
  for (const row of rows) {
    const image = await provider.homeRevision(row.botId, row.providerRef!).catch(() => null);
    const revision = image && image !== 'gone' ? String(image.revision) : 'unknown';
    counts[revision] = (counts[revision] ?? 0) + 1;
    if (action === 'repair') {
      const result = await ensureComputerHome(row, provider, row.bot.ownerId).catch(() => 'deferred' as const);
      if (outcomes) outcomes[result] = (outcomes[result] ?? 0) + 1;
    }
  }
  return counts;
}
