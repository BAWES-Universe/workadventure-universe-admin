/**
 * The report key on a usage row, against a real database: Orbit's own id for one report, so a report written twice after a lost commit answer
 * is one row. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/ai-usage-report-key-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

import { prisma } from '@/lib/db';
import { recordModelCall } from '@/lib/meter';
import { POST as trackUsage } from '@/app/api/bots/ai-usage/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const providerId = `rk-${tag}`;
const botId = `bot-${tag}`;

run('the report key of a usage row', () => {
  beforeAll(async () => {
    await prisma.botsAiProvider.create({ data: { providerId, name: `Key ${tag}`, type: 'openai', enabled: true, model: 'm' } });
  });
  afterAll(async () => {
    await prisma.meterEvent.deleteMany({ where: { botId } });
    await prisma.botsAiUsage.deleteMany({ where: { providerId } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId } });
    await prisma.$disconnect();
  });

  const data = (reportKey: string | null) => ({ botId, providerId, tokensUsed: 10, apiCalls: 1, reportKey });

  it('refuses a second row with the same key (the database says so as P2002), and keeps the first', async () => {
    const key = randomUUID();
    const first = await prisma.botsAiUsage.create({ data: data(key) });
    const second = await prisma.botsAiUsage.create({ data: data(key) }).catch((error) => error as { code?: string });
    expect(second).toMatchObject({ code: 'P2002' });
    expect(await prisma.botsAiUsage.count({ where: { reportKey: key } })).toBe(1);
    expect((await prisma.botsAiUsage.findUnique({ where: { reportKey: key } }))?.id).toBe(first.id);
  });

  const report = (extra: object) => trackUsage(new NextRequest('http://localhost:3333/api/bots/ai-usage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ botId, providerId, tokensUsed: 10, channel: 'task', runId: 'r1', eventId: '1.1', ...extra }),
  }));
  // The route answers before the row is written
  const settle = () => new Promise((resolve) => setTimeout(resolve, 800));

  it('counts a goal or task call reported twice as one row, also when both arrive at once', async () => {
    await report({});
    await settle();
    await report({});
    await Promise.all([report({ eventId: '1.2' }), report({ eventId: '1.2' })]);
    await settle();
    expect(await prisma.botsAiUsage.count({ where: { botId, brickRunId: 'r1' } })).toBe(2);
    expect(await prisma.meterEvent.count({ where: { botId } })).toBe(2);
  });

  it('keeps another run, another try and a call the bot server does not name apart', async () => {
    await report({ runId: 'r2' });
    await report({ runId: 'r2', eventId: '2.1' });
    await report({ runId: 'r2', eventId: null });
    await report({ runId: 'r2', eventId: null });
    await settle();
    expect(await prisma.botsAiUsage.count({ where: { botId, brickRunId: 'r2' } })).toBe(4);
  });

  // What an Orbit from before the key writes for the same report: a random key, the same figures
  const sentAt = '2026-12-30T10:00:00.000Z';
  const earlier = (run: string, extra: object = {}) =>
    prisma.botsAiUsage.create({ data: { botId, providerId, tokensUsed: 10, apiCalls: 1, channel: 'task', brickRunId: run, timestamp: new Date(sentAt), reportKey: randomUUID(), ...extra } });
  const rows = (run: string) => prisma.botsAiUsage.count({ where: { botId, brickRunId: run } });
  const booked = (run: string) => prisma.meterEvent.count({ where: { eventId: { startsWith: `run:${botId}:${run.length}:${run}:` } } });
  const books = (row: { id: number }, run: string, callId: string) =>
    recordModelCall({ usageRowId: row.id, botId, clientEventId: callId, providerId, keyOwnerId: null, talkedUserId: null, talkedPersonId: null, talkedGuest: null,
      channel: 'task', tokensUsed: 10, apiCalls: 1, error: false, greeting: false, costBasis: null, costMicros: null, occurredAt: new Date(sentAt), runKey: run });

  it('does not count again a call an Orbit from before the key took, and still counts the next one', async () => {
    await books(await earlier('old-1'), 'old-1', '1.1');
    await report({ runId: 'old-1', timestamp: sentAt });
    await report({ runId: 'old-1', timestamp: sentAt });
    await settle();
    expect([await rows('old-1'), await booked('old-1')]).toEqual([1, 1]);
    // Another call of the run, even one with the same time and figures, is not that one
    await report({ runId: 'old-1', eventId: '1.2', timestamp: sentAt });
    await settle();
    expect([await rows('old-1'), await booked('old-1')]).toEqual([2, 2]);
  });

  it('gives a row the books never got its line, without a second row', async () => {
    await earlier('old-2');
    await report({ runId: 'old-2', timestamp: sentAt });
    await settle();
    expect([await rows('old-2'), await booked('old-2')]).toEqual([1, 1]);
  });

  it('refuses the row of an Orbit from before the key for a call already counted, and takes a different one', async () => {
    await report({ runId: 'old-3', timestamp: sentAt });
    await settle();
    await expect(earlier('old-3')).rejects.toThrow('already counted');
    await earlier('old-3', { timestamp: new Date('2026-12-30T10:00:01.000Z') });
    expect(await rows('old-3')).toBe(2);
  });

  it('takes any number of rows without a key (older rows, and rows written without one)', async () => {
    await prisma.botsAiUsage.create({ data: data(null) });
    await prisma.botsAiUsage.create({ data: data(null) });
    expect(await prisma.botsAiUsage.count({ where: { providerId, reportKey: null } })).toBeGreaterThanOrEqual(2);
  });
});
