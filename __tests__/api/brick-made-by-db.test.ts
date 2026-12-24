/**
 * "Made by" on a Brick (the new Brick's hello, 8 Dec) against a real database: a Brick made in its owner's chat with another of
 * their Bricks remembers that one, a request can never name a maker, and a maker that is deleted, undone or not the person's
 * any more is shown as none. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/brick-made-by-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
// The real Brick writer, behind a spy: one test uses it to rename the maker from another connection while a make holds it
jest.mock('@/lib/brick-create', () => {
  const actual = jest.requireActual('@/lib/brick-create');
  return { ...actual, createBrick: jest.fn(actual.createBrick) };
});
// The real limits, behind a spy: one test uses it to delete the maker between the first look and the transaction
jest.mock('@/lib/bot-limits', () => {
  const actual = jest.requireActual('@/lib/bot-limits');
  return { ...actual, getBrickLimits: jest.fn(actual.getBrickLimits) };
});

import { getBrickLimits } from '@/lib/bot-limits';
import { createBrick } from '@/lib/brick-create';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { ensureDefaultBrick, listBricks } from '@/lib/brick-default';
import { deleteBrick, undoBrickDelete } from '@/lib/brick-delete';
import { makeBrick, makeBrickFromChat } from '@/lib/brick-make';
import { POST as postBrick } from '@/app/api/bricks/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const session = getSessionUser as jest.Mock;
type Person = { id: string; email: string; uuid: string };
let sara: Person, omar: Person;
let sarasFirst = '';
let omarsFirst = '';

const post = (body: unknown) => postBrick(new NextRequest('http://localhost/api/bricks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
const fromChat = (via: string, person: Person, name: string, extra: Record<string, unknown> = {}) => makeBrickFromChat(via, { userId: person.uuid, name, ...extra } as never);

run('Made by, in a real database', () => {
  beforeAll(async () => {
    const person = async (name: string): Promise<Person> => {
      const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
      return { id: user.id, email: user.email!, uuid: user.uuid };
    };
    sara = await person('sara');
    omar = await person('omar');
    sarasFirst = (await ensureDefaultBrick(sara.id)).brick!.id;
    omarsFirst = (await ensureDefaultBrick(omar.id)).brick!.id;
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
    await prisma.bot.deleteMany({ where: { ownerId: { in: [sara.id, omar.id] } } });
    await prisma.defaultBrick.deleteMany({ where: { userId: { in: [sara.id, omar.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [sara.id, omar.id] } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
    await prisma.bot.deleteMany({ where: { ownerId: { in: [sara.id, omar.id] }, id: { notIn: [sarasFirst, omarsFirst] } } });
    await prisma.bot.updateMany({ where: { id: { in: [sarasFirst, omarsFirst] } }, data: { deletedAt: null, goneAt: null, enabledBeforeDelete: null } });
    session.mockResolvedValue({ id: sara.id, email: sara.email, name: 'x', isSuperAdmin: false });
  });

  it('remembers the Brick that made it when the person asked in their chat with it, and shows it on the card', async () => {
    const answer = await fromChat(sarasFirst, sara, 'Recipe Brick');
    expect(answer).toMatchObject({ ok: true, made: true, brick: { name: 'Recipe Brick', madeBy: { id: sarasFirst, name: 'Brick' } } });
    const row = await prisma.bot.findFirstOrThrow({ where: { ownerId: sara.id, name: 'Recipe Brick' } });
    expect(row.madeByBrickId).toBe(sarasFirst);
    const listed = (await listBricks(sara.id)).find((brick) => brick.id === row.id);
    expect(listed?.madeBy).toEqual({ id: sarasFirst, name: 'Brick' });
  });

  it('shows the maker by its name now, after the maker is renamed', async () => {
    await fromChat(sarasFirst, sara, 'Recipe Brick');
    await prisma.bot.update({ where: { id: sarasFirst }, data: { name: 'Kai' } });
    expect((await listBricks(sara.id)).find((brick) => brick.name === 'Recipe Brick')?.madeBy).toEqual({ id: sarasFirst, name: 'Kai' });
    await prisma.bot.update({ where: { id: sarasFirst }, data: { name: 'Brick' } });
  });

  it('is none for a Brick made any other way: New Brick, a make with no maker', async () => {
    expect((await makeBrick(sara.id, { name: 'By hand' })).madeBy).toBeNull();
    const response = await post({ name: 'From the form' });
    expect(response.status).toBe(201);
    expect((await response.json()).brick.madeBy).toBeNull();
    expect((await prisma.bot.findMany({ where: { ownerId: sara.id, madeByBrickId: { not: null } } })).length).toBe(0);
  });

  it('cannot be named by a request, not by New Brick and not by the chat path', async () => {
    const forged = await post({ name: 'Forged', madeByBrickId: sarasFirst });
    expect(forged.status).toBe(400);
    expect(await prisma.bot.count({ where: { ownerId: sara.id, name: 'Forged' } })).toBe(0);
  });

  it('is never another person’s Brick: asking through a Brick that is not theirs makes nothing', async () => {
    const answer = await fromChat(omarsFirst, sara, 'Stolen maker');
    expect(answer).toMatchObject({ ok: false, status: 404 });
    expect(await prisma.bot.count({ where: { ownerId: sara.id, name: 'Stolen maker' } })).toBe(0);
  });

  it('is none while the maker is deleted, comes back with Undo, and is none for ever once the maker row is gone', async () => {
    const maker = await makeBrick(sara.id, { name: 'Maker' });
    const made = await fromChat(maker.id, sara, 'Child');
    expect(made).toMatchObject({ ok: true, brick: { madeBy: { id: maker.id, name: 'Maker' } } });
    const childId = (made as { brick: { id: string } }).brick.id;
    await deleteBrick(maker.id, sara.id);
    expect((await listBricks(sara.id)).find((brick) => brick.id === childId)?.madeBy).toBeNull();
    await undoBrickDelete(maker.id, sara.id);
    expect((await listBricks(sara.id)).find((brick) => brick.id === childId)?.madeBy).toEqual({ id: maker.id, name: 'Maker' });
    await prisma.bot.delete({ where: { id: maker.id } });
    const row = await prisma.bot.findUniqueOrThrow({ where: { id: childId } });
    expect(row.madeByBrickId).toBeNull();
    expect((await listBricks(sara.id)).find((brick) => brick.id === childId)?.madeBy).toBeNull();
  });

  it('answers not found, and makes nothing, when the Brick that asks is deleted or purged before the write, and never a 500', async () => {
    const maker = await makeBrick(sara.id, { name: 'Maker' });
    await deleteBrick(maker.id, sara.id);
    // The first look is what the real call does before the transaction; here the Brick is gone by the time of the write
    expect(await fromChat(maker.id, sara, 'Too late')).toMatchObject({ ok: false, status: 404 });
    await prisma.bot.delete({ where: { id: maker.id } });
    expect(await fromChat(maker.id, sara, 'Too late')).toMatchObject({ ok: false, status: 404 });
    expect(await prisma.bot.count({ where: { ownerId: sara.id, name: 'Too late' } })).toBe(0);
  });

  it('answers not found, and makes nothing, when the Brick that asks is deleted after the first look and before the write (the check inside the transaction)', async () => {
    const maker = await makeBrick(sara.id, { name: 'Maker' });
    // getBrickLimits is read after the first look (ownerAskingThrough) and before the transaction: delete the maker right there
    const limits = getBrickLimits as jest.Mock;
    const real = limits.getMockImplementation()!;
    limits.mockImplementationOnce(async (...args: unknown[]) => {
      await deleteBrick(maker.id, sara.id);
      return real(...args);
    });
    expect(await fromChat(maker.id, sara, 'Between')).toMatchObject({ ok: false, status: 404 });
    expect(limits).toHaveBeenCalled();
    expect(await prisma.bot.count({ where: { ownerId: sara.id, name: 'Between' } })).toBe(0);
  });

  it('does not hold up an ordinary change of the maker (a rename) while it makes', async () => {
    const maker = await makeBrick(sara.id, { name: 'Maker' });
    const writer = createBrick as jest.Mock;
    const real = writer.getMockImplementation()!;
    let outcome = '';
    writer.mockImplementationOnce(async (...args: unknown[]) => {
      // This runs inside the make's transaction, after the maker is held: another connection renames the maker now
      outcome = await Promise.race([
        prisma.bot.update({ where: { id: maker.id }, data: { name: 'Renamed maker' } }).then(() => 'renamed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('waited'), 1500)),
      ]);
      return real(...args);
    });
    expect(await fromChat(maker.id, sara, 'Child of a rename')).toMatchObject({ ok: true });
    expect(outcome).toBe('renamed');
  });

  it('holds the Brick that asks while it makes, so a purge that comes meanwhile waits and the make still succeeds', async () => {
    const maker = await makeBrick(sara.id, { name: 'Maker' });
    const made = await fromChat(maker.id, sara, 'Child');
    expect(made).toMatchObject({ ok: true, brick: { madeBy: { id: maker.id } } });
    const childId = (made as { brick: { id: string } }).brick.id;
    // Many makes and a purge at once: every make is either made with its maker, or not found: never an error
    const results = await Promise.allSettled([
      ...Array.from({ length: 4 }, (_, n) => fromChat(maker.id, sara, `Race ${n}`, { evenIfThere: true })),
      prisma.bot.delete({ where: { id: maker.id } }),
    ]);
    for (const result of results.slice(0, 4)) {
      expect(result.status).toBe('fulfilled');
      expect((result as PromiseFulfilledResult<{ ok: boolean; status?: number }>).value.ok === true || (result as PromiseFulfilledResult<{ status?: number }>).value.status === 404).toBe(true);
    }
    expect((await prisma.bot.findUniqueOrThrow({ where: { id: childId } })).madeByBrickId).toBeNull();
  });

  it('is none when the maker is not this person’s Brick any more', async () => {
    const maker = await makeBrick(sara.id, { name: 'Maker' });
    const made = await fromChat(maker.id, sara, 'Child');
    const childId = (made as { brick: { id: string } }).brick.id;
    await prisma.bot.update({ where: { id: maker.id }, data: { ownerId: omar.id } });
    expect((await listBricks(sara.id)).find((brick) => brick.id === childId)?.madeBy).toBeNull();
  });

  it('answers the Brick it already made with its maker, and makes no second one', async () => {
    await fromChat(sarasFirst, sara, 'Recipe Brick');
    const again = await fromChat(sarasFirst, sara, 'Recipe Brick');
    expect(again).toMatchObject({ ok: true, made: false, brick: { madeBy: { id: sarasFirst } } });
  });
});
