/**
 * The one-time removal of what deleted bots left behind (#512), against a real database. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database (the statements remove every row of a bot that does not exist):
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/migrations/deleted-bot-data.test.ts
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const statements = readFileSync(path.join(__dirname, '../../prisma/migrations/20261229103000_delete_deleted_bot_data/migration.sql'), 'utf8')
  .split('\n')
  .filter((line) => !line.startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

const tag = randomUUID().slice(0, 8);
let ownerId = '';

async function everythingFor(botId: string) {
  await prisma.botsMemory.create({ data: { botId, userUuid: 'ann', memories: {} } });
  await prisma.botsConversation.create({ data: { botId, userUuid: 'ann', messages: [], startedAt: new Date(), endedAt: new Date(), messageCount: 0 } });
  await prisma.botMemoryForget.create({ data: { botId, userUuid: 'bo' } });
  await prisma.botMemoryForgetDone.create({ data: { botId, userUuid: 'bo', doneAt: new Date(), number: 1 } });
  await prisma.botMemoryItemForget.create({ data: { botId, userUuid: 'ann', itemKey: 'a'.repeat(32), kind: 'fact' } });
  await prisma.botsMetric.create({ data: { botId, metricType: 'response_time', metricValue: 1 } });
  await prisma.botsTestResult.create({ data: { testId: randomUUID(), botId, results: {}, passed: true } });
}

async function rowsOf(botId: string): Promise<number[]> {
  const where = { botId };
  return Promise.all([prisma.botsMemory.count({ where }), prisma.botsConversation.count({ where }), prisma.botMemoryForget.count({ where }), prisma.botMemoryItemForget.count({ where }), prisma.botMemoryForgetDone.count({ where }), prisma.botsMetric.count({ where }), prisma.botsTestResult.count({ where })]);
}

async function apply() {
  for (const statement of statements) await prisma.$executeRawUnsafe(statement);
}

run('removing what deleted bots left behind', () => {
  const bots: string[] = [];
  const gone: string[] = [];
  const noBot = randomUUID();

  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { uuid: `orphan-${tag}`, email: `orphan-${tag}@example.test` } })).id;
  });

  afterAll(async () => {
    const ids = [...bots, ...gone];
    const where = { botId: { in: ids } };
    await prisma.botsMemory.deleteMany({ where });
    await prisma.botsConversation.deleteMany({ where });
    await prisma.botMemoryForget.deleteMany({ where });
    await prisma.botMemoryItemForget.deleteMany({ where });
    await prisma.botMemoryForgetDone.deleteMany({ where });
    await prisma.botsMetric.deleteMany({ where });
    await prisma.botsTestResult.deleteMany({ where: { OR: [where, { testId: noBot }] } });
    await prisma.bot.deleteMany({ where: { id: { in: bots } } });
    await prisma.user.delete({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('removes only the rows of bots that do not exist, and can run again', async () => {
    const standing = (await prisma.bot.create({ data: { ownerId, name: 'Stands' } })).id;
    const undoable = (await prisma.bot.create({ data: { ownerId, name: 'Undo still works', deletedAt: new Date(), goneAt: new Date(), enabled: false, enabledBeforeDelete: true } })).id;
    bots.push(standing, undoable);
    const deleted = randomUUID();
    gone.push(deleted);
    for (const id of [standing, undoable, deleted]) await everythingFor(id);
    await prisma.botsTestResult.create({ data: { testId: noBot, botId: null, results: {}, passed: true } });

    await apply();
    await apply();

    expect(await rowsOf(deleted)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(await rowsOf(standing)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(await rowsOf(undoable)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(await prisma.botsTestResult.count({ where: { testId: noBot } })).toBe(1);
  });
});
