/**
 * @jest-environment node
 *
 * A first place of one's own, on a real database. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL whose user may
 * create databases.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { createThrowaway, deploy, dropThrowaway, type Throwaway } from '../helpers/migration-upgrade';
import { ownWorld } from '@/lib/first-place';

const run = process.env.ROLES_DB_TEST === 'yes' && process.env.DATABASE_URL ? describe : describe.skip;

jest.setTimeout(600_000);
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

run('a first place of your own', () => {
  let db: Throwaway | undefined;
  let pool: Pool;
  let prisma: PrismaClient;

  beforeAll(async () => {
    db = await createThrowaway('first_place');
    expect(deploy(db).status).toBe(0);
    pool = new Pool({ connectionString: db.url });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    if (db) await dropThrowaway(db);
  });

  const person = (who: string, name: string | null) =>
    prisma.user.create({ data: { uuid: `${who}-uuid`, email: `${who}@example.test`, name } });

  it('makes a members-only universe and world, once, with its maker as Admin', async () => {
    const sara = await person('sara', 'Sara Ali');
    const [first, second] = await Promise.all([ownWorld(sara, prisma), ownWorld(sara, prisma)]);
    expect(second.id).toBe(first.id);
    expect(first.universe).toMatchObject({ slug: 'sara', name: "Sara's universe" });
    const universes = await prisma.universe.findMany({ where: { ownerId: sara.id }, include: { worlds: true } });
    expect(universes).toHaveLength(1);
    expect(universes[0]).toMatchObject({ isPublic: false });
    expect(universes[0].worlds).toEqual([expect.objectContaining({ slug: 'main', isPublic: false })]);
    const membership = await prisma.worldMember.findFirst({ where: { worldId: first.id, userId: sara.id } });
    expect(membership?.tags).toContain('admin');
  });

  it('takes another address when the name is taken, and never uses an email address for one', async () => {
    const other = await person('sara2', 'Sara');
    expect((await ownWorld(other, prisma)).universe.slug).toBe('sara-2');
    const nameless = await person('mail', 'mail@example.test');
    const world = await ownWorld(nameless, prisma);
    expect(world.universe).toMatchObject({ slug: 'universe', name: 'My universe' });
  });

  it('uses what they already have', async () => {
    const owner = await person('omar', 'Omar');
    const universe = await prisma.universe.create({ data: { slug: 'omars', name: 'Omar Co', ownerId: owner.id, isPublic: true } });
    // A universe with no world yet gets one, members only, and keeps its own setting.
    const made = await ownWorld(owner, prisma);
    expect(made.universe.id).toBe(universe.id);
    expect((await prisma.universe.findUniqueOrThrow({ where: { id: universe.id } })).isPublic).toBe(true);
    // And then that world is the one.
    expect((await ownWorld(owner, prisma)).id).toBe(made.id);
    expect(await prisma.world.count({ where: { universeId: universe.id } })).toBe(1);
  });
});
