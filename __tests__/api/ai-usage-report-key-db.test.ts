/**
 * The report key on a usage row, against a real database: Orbit's own id for one report, so a report written twice after a lost commit answer
 * is one row. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/ai-usage-report-key-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { botUsageReport } from '@/lib/bot-usage-report';
import { POST } from '@/app/api/bots/ai-usage/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const providerId = `rk-${tag}`;
const botId = `bot-${tag}`;

run('the report key of a usage row', () => {
  beforeAll(async () => {
    await prisma.botsAiProvider.create({ data: { providerId, name: `Key ${tag}`, type: 'openai', enabled: true, model: 'm' } });
  });
  afterAll(async () => {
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

  it('takes any number of rows without a key (older rows, and rows written without one)', async () => {
    await prisma.botsAiUsage.create({ data: data(null) });
    await prisma.botsAiUsage.create({ data: data(null) });
    expect(await prisma.botsAiUsage.count({ where: { providerId, reportKey: null } })).toBeGreaterThanOrEqual(2);
  });

  const report = async (body: Record<string, unknown>) => {
    const response = await POST(new NextRequest('http://localhost/api/bots/ai-usage', { method: 'POST', body: JSON.stringify({ providerId, userId: 'walker', channel: 'dm', costBasis: 'priced', costMicros: 0, ...body }) }));
    expect(response.status).toBe(200);
  };
  /** The route answers before it writes. */
  const rows = async (of: string, count: number) => {
    for (let i = 0; i < 100; i++) {
      const found = await prisma.botsAiUsage.findMany({ where: { botId: of }, orderBy: { id: 'asc' } });
      if (found.length >= count) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    return prisma.botsAiUsage.findMany({ where: { botId: of }, orderBy: { id: 'asc' } });
  };

  it('counts one reply a message however often it is reported, and no call of the loop as a reply', async () => {
    const of = `${botId}-r`;
    const reply = { botId: of, replyTo: '$message-one', tokensUsed: 0, apiCalls: 0 };
    await report(reply);
    await rows(of, 1);
    await report(reply);
    await report({ botId: of, notReply: true, tokensUsed: 40, apiCalls: 1, costMicros: 9 });
    await report({ botId: of, notReply: true, tokensUsed: 60, apiCalls: 1, costMicros: 11 });
    const written = await rows(of, 3);
    expect(written.map((row) => [row.greeting, row.notReply, row.tokensUsed])).toEqual([[false, false, 0], [true, true, 40], [true, true, 60]]);
    const seen = await botUsageReport({ id: of, createdById: null }, { range: '7d', timeZone: 'UTC' });
    expect(seen.totals).toMatchObject({ replies: 1, tokens: 100 });
    // Universe AI is free to the person, so no amount is shown for it; the rows still hold what each call cost
    expect(seen.ranOn).toEqual([expect.objectContaining({ kind: 'universe-ai', replies: 1, tokens: 100 })]);
    await prisma.botsAiUsage.deleteMany({ where: { botId: of } });
  });

  it('puts a reply on the job it is part of, said at once or once the job is there, and only on that person’s own job', async () => {
    const person = await prisma.user.create({ data: { uuid: `rk-person-${tag}`, name: 'Sara' } });
    const brick = await createBrick({ ownerId: person.id, name: `Teal ${tag}` });
    const job = await prisma.computerJob.create({ data: { botId: brick.id, personId: person.id, title: 'Stall fees', hands: true } });
    const stored = async (message: string, replyFor: string | undefined) => {
      for (let i = 0; i < 100; i++) {
        const events = await prisma.meterEvent.findMany({ where: { botId: brick.id, kind: 'model_call' }, orderBy: { occurredAt: 'asc' } });
        const details = events.map((row) => row.detail as { replyFor?: string });
        if (details.some((detail) => detail.replyFor === replyFor) && events.length >= Number(message)) return details.map((detail) => detail.replyFor ?? null);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('the reply was not written as expected');
    };
    const reply = { botId: brick.id, userId: person.uuid, isGuest: false, tokensUsed: 0, apiCalls: 0 };
    // The job did not exist when the first message was answered
    await report({ ...reply, replyTo: '$ask' });
    await stored('1', undefined);
    await report({ ...reply, replyTo: '$ask', jobId: job.id });
    expect(await stored('1', job.id)).toEqual([job.id]);
    await report({ ...reply, replyTo: '$side', jobId: 'somebody-elses' });
    expect(await stored('2', job.id)).toEqual([job.id, null]);
    await prisma.meterEvent.deleteMany({ where: { botId: brick.id } });
    await prisma.botsAiUsage.deleteMany({ where: { botId: brick.id } });
    await prisma.computerJob.delete({ where: { id: job.id } });
    await prisma.bot.delete({ where: { id: brick.id } });
    await prisma.user.delete({ where: { id: person.id } });
  });

  it('keeps one row for a call of the loop reported again under the same id', async () => {
    const of = `${botId}-again`;
    const call = { botId: of, notReply: true, eventId: 'hands-one', tokensUsed: 40, apiCalls: 1, costMicros: 9 };
    await report(call);
    await rows(of, 1);
    await report(call);
    await report({ ...call, eventId: 'hands-two' });
    expect((await rows(of, 2)).map((row) => row.tokensUsed)).toEqual([40, 40]);
    await prisma.botsAiUsage.deleteMany({ where: { botId: of } });
  });
});
