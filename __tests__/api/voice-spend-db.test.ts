/**
 * The voice check's books, its per-minute guard and its decision-log pruning (Opus read of #1158, M1 and L2), against a real database. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { prisma } from '@/lib/db';
import { saveMeterSettings } from '@/lib/meter';
import { cancelVoiceCall, reserveVoiceCall, settleVoiceCall } from '@/lib/voice-spend';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { readMonth } from '@/lib/decisions/month-spend';
import { pruneVoiceLogs } from '@/lib/voice-sweep';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const NOW = new Date('2031-06-15T12:00:30Z');
const call = { revisionId: 'rev-1', source: 'live' as const, maximumMicros: 10 };
const status = async (at: Date = NOW) => (await reserveVoiceCall(call, at)).status;
let before: { value: unknown } | null = null;

const limits = (change: Parameters<typeof saveMeterSettings>[0]) => saveMeterSettings(change, 'admin');
const booked = () => prisma.meterEvent.count({ where: { route: 'voice-check', kind: 'model_call' } });

run('the voice check books, in a real database', () => {
  beforeAll(async () => {
    before = await prisma.appSetting.findUnique({ where: { key: 'meter' }, select: { value: true } });
  });
  beforeEach(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    await prisma.voiceCallCount.deleteMany({});
    await prisma.meterEvent.deleteMany({ where: { route: 'voice-check' } });
    await prisma.voiceDecisionLog.deleteMany({});
    await prisma.decisionMonth.deleteMany({});
  });
  afterAll(async () => {
    await prisma.voiceCallCount.deleteMany({});
    await prisma.meterEvent.deleteMany({ where: { route: 'voice-check' } });
    await prisma.voiceDecisionLog.deleteMany({});
    await prisma.decisionMonth.deleteMany({});
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    if (before) await prisma.appSetting.create({ data: { key: 'meter', value: before.value as never } });
  });

  it('needs no amount: counts each call at the most it can cost, settles to what was charged, and never runs out', async () => {
    const first = await reserveVoiceCall(call, NOW);
    expect(first.status).toBe('ok');
    expect(await status()).toBe('ok');
    expect(await booked()).toBe(2);
    expect((await readMonth(prisma)).spentMicros).toBe(20);
    if (first.status === 'ok') await settleVoiceCall(first.period, 10, 1);
    expect((await readMonth(prisma)).spentMicros).toBe(11);
  });

  it('gives a booked call that never left back once, and says in the books it was cancelled', async () => {
    const sent = await reserveVoiceCall(call, NOW);
    const unsent = await reserveVoiceCall(call, NOW);
    if (sent.status !== 'ok' || unsent.status !== 'ok') throw new Error('not booked');
    await cancelVoiceCall(unsent.period, 10, unsent.eventId);
    await cancelVoiceCall(unsent.period, 10, unsent.eventId);
    expect((await readMonth(prisma)).spentMicros).toBe(10);
    const line = await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: unsent.eventId } });
    expect([Number(line.quantity), Number(line.costMicros), line.detail]).toEqual([0, 0, { slot: 'voice-check', source: 'live', cancelled: true }]);
  });

  it('gives it back once when two cancels arrive at the same moment, and nothing of another call', async () => {
    const sent = await reserveVoiceCall(call, NOW);
    if (sent.status !== 'ok') throw new Error('not booked');
    for (let round = 0; round < 5; round += 1) {
      const unsent = await reserveVoiceCall(call, NOW);
      if (unsent.status !== 'ok') throw new Error('not booked');
      await Promise.all([1, 2, 3].map(() => cancelVoiceCall(unsent.period, 10, unsent.eventId)));
      expect((await readMonth(prisma)).spentMicros).toBe(10);
    }
  });

  it('starts at the standard per-minute number while none is typed, and takes a typed one', async () => {
    await prisma.voiceCallCount.create({ data: { windowStart: new Date('2031-06-15T12:00:00Z'), count: VOICE_CALLS_PER_MINUTE - 1 } });
    expect(await status()).toBe('ok');
    expect(await status()).toBe('minute');
    await limits({ voiceCallsPerMinute: 0 });
    expect(await status(new Date(NOW.getTime() + 60_000))).toBe('minute');
  });

  it('lets calls through up to the per-minute number, writes each to the books before it is sent, and stops the next', async () => {
    await limits({ voiceCallsPerMinute: 3 });
    for (let at = 0; at < 3; at++) expect(await status()).toBe('ok');
    expect(await status()).toBe('minute');
    expect(await booked()).toBe(3);
    const line = await prisma.meterEvent.findFirstOrThrow({ where: { route: 'voice-check' } });
    expect(line).toMatchObject({ kind: 'model_call', payerKind: 'universe', personKey: 'unknown', personId: null, botId: null, costMicros: null, basis: 'unknown', unit: 'call', sourceRef: 'rev-1' });
    expect(JSON.stringify(line.detail)).toBe('{"slot":"voice-check","source":"live"}');
    // The next minute has room again
    expect(await status(new Date(NOW.getTime() + 60_000))).toBe('ok');
  });

  it('never lets two calls at the same moment both take the last place', async () => {
    await limits({ voiceCallsPerMinute: 2 });
    const answers = await Promise.all(Array.from({ length: 6 }, () => status()));
    expect(answers.filter((answer) => answer === 'ok')).toHaveLength(2);
    expect(await booked()).toBe(2);
  });

  it('keeps a day of counts and no more', async () => {
    await prisma.voiceCallCount.create({ data: { windowStart: new Date('2031-06-12T10:00:00Z'), count: 7 } });
    await reserveVoiceCall(call, NOW);
    expect(await prisma.voiceCallCount.count({ where: { windowStart: new Date('2031-06-12T10:00:00Z') } })).toBe(0);
  });

  it('prunes decision log rows older than the chosen window and keeps every row while the window is empty', async () => {
    const row = (days: number, id: string) => prisma.voiceDecisionLog.create({ data: { id, outcome: 'review', reason: 'limit', latencyMs: 1, createdAt: new Date(NOW.getTime() - days * 86_400_000) } });
    await row(40, 'old'); await row(5, 'new');
    expect(await pruneVoiceLogs(NOW)).toBe(0);
    expect(await prisma.voiceDecisionLog.count()).toBe(2);
    await limits({ voiceLogKeepDays: 30 });
    expect(await pruneVoiceLogs(NOW)).toBe(1);
    expect((await prisma.voiceDecisionLog.findMany()).map((item) => item.id)).toEqual(['new']);
  });

  it('can be run again after a deploy that stopped half way: both tables and the column already there change nothing', async () => {
    const sql = readFileSync(path.join(__dirname, '../../prisma/migrations/20261218160000_voice_decision/migration.sql'), 'utf8');
    await prisma.voiceDecisionLog.create({ data: { id: 'kept', outcome: 'review', reason: 'limit', latencyMs: 1 } });
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query(sql);
      await client.query(sql);
    } finally {
      await client.end();
    }
    expect(await prisma.voiceDecisionLog.count()).toBe(1);
  });
});
