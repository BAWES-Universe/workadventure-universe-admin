import { prisma } from '@/lib/db';
import { getMeterSettings } from '@/lib/meter';
import { reportFailure } from '@/lib/report-failure';

/**
 * Takes the voice check's decision log rows that are older than the window a super admin chose (`voiceLogKeepDays` in the meter settings).
 * The rows hold no person and no line (outcome, reason, score and how long it took), so this is housekeeping, not privacy. A window that is
 * empty keeps every row: nothing is assumed, and no number is chosen here. One pass takes at most `ROUNDS` batches, and stops when one is not full.
 */
const EVERY_MS = 60 * 60_000;
const BATCH = 5_000;
export const voiceSweepLimits = { rounds: 20 };

const SLOT = Symbol.for('universe.voice.sweep');
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;

export async function pruneVoiceLogs(now: Date = new Date(), db: typeof prisma = prisma): Promise<number> {
  const { voiceLogKeepDays } = await getMeterSettings(db);
  if (voiceLogKeepDays === null) return 0;
  const before = new Date(now.getTime() - voiceLogKeepDays * 86_400_000);
  let taken = 0;
  for (let round = 0; round < voiceSweepLimits.rounds; round++) {
    const done = await db.$executeRaw`
      DELETE FROM "voice_decision_logs" WHERE "id" IN (SELECT "id" FROM "voice_decision_logs" WHERE "created_at" < ${before} ORDER BY "created_at" LIMIT ${BATCH})`;
    taken += done;
    if (done < BATCH) break;
  }
  return taken;
}

/** Starts the timer once for this process (a second call does nothing). It never keeps the process alive and never throws. Another process pruning at the same moment is safe. */
export function startVoiceSweep(run: () => Promise<unknown> = () => pruneVoiceLogs(), everyMs: number = EVERY_MS): void {
  if (slot[SLOT]) return;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        await run();
      } catch (error) {
        console.error('[Voice] Could not prune the decision log:', error instanceof Error ? error.message : 'unknown');
        reportFailure('lib/voice-sweep', '[Voice] Could not prune the decision log', error);
      } finally {
        running = false;
      }
    })();
  }, everyMs);
  timer.unref?.();
  slot[SLOT] = timer;
}

/** Stops the timer (for tests). */
export function stopVoiceSweep(): void {
  const timer = slot[SLOT];
  if (timer) clearInterval(timer);
  slot[SLOT] = undefined;
}
