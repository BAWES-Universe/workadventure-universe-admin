/**
 * The check of a message sent while a bot is still writing (game #315), against a real database: its cost is kept, and it is never a reply
 * anywhere one is counted or shown. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/ai-usage-mid-reply-check-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { POST as trackUsage } from '@/app/api/bots/ai-usage/route';
import { botUsageReport, repliesSoFar } from '@/lib/bot-usage-report';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const provider = `check-${tag}`;
const people: string[] = [];

const report = (botId: string, uuid: string, extra: object = {}) =>
  trackUsage(
    new NextRequest('http://localhost:3333/api/bots/ai-usage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId, providerId: provider, userId: uuid, isGuest: false, tokensUsed: 90, channel: 'nearby', costMicros: 7, costBasis: 'priced', inputTokens: 80, outputTokens: 10, ...extra }),
    }),
  );
/** What the bot server sends for one: marked a greeting too, which an Orbit from before this keeps out of every reply limit. */
const check = { midReplyCheck: true, greeting: true };

run('the check of a message sent mid-reply, in a real database', () => {
  beforeAll(async () => {
    await prisma.botsAiProvider.create({ data: { providerId: provider, name: `Check ${tag}`, type: 'openai', enabled: true, model: 'm' } });
  });
  afterAll(async () => {
    const bots = await prisma.bot.findMany({ where: { ownerId: { in: people } }, select: { id: true } });
    await prisma.meterEvent.deleteMany({ where: { botId: { in: bots.map((bot) => bot.id) } } });
    await prisma.botsAiUsage.deleteMany({ where: { providerId: provider } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: provider } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('keeps its cost, and is not counted or shown as a reply', async () => {
    const user = await prisma.user.create({ data: { uuid: `sara-${tag}`, email: `sara-${tag}@example.test`, name: 'Sara' } });
    people.push(user.id);
    const brick = await createBrick({ ownerId: user.id, name: 'Brick' });

    expect((await report(brick.id, user.uuid)).status).toBe(200);
    expect((await report(brick.id, user.uuid, check)).status).toBe(200);
    // A bot server that forgot the greeting mark still cannot turn a check into a reply
    expect((await report(brick.id, user.uuid, { midReplyCheck: true })).status).toBe(200);

    // A report can answer before its row is written
    await new Promise((resolve) => setTimeout(resolve, 600));
    const rows = await prisma.botsAiUsage.findMany({ where: { botId: brick.id }, orderBy: { id: 'asc' } });
    expect(rows.map((row) => [row.midReplyCheck, row.greeting, row.costMicros])).toEqual([
      [false, false, 7],
      [true, true, 7],
      [true, true, 7],
    ]);
    expect(await repliesSoFar(brick.id)).toBe(1);
    const shown = await botUsageReport({ id: brick.id, createdById: user.id }, { range: '7d', timeZone: 'UTC' });
    expect(shown.totals).toMatchObject({ replies: 1, people: 1, tokens: 270 });
    expect(await prisma.botsAiUsage.count({ where: { talkedPersonId: user.id, keyOwnerId: null, error: false, greeting: false, imageRead: false } })).toBe(1);
  });

  it('keeps what a check used where no reply finished, and says when its price is unknown', async () => {
    const user = await prisma.user.create({ data: { uuid: `noor-${tag}`, email: `noor-${tag}@example.test`, name: 'Noor' } });
    people.push(user.id);
    const brick = await createBrick({ ownerId: user.id, name: 'Brick' });

    // Only a check ran: the reply it was weighed against is not in yet
    expect((await report(brick.id, user.uuid, check)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const alone = await botUsageReport({ id: brick.id, createdById: user.id }, { range: '7d', timeZone: 'UTC' });
    expect(alone.totals).toMatchObject({ replies: 0, people: 0, tokens: 90 });

    // The same check on the owner's own key, with no price
    await prisma.botsAiUsage.updateMany({ where: { botId: brick.id }, data: { keyOwnerId: user.id, costMicros: null, costBasis: null } });
    const own = await botUsageReport({ id: brick.id, createdById: user.id }, { range: '7d', timeZone: 'UTC' });
    expect(own.ranOn).toEqual([expect.objectContaining({ kind: 'own-key', replies: 0, tokens: 90, costMicros: null, unpricedReplies: 0, unpricedChecks: 1 })]);
  });
});
