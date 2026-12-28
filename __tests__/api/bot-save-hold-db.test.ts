/**
 * The settings save of a room bot against a real database: what is saved in its config while the save is on its way is
 * kept. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/bot-save-hold-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { prisma } from '@/lib/db';
import { PUT } from '@/app/api/bots/[id]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ADMIN_TOKEN = `token-${tag}`;
const tokenBefore = process.env.ADMIN_API_TOKEN;
let owner = '';
let universeId = '';
let botId = '';

/** Waits until another connection is waiting for a row this one holds. */
async function someoneWaits(): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (count > BigInt(0)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('The save never waited for the row');
}

run('a settings save while the config is being changed', () => {
  beforeAll(async () => {
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    owner = (await prisma.user.create({ data: { uuid: `hold-${tag}`, email: `hold-${tag}@example.test`, name: 'hold' } })).id;
    const universe = await prisma.universe.create({ data: { slug: `hold-${tag}`, name: 'hold', ownerId: owner } });
    universeId = universe.id;
    const world = await prisma.world.create({ data: { universeId, slug: 'hq', name: 'HQ' } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby' } });
    botId = (await prisma.bot.create({ data: { roomId: room.id, name: 'Nora', createdById: owner, behaviorConfig: { answerLength: 'match' } } })).id;
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: universeId } });
    await prisma.user.deleteMany({ where: { id: owner } });
    if (tokenBefore === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = tokenBefore;
    await prisma.$disconnect();
  });

  it('keeps how much it says when that was saved after this save read the bot', async () => {
    let saving: Promise<Response> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "bots" WHERE "id" = ${botId} FOR UPDATE`;
      // The save reads the bot as it was, then waits for the row
      saving = PUT(
        new NextRequest(`http://localhost:3333/api/bots/${botId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
          body: JSON.stringify({ behaviorConfig: { walkSpeed: 3 } }),
        }),
        { params: Promise.resolve({ id: botId }) }
      );
      await someoneWaits();
      await tx.bot.update({ where: { id: botId }, data: { behaviorConfig: { answerLength: 'short' } } });
    }, { timeout: 20_000 });
    expect((await saving!).status).toBe(200);
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: botId } })).behaviorConfig).toEqual({ walkSpeed: 3, answerLength: 'short' });
  });
});
