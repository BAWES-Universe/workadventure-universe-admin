import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { computersArePaused } from '@/lib/capability-pause';
import type { ComputerProvider } from '@/lib/computer-provider';
import { openPowerOpOf, recordPowerOpIn, rowLockWait, underPowerOp } from '@/lib/computer-power';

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
  // Pending handovers also need their old files until the ending is closed. A paused job is stored as queued with at least one
  // pause: its sign-ins are put away on this machine (or are being), and it carries on here, so it holds the machine like a running one.
  const active = await tx.computerJob.count({ where: { botId, OR: [
    { status: { in: ['running', 'waiting'] } }, { status: 'done', writes: true, endClosedAt: null },
    { status: 'queued', OR: [{ queuedFor: 'paused' }, { pauses: { gt: 0 } }, { pauseRows: { some: { signInsKept: true } } }] },
  ] } });
  if (active > 0) return null;
  if (item.step === 'pending' ? !['resting', 'stopped', 'working'].includes(item.machine) : item.machine !== 'renewing') return null;
  return item;
}

async function advance(tx: Db, botId: string, provider: Provider, sleep: { ref?: string }): Promise<Outcome | 'next'> {
  const item = await lockClaim(tx, botId, provider);
  if (!item) return 'deferred';
  const { oldRef, revision, step } = item;
  const forget = () => tx.$executeRaw`DELETE FROM computer_home_replacements WHERE bot_id = ${botId}`;
  const stillMine = async () => (await lockClaim(tx, botId, provider)) !== null;

  if (step === 'creating') {
    if (provider.replacementReady && !(await provider.replacementReady())) return 'deferred';
    // create() adopts a machine already made for this Brick, including one whose reply was lost.
    const { ref } = await provider.create(botId);
    // An adopted machine can still have a sleep in flight from an earlier, incomplete inspection.
    if (ref === oldRef || await openPowerOpOf(tx, ref)) return 'deferred';
    try {
      // A machine that is missing, or is not this Brick's, is never woken. A revision behind the current one is not a reason to stop here: a
      // machine whose creation was interrupted can come up to the current revision while it becomes ready, so it is read again after that.
      const made = await provider.homeRevision(botId, ref);
      if (!made || made === 'gone') return 'deferred';
      await provider.wake(ref, { stillMine });
      await provider.ready(ref, { stillMine });
      const fresh = await provider.homeRevision(botId, ref);
      if (!fresh || fresh === 'gone' || fresh.revision !== fresh.current) return 'deferred';
      if (await provider.homeLauncher(ref) !== 'home' || !(await provider.freshHomeOpen(ref))) return 'deferred';
    } catch {
      return 'deferred';
    } finally {
      sleep.ref = ref;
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
        // The old machine's saved copy is kept apart before anything is removed: the next ordinary save from the fresh disk replaces the Brick's
        // own saved copy, and this one must outlive that. A copy that could not be kept stops the repair here, nothing removed.
        await provider.keepPredecessorCopy?.(botId, oldRef);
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
    } catch {
      // Provider failure during inspection leaves the request for another pass.
      return 'deferred';
    } finally {
      if (!removalSent && item.machine !== 'working') sleep.ref = oldRef;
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
      // Commit the sleep under the same row lock as the decision. An expired transaction cannot
      // dispatch it. A slow provider no longer outlives a lock that was the only bar to admission.
      const stage = await prisma.$transaction(async (tx) => {
        const sleep: { ref?: string } = {};
        const outcome = await advance(tx, botId, provider, sleep);
        const ref = sleep.ref;
        const rest = ref ? { ref, id: await recordPowerOpIn(tx, botId, ref, 'rest', 'home') } : null;
        return { outcome, rest };
      }, rowLockWait());
      const { rest } = stage;
      if (rest) {
        await underPowerOp(rest.id, async () => {
          await provider.rest(rest.ref);
          await provider.awake(rest.ref).catch(() => undefined);
        });
      }
      result = stage.outcome;
    } while (result === 'next');
    return result;
  } catch {
    // Keep the claim. A later sweep can resolve even an ambiguous removal or an interrupted create.
  }
  return 'deferred';
}

/**
 * A waiting request (`pending`) is a promise about one owner and one machine. When the Brick has another owner or another machine now, or is
 * deleted, it is dropped. Nothing was changed on the machine at that step, so dropping it is safe; later steps are never dropped here. A Brick whose
 * request was dropped is not replaced in the same run: a request never follows a change of owner or machine, the next run starts a new one.
 */
async function clearStalePending(): Promise<Set<string>> {
  const dropped = await prisma.$queryRaw<Array<{ bot_id: string }>>`
    DELETE FROM computer_home_replacements r
    WHERE r.step = 'pending' AND NOT EXISTS (
      SELECT 1 FROM brick_computers c JOIN bots b ON b.id = c.bot_id
      WHERE c.bot_id = r.bot_id AND c.provider_ref = r.old_ref AND b.owner_id = r.owner_id AND b.deleted_at IS NULL AND b.gone_at IS NULL)
    RETURNING r.bot_id`;
  return new Set(dropped.map((item) => item.bot_id));
}

type Candidate = { botId: string; providerRef: string | null; machine: string };
export async function ensureComputerHome(row: Candidate, provider: ComputerProvider, ownerId: string | null): Promise<Outcome> {
  if (!row.providerRef || !ownerId || !canInspect(provider)) return row.machine === 'renewing' ? 'deferred' : 'unknown';
  if (row.machine === 'renewing') return resume(row.botId, provider);
  const image = await provider.homeRevision(row.botId, row.providerRef).catch(() => null);
  if (image === 'gone') {
    // A request that was only waiting (`pending`) has changed nothing, and its machine is no longer there: it is cleared here, never by hand
    await prisma.$executeRaw`DELETE FROM computer_home_replacements WHERE bot_id = ${row.botId} AND step = 'pending' AND old_ref = ${row.providerRef}`;
    return 'unknown';
  }
  if (!image) return 'unknown';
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

/**
 * Counts only. Inspection reads metadata without waking. Only the separate owner operation requests repairs. Nothing else calls this: an
 * ordinary job start and the regular sweep never replace a machine. A repair the owner's run did not finish (a machine left `renewing`)
 * is finished by running the same command again.
 */
export async function homeFleet(provider: ComputerProvider, action: 'count' | 'repair', outcomes?: Partial<Record<Outcome, number>>) {
  if (!canInspect(provider)) throw new Error('home_inspection_unavailable');
  const counts: Record<string, number> = {};
  const dropped = action === 'repair' ? await clearStalePending() : new Set<string>();
  const rows = await prisma.brickComputer.findMany({
    where: { provider: provider.kind, providerRef: { not: null } },
    select: { botId: true, providerRef: true, machine: true, bot: { select: { ownerId: true } } },
  });
  for (const row of rows) {
    const image = await provider.homeRevision(row.botId, row.providerRef!).catch(() => null);
    const revision = image && image !== 'gone' ? String(image.revision) : 'unknown';
    counts[revision] = (counts[revision] ?? 0) + 1;
    if (action === 'repair') {
      const result = dropped.has(row.botId) ? 'deferred' as const : await ensureComputerHome(row, provider, row.bot.ownerId).catch(() => 'deferred' as const);
      if (outcomes) outcomes[result] = (outcomes[result] ?? 0) + 1;
    }
  }
  return counts;
}
