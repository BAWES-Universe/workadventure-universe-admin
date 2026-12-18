import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { getMeterSettings, recordMeterEvent } from '@/lib/meter';

/**
 * A spending stop for the voice check (Opus read of #1158, M1). Every call to a voice-check provider that Universe AI makes (a spoken
 * line while a route is Live, and the two synthetic lines of a Validate) is a paid call. Its price is not ours to know, so the stop
 * counts what is certain: calls. Two Limits, both set by a super admin in the meter settings:
 *
 *  - `voiceCallsPerMinute`: the most calls in one UTC clock minute, all together.
 *  - `voiceCallsPerDay`: the most calls in one UTC day.
 *
 * A Limit that is empty stops every call: nothing is assumed, and 0 pauses it. The call is counted and written to the books BEFORE it is
 * sent, under one lock, and only while both Limits still have room, so two calls at the same moment cannot both pass the last place. A call
 * that is counted and then not sent (the deadline passed first) stays counted: the stop never errs towards spending. A minute is a clock
 * minute, so a burst across a minute change can use two minutes' worth; a day is a UTC day.
 *
 * The books line is a `model_call` on the route `voice-check`, paid by Universe, with no price (an unknown price is never written as 0).
 * Nothing in it names a person, a Brick or a line: only that a call was made and for which setting.
 */
export type VoiceSpend = 'ok' | 'not_set' | 'minute' | 'day' | 'busy';

/** How long a minute's count is kept: the day's total reads today's, and a day of margin keeps a clock that is a little off honest. */
const KEEP_MS = 2 * 24 * 60 * 60_000;

export async function reserveVoiceCall(
  call: { revisionId: string | null; source: 'live' | 'validate' },
  now: Date = new Date(),
  db: typeof prisma = prisma,
): Promise<VoiceSpend> {
  try {
    return await db.$transaction(async (tx) => {
      // One at a time for everyone: two calls at the same moment cannot both read the same count and both pass
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('voice-check:cap'))`;
      const settings = await getMeterSettings(tx);
      if (settings.voiceCallsPerMinute === null || settings.voiceCallsPerDay === null) return 'not_set' as const;
      const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
      const day = new Date(Math.floor(now.getTime() / 86_400_000) * 86_400_000);
      const [inMinute] = await tx.$queryRaw<{ n: number }[]>`SELECT COALESCE(SUM("n"), 0)::int AS n FROM "voice_call_counts" WHERE "window_start" = ${minute}`;
      const [inDay] = await tx.$queryRaw<{ n: number }[]>`SELECT COALESCE(SUM("n"), 0)::int AS n FROM "voice_call_counts" WHERE "window_start" >= ${day} AND "window_start" < ${new Date(day.getTime() + 86_400_000)}`;
      if ((inMinute?.n ?? 0) + 1 > settings.voiceCallsPerMinute) return 'minute' as const;
      if ((inDay?.n ?? 0) + 1 > settings.voiceCallsPerDay) return 'day' as const;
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
      return 'ok' as const;
    }, { maxWait: 2_000, timeout: 4_000 });
  } catch (error) {
    // The lock or the books did not answer in time: nothing is called, never let through unchecked
    console.error('[VoiceSpend] Could not check the limits:', error instanceof Error ? error.message : 'unknown');
    return 'busy';
  }
}
