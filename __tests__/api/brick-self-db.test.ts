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
import { changeItself, readSelf } from '@/lib/brick-self';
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

    const before = { name: 'Pixel', characterTextureId: made.characterTextureId, chatInstructions: 'Keep it short.' };
    expect(await readSelf(made.id, omar.uuid)).toBeNull();
    expect(await readSelf(made.id, sara.uuid)).toEqual(before);
    expect(await changeItself(made.id, { userId: omar.uuid, name: 'Mine', expected: before })).toMatchObject({ ok: false, status: 404 });
    expect((await row(made.id)).name).toBe('Pixel');

    const answer = await changeItself(made.id, { userId: sara.uuid, expected: before, name: 'Chef', characterTextureId: 'brick-teal', personality: { mode: 'add', text: 'Be playful.' } });
    expect(answer).toEqual({
      ok: true,
      changed: {
        name: { before: 'Pixel', after: 'Chef' },
        characterTextureId: { before: made.characterTextureId, after: 'brick-teal' },
        chatInstructions: { before: 'Keep it short.', after: 'Keep it short.\n\nBe playful.' },
      },
    });
    expect(await row(made.id)).toEqual({ name: 'Chef', characterTextureId: 'brick-teal', chatInstructions: 'Keep it short.\n\nBe playful.', updatedById: sara.id, enabled: true });
  });

  it('applies a competing edit only once and keeps the settings notice for the people who share it', async () => {
    const owner = await person('self-race');
    const made = await makeBrick(owner.id, { name: 'Brick' });
    const set = (text: string) => changeItself(made.id, {
      userId: owner.uuid, expected: { chatInstructions: null }, personality: { mode: 'replace', text },
    });
    const answers = await Promise.all([set('Be brief.'), set('Be detailed.')]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers).toContainEqual(expect.objectContaining({ ok: false, status: 409 }));
    const record = await prisma.bot.findUniqueOrThrow({
      where: { id: made.id }, select: { instructionsChangedById: true, instructionsChangedAt: true },
    });
    expect(record).toEqual({ instructionsChangedById: owner.id, instructionsChangedAt: expect.any(Date) });
  });

  it('cannot overwrite older instructions that the normal owner save could not restore', async () => {
    const owner = await person('self-long');
    const made = await makeBrick(owner.id, { name: 'Brick' });
    const long = 'x'.repeat(INSTRUCTIONS_MAX + 1);
    await prisma.bot.update({ where: { id: made.id }, data: { chatInstructions: long } });
    const result = await changeItself(made.id, {
      userId: owner.uuid, name: 'Chef', expected: { name: 'Brick', chatInstructions: long },
      personality: { mode: 'replace', text: 'Be brief.' },
    });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(await row(made.id)).toMatchObject({ name: 'Brick', chatInstructions: long });
  });

  it('puts the old values back only while the Brick is still what was changed to', async () => {
    const nora = await person('self-nora');
    const made = await makeBrick(nora.id, { name: 'Dot', chatInstructions: 'Keep it short.' });
    await changeItself(made.id, { userId: nora.uuid, expected: { name: 'Dot', chatInstructions: 'Keep it short.' }, name: 'Chef', personality: { mode: 'add', text: 'Be playful.' } });
    (getSessionUser as jest.Mock).mockResolvedValue({ id: nora.id, uuid: nora.uuid, email: nora.email });
    const undo = () =>
      PATCH(
        new NextRequest(`http://localhost:3333/api/bricks/${made.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: 'Dot', chatInstructions: 'Keep it short.', expected: { name: 'Chef', chatInstructions: 'Keep it short.\n\nBe playful.' } }),
        }),
        { params: Promise.resolve({ id: made.id }) },
      );
    await changeItself(made.id, { userId: nora.uuid, expected: { chatInstructions: 'Keep it short.\n\nBe playful.' }, personality: { mode: 'add', text: 'Use lists.' } });
    expect((await undo()).status).toBe(409);
    expect((await row(made.id)).chatInstructions).toContain('Use lists.');
    await changeItself(made.id, { userId: nora.uuid, expected: { chatInstructions: 'Keep it short.\n\nBe playful.\n\nUse lists.' }, personality: { mode: 'replace', text: 'Keep it short.\n\nBe playful.' } });
    expect((await undo()).status).toBe(200);
    expect(await row(made.id)).toMatchObject({ name: 'Dot', chatInstructions: 'Keep it short.' });
  });
});
