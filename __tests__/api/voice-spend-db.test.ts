/**
 * The voice check's spending stop and its decision-log pruning (Opus read of #1158, M1 and L2), against a real database. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { prisma } from '@/lib/db';
import { saveMeterSettings } from '@/lib/meter';
import { reserveVoiceCall } from '@/lib/voice-spend';
import { pruneVoiceLogs } from '@/lib/voice-sweep';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const NOW = new Date('2031-06-15T12:00:30Z');
const call = { revisionId: 'rev-1', source: 'live' as const };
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
  });
  afterAll(async () => {
    await prisma.voiceCallCount.deleteMany({});
    await prisma.meterEvent.deleteMany({ where: { route: 'voice-check' } });
    await prisma.voiceDecisionLog.deleteMany({});
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    if (before) await prisma.appSetting.create({ data: { key: 'meter', value: before.value as never } });
  });

  it('stops every call while either ceiling is empty, and writes nothing', async () => {
    expect(await reserveVoiceCall(call, NOW)).toBe('not_set');
    await limits({ voiceCallsPerMinute: 10 });
    expect(await reserveVoiceCall(call, NOW)).toBe('not_set');
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
    await limits({ voiceCallsPerDay: 10 });
    expect(await reserveVoiceCall(call, NOW)).toBe('not_set');
    expect(await booked()).toBe(0);
    expect(await prisma.voiceCallCount.count()).toBe(0);
  });

  it('pauses at 0', async () => {
    await limits({ voiceCallsPerMinute: 0, voiceCallsPerDay: 100 });
    expect(await reserveVoiceCall(call, NOW)).toBe('minute');
    await limits({ voiceCallsPerMinute: 5, voiceCallsPerDay: 0 });
    expect(await reserveVoiceCall(call, NOW)).toBe('day');
    expect(await booked()).toBe(0);
  });

  it('lets calls through up to the per-minute ceiling, writes each to the books before it is sent, and stops the next', async () => {
    await limits({ voiceCallsPerMinute: 3, voiceCallsPerDay: 100 });
    for (let at = 0; at < 3; at++) expect(await reserveVoiceCall(call, NOW)).toBe('ok');
    expect(await reserveVoiceCall(call, NOW)).toBe('minute');
    expect(await booked()).toBe(3);
    const line = await prisma.meterEvent.findFirstOrThrow({ where: { route: 'voice-check' } });
    expect(line).toMatchObject({ kind: 'model_call', payerKind: 'universe', personKey: 'unknown', personId: null, botId: null, costMicros: null, basis: 'unknown', unit: 'call', sourceRef: 'rev-1' });
    expect(JSON.stringify(line.detail)).toBe('{"slot":"voice-check","source":"live"}');
    // The next minute has room again
    expect(await reserveVoiceCall(call, new Date(NOW.getTime() + 60_000))).toBe('ok');
  });

  it('stops at the per-day ceiling across minutes, and a new UTC day starts again', async () => {
    await limits({ voiceCallsPerMinute: 100, voiceCallsPerDay: 4 });
    for (let at = 0; at < 4; at++) expect(await reserveVoiceCall(call, new Date(NOW.getTime() + at * 60_000))).toBe('ok');
    expect(await reserveVoiceCall(call, new Date(NOW.getTime() + 5 * 60_000))).toBe('day');
    expect(await reserveVoiceCall({ ...call, source: 'validate' }, new Date(NOW.getTime() + 5 * 60_000))).toBe('day');
    expect(await reserveVoiceCall(call, new Date('2031-06-16T00:00:10Z'))).toBe('ok');
  });

  it('never lets two calls at the same moment both take the last place', async () => {
    await limits({ voiceCallsPerMinute: 2, voiceCallsPerDay: 100 });
    const answers = await Promise.all(Array.from({ length: 6 }, () => reserveVoiceCall(call, NOW)));
    expect(answers.filter((answer) => answer === 'ok')).toHaveLength(2);
    expect(await booked()).toBe(2);
  });

  it('keeps two days of counts and no more', async () => {
    await limits({ voiceCallsPerMinute: 10, voiceCallsPerDay: 100 });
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
