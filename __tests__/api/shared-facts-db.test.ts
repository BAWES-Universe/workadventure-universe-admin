/**
 * Facts for all your Bricks (universe-ux #135), against a real database: kept only by the person's own tap, read only by
 * their own Bricks for them, its words gone on Forget, never anything that looks like a key. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/shared-facts-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { GET as listMine, POST as save } from '@/app/api/me/shared-facts/route';
import { PATCH as edit, DELETE as forget } from '@/app/api/me/shared-facts/[id]/route';
import { GET as readForBrick } from '@/app/api/bots/[id]/shared-facts/route';
import { FACT_MAX_CHARS, FACTS_MAX, factHash } from '@/lib/shared-facts';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const SERVICE_TOKEN = 'service-secret';
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let lina = '';
let pepper = '';
let omarsBrick = '';

type Who = 'lina' | 'omar' | 'guest' | null;
function as(who: Who, path: string, method = 'GET', body?: unknown) {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: false } : null);
  return new NextRequest(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
}
const botServer = (path: string, method = 'GET', token = SERVICE_TOKEN) => new NextRequest(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}` } });
const id = (value: string) => ({ params: Promise.resolve({ id: value }) });

async function mine(who: Who = 'lina') {
  const response = await listMine(as(who, '/api/me/shared-facts'));
  return (await response.json()) as { facts: { id: string; text: string; offerId: string | null }[] };
}
const tapSave = (text: string, offerId?: string, who: Who = 'lina') => save(as(who, '/api/me/shared-facts', 'POST', { text, ...(offerId ? { offerId } : {}) }));
const brickReads = async (brick: string, who: string) => {
  const response = await readForBrick(botServer(`/api/bots/${brick}/shared-facts?userId=${encodeURIComponent(people[who].uuid)}`), id(brick));
  return { status: response.status, body: (await response.json()) as { facts?: { id: string; text: string }[] } };
};

run('facts for all your Bricks (real database)', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = SERVICE_TOKEN;
    for (const name of ['lina', 'omar', 'guest']) {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name, isGuest: name === 'guest' } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    lina = (await createBrick({ ownerId: people.lina.id, name: 'Atlas' })).id;
    pepper = (await createBrick({ ownerId: people.lina.id, name: 'Pepper' })).id;
    omarsBrick = (await createBrick({ ownerId: people.omar.id, name: 'Nova' })).id;
  });

  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { id: { in: [lina, pepper, omarsBrick] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.ownerFact.deleteMany({ where: { ownerId: { in: Object.values(people).map((person) => person.id) } } });
  });

  it('only reads a saved fact through a personal Brick while a teammate has joined another one', async () => {
    expect((await tapSave('Prefers short answers')).status).toBe(200);
    await prisma.brickMember.create({ data: { botId: lina, userId: people.omar.id, part: 'uses', state: 'joined' } });
    try {
      expect((await brickReads(lina, 'lina')).status).toBe(404);
      expect((await brickReads(lina, 'omar')).status).toBe(404);
      expect((await brickReads(pepper, 'lina')).body.facts?.map((fact) => fact.text)).toEqual(['Prefers short answers']);
    } finally {
      await prisma.brickMember.delete({ where: { botId_userId: { botId: lina, userId: people.omar.id } } });
    }
    expect((await brickReads(lina, 'lina')).body.facts?.map((fact) => fact.text)).toEqual(['Prefers short answers']);
  });

  it('keeps a fact on the person’s tap, and every Brick of theirs reads it for them', async () => {
    expect((await brickReads(pepper, 'lina')).body.facts).toEqual([]);
    expect((await tapSave('  Lina likes   short answers ', 'card-1')).status).toBe(200);
    expect((await mine()).facts).toEqual([expect.objectContaining({ text: 'Lina likes short answers', offerId: 'card-1' })]);
    for (const brick of [lina, pepper]) expect((await brickReads(brick, 'lina')).body.facts?.map((fact) => fact.text)).toEqual(['Lina likes short answers']);
  });

  it('gives it to nobody else: not another person, their Brick, a visitor to hers, or a wrong token', async () => {
    await tapSave('Lina likes short answers');
    expect((await brickReads(omarsBrick, 'omar')).body.facts).toEqual([]);
    // Someone else talking to Lina's Brick, and Lina named to someone else's Brick
    expect((await brickReads(lina, 'omar')).status).toBe(404);
    expect((await brickReads(omarsBrick, 'lina')).status).toBe(404);
    expect((await mine('omar')).facts).toEqual([]);
    expect((await readForBrick(botServer(`/api/bots/${lina}/shared-facts?userId=${people.lina.uuid}`, 'GET', 'wrong'), id(lina))).status).toBe(401);
    expect((await tapSave('x', undefined, 'guest')).status).toBe(403);
    expect((await tapSave('x', undefined, null)).status).toBe(401);
  });

  it('keeps one of the same fact, however it is typed', async () => {
    await tapSave('Lina likes short answers');
    await tapSave('lina likes SHORT answers.');
    expect((await mine()).facts).toHaveLength(1);
    expect(factHash('Lina likes short answers.')).toBe(factHash(' lina  likes short answers'));
  });

  it('refuses a password or a key, on save and on edit, and keeps nothing of it', async () => {
    expect((await tapSave('My wifi password: Tr0ub4dor&3x')).status).toBe(422);
    expect((await mine()).facts).toEqual([]);
    const fact = (await (await tapSave('Lina likes tea')).json()) as { fact: { id: string } };
    const changed = await edit(as('lina', `/api/me/shared-facts/${fact.fact.id}`, 'PATCH', { text: `token = ${['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_')}` }), id(fact.fact.id));
    expect(changed.status).toBe(422);
    expect((await mine()).facts.map((row) => row.text)).toEqual(['Lina likes tea']);
  });

  it('holds its limits: length and how many', async () => {
    expect((await tapSave('a'.repeat(FACT_MAX_CHARS + 1))).status).toBe(400);
    await prisma.ownerFact.createMany({ data: Array.from({ length: FACTS_MAX - 1 }, (_, n) => ({ ownerId: people.lina.id, state: 'saved', text: `fact ${n}`, textHash: factHash(`fact ${n}`) })) });
    const answers = await Promise.all([tapSave('one more'), tapSave('and another')]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect((await mine()).facts).toHaveLength(FACTS_MAX);
    // One already there can still be tapped again
    expect((await tapSave('fact 1')).status).toBe(200);
  });

  it('edits and forgets only the person’s own, and the Bricks see it at once', async () => {
    const { fact } = (await (await tapSave('Lina likes short answers')).json()) as { fact: { id: string } };
    expect((await edit(as('omar', `/api/me/shared-facts/${fact.id}`, 'PATCH', { text: 'mine now' }), id(fact.id))).status).toBe(404);
    expect((await forget(as('omar', `/api/me/shared-facts/${fact.id}`, 'DELETE'), id(fact.id))).status).toBe(404);
    expect((await edit(as('lina', `/api/me/shared-facts/${fact.id}`, 'PATCH', { text: 'Lina likes long answers' }), id(fact.id))).status).toBe(200);
    expect((await brickReads(pepper, 'lina')).body.facts?.map((row) => row.text)).toEqual(['Lina likes long answers']);
    await tapSave('Lina writes in Arabic');
    expect((await edit(as('lina', `/api/me/shared-facts/${fact.id}`, 'PATCH', { text: 'lina writes in arabic' }), id(fact.id))).status).toBe(409);
    expect((await forget(as('lina', `/api/me/shared-facts/${fact.id}`, 'DELETE'), id(fact.id))).status).toBe(200);
    expect((await brickReads(pepper, 'lina')).body.facts?.map((row) => row.text)).toEqual(['Lina writes in Arabic']);
    // Only its hash stays, so no night note offers it again
    expect(await prisma.ownerFact.findUnique({ where: { id: fact.id }, select: { state: true, text: true } })).toEqual({ state: 'declined', text: null });
  });

  it('requires a signed-in person to forget a fact, even if a Brick names its owner', async () => {
    const { fact } = (await (await tapSave('Lina likes short answers')).json()) as { fact: { id: string } };
    const path = `/api/me/shared-facts/${fact.id}`;
    session.mockResolvedValue(null);
    for (const who of ['lina', 'omar']) {
      expect((await forget(botServer(`${path}?userId=${people[who].uuid}`, 'DELETE'), id(fact.id))).status).toBe(401);
    }
    expect((await mine()).facts).toHaveLength(1);
    expect((await forget(as('omar', path, 'DELETE'), id(fact.id))).status).toBe(404);
    expect((await forget(as('lina', path, 'DELETE'), id(fact.id))).status).toBe(200);
    expect((await mine()).facts).toEqual([]);
  });

  it('goes with the account', async () => {
    const user = await prisma.user.create({ data: { uuid: `gone-${tag}`, name: 'gone' } });
    await prisma.ownerFact.create({ data: { ownerId: user.id, state: 'saved', text: 'x', textHash: factHash('x') } });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.ownerFact.count({ where: { ownerId: user.id } })).toBe(0);
  });
});
