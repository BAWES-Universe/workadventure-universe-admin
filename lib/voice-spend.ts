import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { countMonth, settleMonth } from '@/lib/decisions/month-spend';
import { getMeterSettings, recordMeterEvent } from '@/lib/meter';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { reportFailure } from '@/lib/report-failure';

/**
 * The books of the voice check, and its one bug guard. No money limit: a check never runs out. `voiceCallsPerMinute` in the meter settings
 * is the most calls in one UTC clock minute, all together (empty: VOICE_CALLS_PER_MINUTE), so a loop cannot run away.
 *
 * The count is checked and the call is written to the books BEFORE it is sent, under one lock. A call that is counted and then not sent (the
 * deadline passed first) stays counted. A minute is a clock minute, so a burst across a minute change can use two minutes' worth.
 *
 * The books line is a `model_call` on the route `voice-check`, paid by Universe, with no price (an unknown price is never written as 0).
 * Nothing in it names a person, a Brick or a line: only that a call was made and for which setting.
 */
export type VoiceSpend = { status: 'ok'; period: string } | { status: 'minute' | 'busy' };

/** How long a minute's count is kept: a day of margin keeps a clock that is a little off honest. */
const KEEP_MS = 24 * 60 * 60_000;

export async function reserveVoiceCall(
  call: { revisionId: string | null; source: 'live'; maximumMicros: number },
  now: Date = new Date(),
  db: typeof prisma = prisma,
): Promise<VoiceSpend> {
  try {
    return await db.$transaction(async (tx): Promise<VoiceSpend> => {
      // One at a time for everyone: two calls at the same moment cannot both read the same count and both pass
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('voice-check:cap'))`;
      const settings = await getMeterSettings(tx);
      const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
      const [inMinute] = await tx.$queryRaw<{ n: number }[]>`SELECT COALESCE(SUM("n"), 0)::int AS n FROM "voice_call_counts" WHERE "window_start" = ${minute}`;
      if ((inMinute?.n ?? 0) + 1 > (settings.voiceCallsPerMinute ?? VOICE_CALLS_PER_MINUTE)) return { status: 'minute' };
      const { period } = await countMonth(tx, call.maximumMicros);
      await tx.$executeRaw`
        INSERT INTO "voice_call_counts" ("window_start", "n") VALUES (${minute}, 1)
        ON CONFLICT ("window_start") DO UPDATE SET "n" = "voice_call_counts"."n" + 1`;
      await tx.$executeRaw`DELETE FROM "voice_call_counts" WHERE "window_start" < ${new Date(now.getTime() - KEEP_MS)}`;
      await recordMeterEvent({
        eventId: `voice-check:${randomUUID()}`,
        kind: 'model_call', pool: 'chat', occurredAt: now,
        personKey: 'unknown', personId: null, botId: null, brick: null,
        payerKind: 'universe', payerPersonId: null,
        route: 'voice-check', jobId: null,
        quantity: 1, unit: 'call', costMicros: null, basis: 'unknown',
        sourceRef: call.revisionId,
        detail: { slot: 'voice-check', source: call.source },
      }, tx);
      return { status: 'ok', period };
    }, { maxWait: 2_000, timeout: 4_000 });
  } catch (error) {
    // The lock or the books did not answer in time: nothing is called, never let through unchecked
    console.error('[VoiceSpend] Could not book the call:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/voice-spend', '[VoiceSpend] Could not book the call', error);
    return { status: 'busy' };
  }
}

/** What the company said the call cost. It never fails a check: left unsettled, the call stays counted at its maximum. */
export async function settleVoiceCall(period: string, maximumMicros: number, actualMicros: number | null, db: typeof prisma = prisma): Promise<void> {
  try {
    await settleMonth(db, period, maximumMicros, actualMicros);
  } catch {
    console.warn('[VoiceSpend] spend_settle_failed');
  }
}
