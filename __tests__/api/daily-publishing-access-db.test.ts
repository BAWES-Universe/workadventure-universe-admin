/** ROLES_DB_TEST=yes on a migrated throwaway database. */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { listTeams, teamMembers, visibleItems } from '@/lib/daily-publishing/access';
import { teamView } from '@/lib/daily-publishing/read';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('Daily publishing checks current access to old events', () => {
  const owner = randomUUID();
  const reader = randomUUID();
  const guest = randomUUID();
  const team = randomUUID();
  const quiz = randomUUID();

  beforeAll(async () => {
    await prisma.user.createMany({ data: [
      { id: owner, uuid: randomUUID(), name: 'Sara' },
      { id: reader, uuid: randomUUID(), name: 'Omar' },
      { id: guest, uuid: randomUUID(), name: 'Guest', isGuest: true },
    ] });
    await prisma.universe.create({ data: { id: team, slug: team, name: 'Falcon', ownerId: owner } });
    await prisma.universeMember.createMany({ data: [reader, guest].map(userId => ({ userId, universeId: team })) });
  });

  afterAll(async () => {
    await prisma.discoverHold.deleteMany({ where: { sourceId: quiz } });
    await prisma.ban.deleteMany({ where: { bannedById: owner } });
    await prisma.universe.deleteMany({ where: { id: team } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, reader, guest] } } });
    await prisma.$disconnect();
  });

  it('pins show only a currently accessible exact publication and never a newer draft title', async () => {
    const source = randomUUID();
    await prisma.artifact.create({ data: {
      id: quiz, makerBotId: randomUUID(), ownerId: owner, makerName: 'Brick', title: 'Private draft',
      kind: 'app', latestVersion: 2, openScope: 'link', publishedVersion: 1, publishedTitle: 'Public quiz',
      copyAncestors: [source], versions: { create: [
        { number: 1, title: 'Original', fileKey: randomUUID(), sizeBytes: 1 },
        { number: 2, title: 'Private draft', fileKey: randomUUID(), sizeBytes: 1 },
      ] },
    } });
    const pin = { artifactId: quiz, version: 1, teamCopyId: null };
    const refs = [{ ...pin, version: 2 }, pin, { ...pin, teamCopyId: randomUUID() }];
    const pins = () => visibleItems(prisma, refs, { publicOwnerId: owner });
    expect(await pins()).toEqual([null, expect.objectContaining({ title: 'Public quiz', version: 1 }), null]);
    expect(await visibleItems(prisma, refs, { ownerId: reader })).toEqual([null, null, null]);
    expect((await visibleItems(prisma, refs, { ownerId: owner }))[0]).toMatchObject({ title: 'Private draft', canPin: false });

    await prisma.discoverHold.create({ data: { kind: 'artifact', key: source, sourceId: quiz, reason: 'policy' } });
    expect(await pins()).toEqual([null, null, null]);
    await prisma.discoverHold.updateMany({ where: { sourceId: quiz }, data: { releasedAt: new Date() } });
    expect((await pins())[1]).toMatchObject({ title: 'Public quiz' });
    await prisma.artifact.update({ where: { id: quiz }, data: { openScope: 'me' } });
    expect(await pins()).toEqual([null, null, null]);
    await prisma.artifact.update({ where: { id: quiz }, data: { openScope: 'link', publishedVersion: null } });
    expect(await pins()).toEqual([null, null, null]);
    await prisma.artifact.delete({ where: { id: quiz } });
    expect(await visibleItems(prisma, refs, { ownerId: owner })).toEqual([null, null, null]);
  });

  it('excludes guests and bans, including a world ban that left the membership in place', async () => {
    expect(await listTeams(prisma, owner)).toEqual([{ id: team, name: 'Falcon' }]);
    expect(await listTeams(prisma, guest)).toEqual([]);
    expect(await teamMembers(prisma, guest, team)).toBeNull();
    expect(await teamMembers(prisma, reader, team)).toEqual([{ id: reader, name: 'Omar' }, { id: owner, name: 'Sara' }]);
    const world = await prisma.world.create({ data: { slug: 'hq', name: 'HQ', universeId: team } });
    const ban = await prisma.ban.create({ data: { userId: reader, worldId: world.id, bannedById: owner } });
    expect(await listTeams(prisma, reader)).toEqual([]);
    expect(await teamMembers(prisma, reader, team)).toBeNull();
    expect(await teamMembers(prisma, owner, team)).toEqual([{ id: owner, name: 'Sara' }]);
    await prisma.ban.update({ where: { id: ban.id }, data: { expiresAt: new Date(0) } });
    expect(await listTeams(prisma, reader)).toEqual([{ id: team, name: 'Falcon' }]);
  });

  it('returns team identities only and stops returning the copy on withdrawal or removal', async () => {
    await prisma.$transaction(async (tx) => {
      // Exercise the columns used from #1099 even on a base without its migration.
      await tx.$executeRaw`CREATE TEMP TABLE library_items (
        id text, universe_id text, source_artifact_id text, withdrawn_at timestamp, maker_name text, kind text
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE library_item_versions (
        item_id text, source_version int, number int, title text
      ) ON COMMIT DROP`;
      const copy = randomUUID();
      await tx.$executeRaw`INSERT INTO library_items VALUES (${copy}, ${team}, ${quiz}, NULL, 'Brick', 'app')`;
      await tx.$executeRaw`INSERT INTO library_item_versions VALUES (${copy}, 4, 1, 'Falcon quiz')`;
      const ref = { artifactId: quiz, version: 4, teamCopyId: copy };
      const items = () => visibleItems(tx, [ref], { teamId: team, viewerId: reader });
      expect(await items()).toEqual([{ artifactId: copy, teamCopyId: copy, version: 1, title: 'Falcon quiz', kind: 'app', makerName: 'Brick' }]);
      expect(await visibleItems(tx, [ref], { teamId: team, viewerId: guest })).toEqual([null]);
      await tx.$executeRaw`UPDATE pg_temp.library_items SET withdrawn_at = now()`;
      expect(await items()).toEqual([null]);
      await tx.$executeRaw`UPDATE pg_temp.library_items SET withdrawn_at = NULL`;
      await tx.universeMember.deleteMany({ where: { universeId: team, userId: reader } });
      expect(await items()).toEqual([null]);
      expect(await teamMembers(tx, reader, team)).toBeNull();
      await tx.universeMember.create({ data: { universeId: team, userId: reader } });
    });
  });

  it('opens the Library revision the receipt recorded when one source version has several', async () => {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE TEMP TABLE library_items (
        id text, universe_id text, source_artifact_id text, withdrawn_at timestamp, maker_name text, kind text
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE library_item_versions (
        item_id text, source_version int, number int, title text
      ) ON COMMIT DROP`;
      const copy = randomUUID();
      await tx.$executeRaw`INSERT INTO library_items VALUES (${copy}, ${team}, ${quiz}, NULL, 'Brick', 'app')`;
      // Revision 1 and 3 were both made from source version 4; revision 2 came from version 5 in between
      await tx.$executeRaw`INSERT INTO library_item_versions VALUES (${copy}, 4, 1, 'Early'), (${copy}, 5, 2, 'Middle'), (${copy}, 4, 3, 'Back again')`;
      const ref = { artifactId: quiz, version: 4, teamCopyId: copy };
      const open = async (teamCopyVersion?: number) => (await visibleItems(tx, [{ ...ref, teamCopyVersion }], { teamId: team, viewerId: reader }))[0];
      expect(await open(3)).toMatchObject({ version: 3, title: 'Back again' });
      expect(await open(1)).toMatchObject({ version: 1, title: 'Early' });
      expect(await open(2)).toBeNull();
    });
  });

  it('does not show activity of someone whose access ended while the team view was being read', async () => {
    const extra = randomUUID();
    await prisma.user.create({ data: { id: extra, uuid: randomUUID(), name: 'Dana' } });
    await prisma.universeMember.create({ data: { userId: extra, universeId: team } });
    // The event read is where another request commits: the viewer's own access ends, then Dana's
    const racing = (revoke: string) => new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'dailyPublication') {
          return { findMany: async (args: never) => {
            await prisma.universeMember.deleteMany({ where: { universeId: team, userId: revoke } });
            return target.dailyPublication.findMany(args);
          } };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    try {
      await expect(teamView(racing(reader) as typeof prisma, reader, team, '2026-12-17')).rejects.toMatchObject({ status: 404 });
      await prisma.universeMember.create({ data: { userId: reader, universeId: team } });
      const view = await teamView(racing(extra) as typeof prisma, reader, team, '2026-12-17');
      expect(view.members.map(member => member.id).sort()).toEqual([owner, reader].sort());
    } finally {
      await prisma.universeMember.deleteMany({ where: { universeId: team, userId: { in: [extra, reader] } } });
      await prisma.universeMember.create({ data: { userId: reader, universeId: team } });
      await prisma.user.delete({ where: { id: extra } });
    }
  });
});
