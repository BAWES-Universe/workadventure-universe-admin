/**
 * How the owner of a Brick likes things done (universe-ux #135), against a real database: the Brick saves them with its
 * answers for its owner alone, the newest wins, learning can be switched off, and every Forget takes them. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { forgetMyEverything, rememberingOf } from '@/lib/bot-memory-person';
import { FACTS_MAX } from '@/lib/shared-facts';
import { GET as brickList, POST as brickSave } from '@/app/api/bots/[id]/corrections/route';
import { GET as myList, PATCH as myLearn } from '@/app/api/bots/[id]/my-memory/corrections/route';
import { DELETE as myForget, PATCH as myEdit } from '@/app/api/bots/[id]/my-memory/corrections/[correctionId]/route';
import { DELETE as cleanUp } from '@/app/api/bots/memory/cleanup/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const SERVICE_TOKEN = 'service-secret';
const ADMIN_TOKEN = 'admin-secret';
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let brickId = '';

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const oneParams = (id: string, correctionId: string) => ({ params: Promise.resolve({ id, correctionId }) });
const service = (path: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${SERVICE_TOKEN}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
function as(who: 'sara' | 'omar', path: string, method = 'GET', body?: unknown) {
  session.mockResolvedValue({ id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: false });
  return new NextRequest(`http://localhost${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

let at = 1_700_000_000_000;
async function save(text: string, extra: Record<string, unknown> = {}, userId = people.sara.uuid) {
  const answer = await brickSave(service(`/api/bots/${brickId}/corrections`, 'POST', { userId, text, saidAt: ++at, ...extra }), params(brickId));
  return { status: answer.status, body: (await answer.json()) as { item?: { id: string; text: string }; error?: string } };
}
async function read(userId = people.sara.uuid) {
  const answer = await brickList(service(`/api/bots/${brickId}/corrections?userId=${userId}`), params(brickId));
  return { status: answer.status, body: (await answer.json()) as { learn: boolean; items: { id: string; text: string; saidAt: number }[]; dropped: number[] } };
}

run('how a Brick’s owner likes things done (real database)', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    for (const name of ['sara', 'omar']) {
      const user = await prisma.user.create({ data: { uuid: `${name}-c-${tag}`, email: `${name}-${tag}@example.test`, name } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    brickId = (await createBrick({ ownerId: people.sara.id, name: 'Brick' })).id;
  });

  beforeEach(async () => {
    await prisma.brickCorrection.deleteMany({ where: { botId: brickId } });
    await prisma.bot.update({ where: { id: brickId }, data: { learnsCorrections: true } });
  });

  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { id: brickId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  it('keeps one for the owner, once, and nothing for anyone else', async () => {
    const first = await save('Show dinars first, then dollars.');
    expect(first.status).toBe(200);
    expect((await save('show dinars first,   then dollars')).body.item?.id).toBe(first.body.item?.id);
    expect((await read()).body).toMatchObject({ learn: true, items: [{ text: 'Show dinars first, then dollars.' }], dropped: [] });
    expect((await save('Call me boss.', {}, people.omar.uuid)).status).toBe(404);
    expect((await read(people.omar.uuid)).status).toBe(404);
    expect((await myList(as('omar', `/api/bots/${brickId}/my-memory/corrections`), params(brickId))).status).toBe(404);
    expect(await prisma.brickCorrection.count({ where: { botId: brickId } })).toBe(1);
  });

  it('lets the newest replace the one it contradicts, and tells the bot server which line to drop', async () => {
    const old = await save('Keep answers long.');
    const oldAt = at;
    await save('Keep answers short.', { replaces: old.body.item!.id });
    expect((await read()).body).toMatchObject({ items: [{ text: 'Keep answers short.' }], dropped: [oldAt] });
  });

  it('saves nothing new while learning is off, and keeps what is there', async () => {
    await save('Write to Sara in Arabic.');
    expect((await myLearn(as('sara', `/api/bots/${brickId}/my-memory/corrections`, 'PATCH', { learn: false }), params(brickId))).status).toBe(200);
    expect(await save('Keep answers short.')).toMatchObject({ status: 409, body: { error: 'off' } });
    expect((await read()).body).toMatchObject({ learn: false, items: [{ text: 'Write to Sara in Arabic.' }] });
  });

  it('refuses a password or a key, also when edited in', async () => {
    const key = `sk-${'a1B2'.repeat(12)}`;
    expect((await save(`Always use ${key}`)).status).toBe(422);
    const kept = (await save('Keep answers short.')).body.item!;
    expect((await myEdit(as('sara', `/api/bots/${brickId}/my-memory/corrections/${kept.id}`, 'PATCH', { text: `Always use ${key}` }), oneParams(brickId, kept.id))).status).toBe(422);
  });

  it('is edited and forgotten by its owner alone, and a forgotten line is named for the bot server', async () => {
    const kept = (await save('Keep answers short.')).body.item!;
    const saidAt = at;
    const path = `/api/bots/${brickId}/my-memory/corrections/${kept.id}`;
    session.mockResolvedValue(null);
    expect((await myForget(service(`${path}?userId=${people.sara.uuid}`, 'DELETE'), oneParams(brickId, kept.id))).status).toBe(401);
    expect((await read()).body.items).toHaveLength(1);
    expect((await myForget(as('omar', path, 'DELETE'), oneParams(brickId, kept.id))).status).toBe(404);
    expect((await myEdit(as('sara', path, 'PATCH', { text: 'Keep answers very short.' }), oneParams(brickId, kept.id))).status).toBe(200);
    expect((await read()).body.items.map((one) => one.text)).toEqual(['Keep answers very short.']);
    expect((await myForget(as('sara', path, 'DELETE'), oneParams(brickId, kept.id))).status).toBe(200);
    expect((await read()).body).toMatchObject({ items: [], dropped: [saidAt] });
    // Said again later, it is kept again
    expect((await save('Keep answers very short.')).status).toBe(200);
    expect((await read()).body.items).toHaveLength(1);
  });

  it('holds as many as the list of facts does, the oldest going first', async () => {
    for (let n = 0; n <= FACTS_MAX; n++) await save(`Wish number ${n}.`);
    const { items } = (await read()).body;
    expect(items).toHaveLength(FACTS_MAX);
    expect(items.map((one) => one.text)).not.toContain('Wish number 0.');
  });

  it('uses the stored account for a dated row, and the old name only for rows without one', async () => {
    const updatedAt = new Date(Date.now() - 90 * 24 * 60 * 60_000);
    const remove = () => cleanUp(new NextRequest('http://localhost/api/bots/memory/cleanup?olderThanDays=30', {
      method: 'DELETE', headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    }));
    session.mockResolvedValue(null);
    await prisma.brickCorrection.createMany({ data: ['sara', 'omar'].map((name) => ({
      botId: brickId, ownerId: people[name].id, text: name, textHash: name, saidAt: updatedAt,
    })) });
    await prisma.botsMemory.create({ data: { botId: brickId, userUuid: people.sara.uuid, userId: people.omar.id, updatedAt } });
    expect((await remove()).status).toBe(200);
    expect(await prisma.brickCorrection.findMany({ where: { botId: brickId }, select: { ownerId: true } })).toEqual([{ ownerId: people.sara.id }]);
    await prisma.botsMemory.create({ data: { botId: brickId, userUuid: people.sara.uuid, updatedAt } });
    expect((await remove()).status).toBe(200);
    expect(await prisma.brickCorrection.count({ where: { botId: brickId } })).toBe(0);
  });

  it('goes with "Forget everything", with the memory clean-up, and with the Brick', async () => {
    await save('Keep answers short.');
    await forgetMyEverything(brickId, (await rememberingOf(people.sara.id))!);
    expect(await prisma.brickCorrection.count({ where: { botId: brickId } })).toBe(0);

    await save('Keep answers short.');
    const clean = new NextRequest('http://localhost/api/bots/memory/cleanup?deleteAll=true', { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    session.mockResolvedValue(null);
    expect((await cleanUp(clean)).status).toBe(200);
    expect(await prisma.brickCorrection.count({ where: { botId: brickId } })).toBe(0);
    await prisma.botMemoryForget.deleteMany({ where: { botId: brickId } });

    const gone = (await createBrick({ ownerId: people.omar.id, name: 'Gone' })).id;
    await prisma.brickCorrection.create({ data: { botId: gone, ownerId: people.omar.id, text: 'x', textHash: 'h', saidAt: new Date() } });
    await prisma.bot.deleteMany({ where: { id: gone } });
    expect(await prisma.brickCorrection.count({ where: { botId: gone } })).toBe(0);
  });

  it('names every line that said a forgotten or changed one, so none of them steers on', async () => {
    const saved = (await save('Keep answers short.', { alsoSaidAt: [500] })).body.item!;
    const first = at;
    // Said once more: nothing new, one more line
    expect((await save('keep answers short')).body.item?.id).toBe(saved.id);
    const again = at;
    expect((await read()).body.dropped).toEqual([]);

    // Other words: the lines that said the old ones go, while it stays in the list
    expect((await myEdit(as('sara', `/api/bots/${brickId}/my-memory/corrections/${saved.id}`, 'PATCH', { text: 'Keep answers very long.' }), oneParams(brickId, saved.id))).status).toBe(200);
    expect((await read()).body.dropped.sort()).toEqual([500, first, again].sort());
    expect((await read()).body.items).toHaveLength(1);

    // Undone, and said again later: the lines from before stay out
    expect((await myForget(as('sara', `/api/bots/${brickId}/my-memory/corrections/${saved.id}`, 'DELETE'), oneParams(brickId, saved.id))).status).toBe(200);
    expect((await read()).body.dropped.sort()).toEqual([500, first, again].sort());
    await save('Keep answers very long.');
    expect((await read()).body.dropped.sort()).toEqual([500, first, again].sort());
  });
});
