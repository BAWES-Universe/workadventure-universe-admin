/**
 * A Brick changing itself at its owner's ask (lib/brick-self.ts), against a real database: only that Brick changes, only for
 * its owner, and the answer says what it was. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway
 * database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/brick-self-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ ...jest.requireActual('@/lib/auth-session'), getSessionUser: jest.fn() }));

import { prisma } from '@/lib/db';
import { makeBrick } from '@/lib/brick-make';
import { INSTRUCTIONS_MAX } from '@/lib/brick';
import { changeItself } from '@/lib/brick-self';
import { PATCH } from '@/app/api/bricks/[id]/route';
import { getSessionUser } from '@/lib/auth-session';
import { NextRequest } from 'next/server';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const people: string[] = [];

async function person(name: string) {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  return user;
}

const row = (id: string) => prisma.bot.findUniqueOrThrow({ where: { id }, select: { name: true, characterTextureId: true, chatInstructions: true, updatedById: true, enabled: true } });

run('a Brick changes itself when its owner asks', () => {
  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('writes what was asked for, answers what it was, and leaves everyone else’s alone', async () => {
    const sara = await person('self-sara');
    const omar = await person('self-omar');
    const made = await makeBrick(sara.id, { name: 'Pixel', chatInstructions: 'Keep it short.' });

    expect(await changeItself(made.id, { userId: omar.uuid, name: 'Mine' })).toMatchObject({ ok: false, status: 404 });
    expect((await row(made.id)).name).toBe('Pixel');

    const answer = await changeItself(made.id, { userId: sara.uuid, name: 'Chef', characterTextureId: 'brick-teal', personality: { mode: 'add', text: 'Be playful.' } });
    expect(answer).toEqual({
      ok: true,
      changed: {
        name: { before: 'Pixel', after: 'Chef' },
        characterTextureId: { before: made.characterTextureId, after: 'brick-teal' },
        chatInstructions: { before: 'Keep it short.', after: 'Keep it short.\n\nBe playful.' },
      },
    });
    expect(await row(made.id)).toEqual({ name: 'Chef', characterTextureId: 'brick-teal', chatInstructions: 'Keep it short.\n\nBe playful.', updatedById: sara.id, enabled: true });
    // Marked as the page's save marks it, so others who run a shared Brick are told
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: made.id }, select: { instructionsChangedById: true } })).toEqual({ instructionsChangedById: sara.id });
  });

  it('puts the old values back only while the Brick is still what was changed to', async () => {
    const nora = await person('self-nora');
    const made = await makeBrick(nora.id, { name: 'Dot', chatInstructions: 'Keep it short.' });
    await changeItself(made.id, { userId: nora.uuid, name: 'Chef', personality: { mode: 'add', text: 'Be playful.' } });
    (getSessionUser as jest.Mock).mockResolvedValue({ id: nora.id, uuid: nora.uuid, email: nora.email });
    const undo = () =>
      PATCH(
        new NextRequest(`http://localhost:3333/api/bricks/${made.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: 'Dot', chatInstructions: 'Keep it short.', expected: { name: 'Chef', chatInstructions: 'Keep it short.\n\nBe playful.' } }),
        }),
        { params: Promise.resolve({ id: made.id }) },
      );
    await changeItself(made.id, { userId: nora.uuid, personality: { mode: 'add', text: 'Use lists.' } });
    expect((await undo()).status).toBe(409);
    expect((await row(made.id)).chatInstructions).toContain('Use lists.');
    await changeItself(made.id, { userId: nora.uuid, personality: { mode: 'replace', text: 'Keep it short.\n\nBe playful.' } });
    expect((await undo()).status).toBe(200);
    expect(await row(made.id)).toMatchObject({ name: 'Dot', chatInstructions: 'Keep it short.' });
  });

  it('never replaces by asking a personality too long to be put back', async () => {
    const lina = await person('self-lina');
    const made = await makeBrick(lina.id, { name: 'Sage', chatInstructions: 'Keep it short.' });
    // Saved when a personality could be longer than it can today
    const old = 'a'.repeat(INSTRUCTIONS_MAX + 500);
    await prisma.bot.update({ where: { id: made.id }, data: { chatInstructions: old } });
    for (const mode of ['replace', 'add'] as const) {
      const refused = await changeItself(made.id, { userId: lina.uuid, name: 'Chef', personality: { mode, text: 'Be brief.' } });
      expect(refused).toMatchObject({ ok: false, status: 400, error: expect.stringContaining('Nothing was changed') });
    }
    expect(await row(made.id)).toMatchObject({ name: 'Sage', chatInstructions: old });
    // Everything else about it still changes by asking
    expect(await changeItself(made.id, { userId: lina.uuid, name: 'Chef' })).toEqual({ ok: true, changed: { name: { before: 'Sage', after: 'Chef' } } });
    // Once shortened on the page, asking works again and so does its Undo
    (getSessionUser as jest.Mock).mockResolvedValue({ id: lina.id, uuid: lina.uuid, email: lina.email });
    const save = (body: unknown) =>
      PATCH(new NextRequest(`http://localhost:3333/api/bricks/${made.id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: made.id }) });
    expect((await save({ chatInstructions: 'Keep it short.' })).status).toBe(200);
    expect(await changeItself(made.id, { userId: lina.uuid, personality: { mode: 'replace', text: 'Be brief.' } })).toMatchObject({ ok: true });
    expect((await save({ chatInstructions: 'Keep it short.', expected: { chatInstructions: 'Be brief.' } })).status).toBe(200);
    expect((await row(made.id)).chatInstructions).toBe('Keep it short.');
  });
});
