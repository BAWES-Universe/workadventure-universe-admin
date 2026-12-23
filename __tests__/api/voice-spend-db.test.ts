/**
 * The voice check's spending stop and its decision-log pruning (Opus read of #1158, M1 and L2), against a real database. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { prisma } from '@/lib/db';
import { saveMeterSettings } from '@/lib/meter';
import { reserveVoiceCall, settleVoiceCall } from '@/lib/voice-spend';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { readMonth, setMonthLimit } from '@/lib/decisions/month-spend';
import { pruneVoiceLogs } from '@/lib/voice-sweep';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const NOW = new Date('2031-06-15T12:00:30Z');
const call = { revisionId: 'rev-1', source: 'live' as const, maximumMicros: 10 };
const status = async (at: Date = NOW) => (await reserveVoiceCall(call, at)).status;
let before: { value: unknown } | null = null;

const limits = (change: Parameters<typeof saveMeterSettings>[0]) => saveMeterSettings(change, 'admin');
const booked = () => prisma.meterEvent.count({ where: { route: 'voice-check', kind: 'model_call' } });

run('the voice check spending stop, in a real database', () => {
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

  it('stops every call while no monthly amount is typed, and writes nothing', async () => {
    expect(await status()).toBe('not_set');
    await limits({ voiceCallsPerMinute: 10 });
    expect(await status()).toBe('not_set');
    expect(await booked()).toBe(0);
    expect(await prisma.voiceCallCount.count()).toBe(0);
  });

  it('reserves the most each call can cost from the monthly amount, stops at it, and settles to what was charged', async () => {
    await setMonthLimit(prisma, 25);
    const first = await reserveVoiceCall(call, NOW);
    expect(first.status).toBe('ok');
    expect(await status()).toBe('ok');
    expect(await status()).toBe('month');
    expect(await booked()).toBe(2);
    if (first.status === 'ok') await settleVoiceCall(first.period, 10, 1);
    expect((await readMonth(prisma)).spentMicros).toBe(11);
    expect(await status()).toBe('ok');
  });

  it('starts at the standard per-minute number while none is typed, and takes a typed one', async () => {
    await setMonthLimit(prisma, 1_000_000);
    await prisma.voiceCallCount.create({ data: { windowStart: new Date('2031-06-15T12:00:00Z'), count: VOICE_CALLS_PER_MINUTE - 1 } });
    expect(await status()).toBe('ok');
    expect(await status()).toBe('minute');
    await limits({ voiceCallsPerMinute: 0 });
    expect(await status(new Date(NOW.getTime() + 60_000))).toBe('minute');
  });

  it('lets calls through up to the per-minute number, writes each to the books before it is sent, and stops the next', async () => {
    await setMonthLimit(prisma, 1_000);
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
    await setMonthLimit(prisma, 1_000);
    await limits({ voiceCallsPerMinute: 2 });
    const answers = await Promise.all(Array.from({ length: 6 }, () => status()));
    expect(answers.filter((answer) => answer === 'ok')).toHaveLength(2);
    expect(await booked()).toBe(2);
  });

  it('keeps a day of counts and no more', async () => {
    await setMonthLimit(prisma, 1_000);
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
