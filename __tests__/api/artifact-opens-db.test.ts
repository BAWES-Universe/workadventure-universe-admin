import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { acceptRender, eraseFactsOfPerson, OPEN_ROWS_PER_MINUTE } from '@/lib/artifact-analytics/facts';
import { makerOpens, withOpeningCounts } from '@/lib/artifact-analytics/open-counts';
import { sweepOpenReports } from '@/lib/artifact-analytics/open-sweep';

const db = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

db('maker-only opening counts on migrated Postgres', () => {
  const owner = randomUUID();
  const readers: string[] = Array.from({ length: 10 }, () => randomUUID());
  const person = { signedIn: true, identifier: owner };
  const now = new Date('2026-03-10T12:00:00Z');
  const id = randomUUID();
  const yesterday = new Date('2026-03-09T13:00:00Z');

  beforeAll(async () => {
    await prisma.user.createMany({ data: [owner, ...readers].map((id) => ({ id, uuid: id })) });
    await prisma.userPreference.create({ data: { userId: owner, key: 'timeZone', value: 'America/New_York' } });
    await prisma.artifact.create({ data: {
      id, ownerId: owner, makerBotId: 'sample', makerName: 'Scout', title: 'Winter menu',
      kind: 'page', chatRef: 'sample', openScope: 'chat',
    } });
    await prisma.artifactVersion.create({ data: { artifactId: id, number: 1, fileKey: 'sample', sizeBytes: 1 } });
  });

  beforeEach(async () => {
    await prisma.artifactFact.deleteMany({ where: { artifactId: id } });
    await prisma.$executeRaw`DELETE FROM artifact_open_reports WHERE artifact_id = ${id}`;
    await prisma.artifact.update({ where: { id }, data: { openScope: 'chat' } });
  });

  afterAll(async () => {
    await prisma.artifactFact.deleteMany({ where: { artifactId: id } });
    await prisma.artifact.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, ...readers] } } });
    await prisma.$disconnect();
  });

  async function seed(ids: string[], at = yesterday, surface = 'game') {
    await prisma.artifactFact.createMany({ data: ids.map((userId) => ({
      artifactId: id, version: 1, action: 'open', userId, occurredAt: at, verifiedRenderedAt: at, viewer: 'person', surface,
    })) });
  }

  const read = () => makerOpens(id, person);
  const list = () => withOpeningCounts({ artifacts: [{ id }] }, owner);

  it('refuses the maker, Brick and reviewer receipts, ignores lookups, and counts a guest only as an opening', async () => {
    for (const viewer of ['owner', 'brick', 'reviewer', 'person'] as const) {
      expect(await acceptRender({ artifactId: id, version: 1, viewer, userId: owner, surface: 'game',
        openingId: randomUUID(), openedAt: Date.now() })).toBe(false);
    }
    await prisma.artifactFact.create({ data: {
      artifactId: id, version: 1, action: 'open', viewer: 'person', userId: readers[0], occurredAt: yesterday, surface: 'game',
    } });
    await prisma.artifactFact.create({ data: {
      artifactId: id, version: 1, action: 'open', viewer: 'guest', occurredAt: yesterday, anonymousRenderedAt: yesterday, surface: 'public',
    } });
    await sweepOpenReports(now, id);
    expect((await read()).ranges['7']).toEqual({ opened: 1, people: null, small: true, capped: false, series: null, sources: null });
  });

  it('makes other accounts indistinguishable from missing and hides Just you on both paths', async () => {
    await seed(readers);
    await sweepOpenReports(now, id);
    const missing = { status: 404, code: 'not_found', message: 'No such artifact.' };
    await expect(makerOpens(id, { ...person, identifier: readers[0] })).rejects.toMatchObject(missing);
    await expect(makerOpens(randomUUID(), person)).rejects.toMatchObject(missing);
    await expect(makerOpens(id, { signedIn: false })).rejects.toMatchObject(missing);
    expect((await list()).artifacts).toEqual([{ id, opens7d: { opened: 10, capped: false } }]);
    await prisma.artifact.update({ where: { id }, data: { openScope: 'me' } });
    await expect(read()).rejects.toMatchObject(missing);
    expect((await list()).artifacts).toEqual([{ id }]);
  });

  it('publishes one snapshot across two processes, survives a rerun, and removes erased contributions', async () => {
    await seed(readers.slice(0, 5));
    await seed(readers.slice(0, 5), new Date('2026-01-10T10:00:00Z'), 'public');
    const results = await Promise.all([sweepOpenReports(now, id), sweepOpenReports(now, id)]);
    expect(results.sort()).toEqual([0, 1]);
    expect(await sweepOpenReports(now, id)).toBe(0);
    const before = await read();
    expect(before.ranges.all).toMatchObject({ opened: 10, people: 5, sources: { game: 5, public: 5 } });
    expect(JSON.stringify(before)).not.toContain(readers[0]);
    expect(await eraseFactsOfPerson(readers[0])).toBe(2);
    await prisma.user.delete({ where: { id: readers[0] } });
    expect((await list()).artifacts).toEqual([{ id }]);
    await expect(read()).rejects.toMatchObject({ status: 503 });
    await sweepOpenReports(now, id);
    const after = await read();
    expect(after.ranges['7']).toMatchObject({ opened: 4, small: true, people: null, series: null, sources: null });
    expect(after.ranges.all.opened).toBeNull();
    await prisma.user.create({ data: { id: readers[0], uuid: readers[0] } });
  });

  it('marks a full clock minute even when only a few openings rendered', async () => {
    await seed(readers);
    await prisma.artifactFact.createMany({ data: Array.from({ length: OPEN_ROWS_PER_MINUTE - readers.length }, () => ({
      artifactId: id, version: 1, action: 'open', viewer: 'guest', occurredAt: yesterday, surface: 'public',
    })) });
    await sweepOpenReports(now, id);
    expect((await read()).ranges['7']).toMatchObject({ capped: true, opened: 10 });
    expect((await list()).artifacts).toEqual([{ id, opens7d: { opened: 10, capped: true } }]);
  });

  it('keeps the UTC fallback on the correct day even just after midnight', async () => {
    await prisma.userPreference.deleteMany({ where: { userId: owner } });
    try {
      await seed(readers, new Date('2026-03-09T23:59:59Z'));
      await sweepOpenReports(new Date('2026-03-10T01:00:00Z'), id);
      expect((await read()).ranges['7'].series?.at(-1)).toEqual({ date: '2026-03-09', opened: 10 });
    } finally {
      await prisma.userPreference.create({ data: { userId: owner, key: 'timeZone', value: 'America/New_York' } });
    }
  });

  it('withholds a small source and a small difference of distinct accounts even for a busy older week', async () => {
    await seed(readers.slice(0, 5));
    await seed([readers[0]], yesterday, 'public');
    await seed(readers.slice(0, 6), new Date('2026-02-28T12:00:00Z'));
    await sweepOpenReports(now, id);
    const { ranges } = await read();
    expect(ranges['7']).toMatchObject({ opened: 6, people: 5, sources: null });
    expect(ranges['30'].people).toBeNull();
    expect(ranges.all.opened).toBeNull();
  });

  it('uses the 23-hour local date and prevents subtraction by a different time range', async () => {
    await seed(readers, new Date('2026-03-08T05:00:00Z'));
    await seed(readers, new Date('2026-03-09T03:59:59Z'));
    await seed(readers, new Date('2026-03-09T04:00:00Z'));
    await seed([readers[0]], new Date('2026-02-28T12:00:00Z'));
    await sweepOpenReports(now, id);
    const { ranges } = await read();
    expect(ranges['7'].people).toBe(10);
    expect(ranges['7'].series?.slice(-2)).toEqual([{ date: '2026-03-08', opened: 20 }, { date: '2026-03-09', opened: 10 }]);
    for (const range of [ranges['30'], ranges.all]) {
      expect(range).toEqual({ opened: null, people: null, capped: false, series: null, sources: null });
    }
  });
});
