/**
 * A handover note (universe-ux #145), against a real database: saved only by the person's own session, read only by them,
 * outlives its Brick, never anything that looks like a key, gone on Delete and with the account. Runs only with
 * ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/handovers-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { createBrick } from '@/lib/brick-create';
import { GET as list, POST as save } from '@/app/api/me/handovers/route';
import { DELETE as remove } from '@/app/api/me/handovers/[id]/route';
import type { Handover } from '@/lib/handovers';
import { factsForBrick } from '@/lib/shared-facts';
import { BrickHandoverGone, makeBrickOnce, newBrickRequestSchema } from '@/lib/brick-make';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const session = getSessionUser as jest.Mock;
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; uuid: string }> = {};
let juno = '';
let pip = '';

type Who = 'lina' | 'omar' | null;
function as(who: Who, method = 'GET', body?: unknown) {
  session.mockResolvedValue(who ? { id: people[who].id, uuid: people[who].uuid, email: `${who}-${tag}@example.test`, name: who, tags: [], isSuperAdmin: false } : null);
  return new NextRequest('http://localhost/api/me/handovers', { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
}
const note = (botId: string, over: Record<string, unknown> = {}) => ({ botId, did: ['Sorted your orders each morning.'], learned: ['Stock lists work best sorted by shelf.'], open: [], ...over });
const tapSave = (body: unknown, who: Who = 'lina') => save(as(who, 'POST', body));
const mine = async (who: Who = 'lina') => ((await (await list(as(who))).json()) as { handovers: Handover[] }).handovers;
const del = async (who: Who, id: string) => (await remove(as(who, 'DELETE'), { params: Promise.resolve({ id }) })).status;

run('handover notes (real database)', () => {
  beforeAll(async () => {
    for (const name of ['lina', 'omar']) {
      const user = await prisma.user.create({ data: { uuid: `h-${name}-${tag}`, email: `h-${name}-${tag}@example.test`, name } });
      people[name] = { id: user.id, uuid: user.uuid };
    }
    juno = (await createBrick({ ownerId: people.lina.id, name: 'Juno' })).id;
    pip = (await createBrick({ ownerId: people.lina.id, name: 'Pip' })).id;
  });

  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { id: { in: [juno, pip] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.brickHandover.deleteMany({ where: { ownerId: { in: Object.values(people).map((person) => person.id) } } });
  });

  it('keeps the ticked lines on the owner’s tap, one note a Brick, for them alone', async () => {
    expect((await tapSave(note(juno))).status).toBe(200);
    expect((await tapSave(note(juno, { open: ['The spring list is half done.'], goodbye: 'Thank you.' }))).status).toBe(200);
    expect(await mine()).toEqual([expect.objectContaining({ botId: juno, name: 'Juno', gone: false, open: ['The spring list is half done.'], goodbye: 'Thank you.' })]);
    expect(await mine('omar')).toEqual([]);
    expect((await list(as(null))).status).toBe(401);
  });

  it('keeps nothing for another person’s Brick, nothing with a key, and nothing when nothing was ticked', async () => {
    expect((await tapSave(note(juno), 'omar')).status).toBe(404);
    const key = ['sk', 'proj', 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2'].join('-');
    expect((await tapSave(note(juno, { learned: [`The key is ${key}`] }))).status).toBe(422);
    expect((await tapSave({ botId: juno, did: [], learned: [], open: [] })).status).toBe(400);
    expect(await mine()).toEqual([]);
  });

  it('outlives its Brick, and goes only when they delete it', async () => {
    await tapSave(note(pip));
    await prisma.bot.delete({ where: { id: pip } });
    const [kept] = await mine();
    expect(kept).toMatchObject({ name: 'Pip', gone: true, did: ['Sorted your orders each morning.'] });
    expect((await tapSave(note(pip))).status).toBe(404);
    expect(await del('omar', kept.id)).toBe(404);
    expect(await del('lina', kept.id)).toBe(200);
    expect(await mine()).toEqual([]);
  });

  it('starts a new Brick from a note by its id, which only the owner’s own chat reads', async () => {
    await tapSave(note(juno, { open: ['Call the supplier on Tuesday.'] }));
    const [saved] = await mine();
    const asked = newBrickRequestSchema.parse({ name: 'Juno again', handoverId: saved.id });
    await expect(makeBrickOnce(people.omar.id, asked)).rejects.toBeInstanceOf(BrickHandoverGone);
    const { brick } = await makeBrickOnce(people.lina.id, asked);
    try {
      // Nothing of the note is on the Brick itself: a visit or a template has nothing to copy
      const stored = await prisma.bot.findUniqueOrThrow({ where: { id: brick.id } });
      expect(stored).toMatchObject({ startHandoverId: saved.id, chatInstructions: null });
      expect(JSON.stringify(stored)).not.toContain('supplier');
      expect((await factsForBrick(brick.id, people.lina.uuid))?.startedFrom).toMatchObject({ name: 'Juno', open: ['Call the supplier on Tuesday.'] });
      expect(await factsForBrick(brick.id, people.omar.uuid)).toBeNull();
      expect((await factsForBrick(juno, people.lina.uuid))?.startedFrom).toBeUndefined();
      await del('lina', saved.id);
      expect((await factsForBrick(brick.id, people.lina.uuid))?.startedFrom).toBeUndefined();
    } finally {
      await prisma.bot.delete({ where: { id: brick.id } });
    }
  });

  it('goes with the account', async () => {
    const user = await prisma.user.create({ data: { uuid: `h-gone-${tag}`, email: `h-gone-${tag}@example.test`, name: 'gone' } });
    await prisma.brickHandover.create({ data: { ownerId: user.id, botId: 'was-here', name: 'Old', note: { did: ['x'] } } });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.brickHandover.count({ where: { ownerId: user.id } })).toBe(0);
  });
});
