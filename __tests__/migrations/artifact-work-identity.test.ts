/** Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database. Its rows are deleted afterwards. */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { publishArtifact } from '@/lib/artifact-service';
import type { ArtifactFiles } from '@/lib/artifact-storage';
import { reconcileWork } from '@/lib/daily-publishing/reconcile';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

interface Made { summary?: string; content?: string; media?: { name: string; contentType: string; sizeBytes: number }[] }

run('the work identity of versions made before it was kept', () => {
  const users: string[] = [];
  const universes: string[] = [];
  const stored = new Map<string, string>();
  const files = { get: jest.fn(async (key: string) => stored.get(key)!) };
  // Each version is made after the one before, as in life
  let made = 0;

  const person = async () => {
    const id = (await prisma.user.create({ data: { uuid: randomUUID(), name: 'Maker' } })).id;
    users.push(id);
    return id;
  };
  const page = async (ownerId: string, copiedFromId: string | null, versions: Made[]) => {
    const id = randomUUID();
    await prisma.artifact.create({ data: { id, ownerId, makerBotId: 'bot', makerName: 'Scout', title: 'Page', kind: 'page', latestVersion: versions.length, copiedFromId } });
    const rows: string[] = [];
    for (const [index, { summary, content = `<p>${index}</p>`, media = [] }] of versions.entries()) {
      const fileKey = `t/${id}/${index}`;
      stored.set(fileKey, content);
      rows.push((await prisma.artifactVersion.create({ data: {
        artifactId: id, number: index + 1, summary, fileKey, sizeBytes: content.length, media,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, made++)),
      } })).id);
    }
    return { id, rows };
  };
  const read = async (ids: string[]) => {
    const rows = await prisma.artifactVersion.findMany({ where: { id: { in: ids } }, select: { id: true, workId: true, shownBefore: true } });
    return ids.map((id) => rows.find((row) => row.id === id)!);
  };
  const works = async (ids: string[]) => (await read(ids)).map((row) => row.workId);
  const shown = async (ids: string[]) => (await read(ids)).map((row) => row.shownBefore);

  afterEach(async () => {
    await prisma.universe.deleteMany({ where: { id: { in: universes.splice(0) } } });
    await prisma.user.deleteMany({ where: { id: { in: users.splice(0) } } });
    stored.clear();
    files.get.mockClear();
  });
  afterAll(() => prisma.$disconnect());

  it('follows restores and copies of one’s own page only where the file is the same', async () => {
    const owner = await person();
    const original = await page(owner, null, [
      { content: 'first' },
      { content: 'second' },
      { summary: 'Restored version 1', content: 'first' },
      { summary: 'Restored version 3', content: 'first' },
      // Somebody's own words: the file is another one, of the same size
      { summary: 'Restored version 1', content: 'other' },
      { summary: 'Restored version 9', content: 'first' },
      // The same page with another picture is other work
      { summary: 'Restored version 1', content: 'first', media: [{ name: 'a.png', contentType: 'image/png', sizeBytes: 3 }] },
    ]);
    const copy = await page(owner, original.id, [{ summary: 'Copy of version 4', content: 'first' }, { content: 'mine' }, { summary: 'Restored version 1', content: 'first' }]);
    const other = await person();
    const theirs = await page(other, original.id, [{ summary: 'Copy of version 1', content: 'first' }]);

    await reconcileWork(owner, files);

    const first = original.rows[0];
    expect(await works(original.rows)).toEqual([null, null, first, first, original.rows[4], null, original.rows[6]]);
    expect(await works(copy.rows)).toEqual([first, null, first]);
    expect(await works(theirs.rows)).toEqual([null]);
    expect(await shown([...original.rows, ...copy.rows])).toEqual(Array(10).fill(false));
    // Settled once: nothing is read again
    files.get.mockClear();
    await reconcileWork(owner, files);
    expect(files.get).not.toHaveBeenCalled();
  });

  it('gives a team Library revision the same identity, and marks what people could already see', async () => {
    const owner = await person();
    const original = await page(owner, null, [{ content: 'first' }, { content: 'second' }, { summary: 'Restored version 1', content: 'first' }]);
    const universe = await prisma.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
    universes.push(universe.id);
    const item = await prisma.libraryItem.create({ data: { universeId: universe.id, title: 'Page', kind: 'page', makerBotId: 'bot', makerName: 'Scout', addedById: owner, addedByName: 'Maker', sourceArtifactId: original.id } });
    const revision = await prisma.libraryItemVersion.create({ data: { itemId: item.id, number: 1, title: 'Page', sourceVersion: 3, addedById: owner, addedByName: 'Maker', fileKey: `l/${item.id}`, sizeBytes: 5 } });
    const live = await page(owner, null, [{ content: 'a' }, { content: 'b' }]);
    await prisma.artifact.update({ where: { id: live.id }, data: { openScope: 'link', followsLatest: true } });
    const ofLive = await page(owner, live.id, [{ summary: 'Copy of version 2', content: 'b' }]);

    await reconcileWork(owner, files);

    expect((await prisma.libraryItemVersion.findUniqueOrThrow({ where: { id: revision.id } })).workId).toBe(original.rows[0]);
    expect(await shown(original.rows)).toEqual([true, false, true]);
    expect(await shown([...live.rows, ...ofLive.rows])).toEqual([true, true, true]);
  });

  it('counts a restore made before the upgrade as the work it restored, at the first publish after it', async () => {
    const owner = await person();
    const identifier = (await prisma.user.findUniqueOrThrow({ where: { id: owner } })).uuid;
    const original = await page(owner, null, [{ content: 'first' }, { content: 'second' }, { summary: 'Restored version 1', content: 'first' }]);
    // Version 1 was published before anything was recorded
    await prisma.artifactVersion.update({ where: { id: original.rows[0] }, data: { publishedAt: new Date(Date.UTC(2026, 0, 2)) } });
    await prisma.artifact.update({ where: { id: original.id }, data: { openScope: 'link', publishedVersion: 1, publishedTitle: 'Page' } });
    const viewer = { person: { signedIn: true, identifier }, inChat: false };

    await publishArtifact(original.id, viewer, { version: 3 }, { files: files as unknown as ArtifactFiles, now: new Date() });

    expect(await prisma.dailyPublication.findFirstOrThrow({ where: { userId: owner } }))
      .toMatchObject({ workId: original.rows[0], personal: false, dayEarned: false });
  });

  it('keeps the mark on a copy after the older link it came from is unpublished and then deleted', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { content: 'second' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 2', content: 'second' }]);
    // Unpublishing, before anything has looked at this person, marks only the page itself
    await prisma.artifactVersion.updateMany({ where: { artifactId: source.id }, data: { shownBefore: true } });

    await reconcileWork(owner, files, source.id);
    await prisma.artifact.delete({ where: { id: source.id } });

    expect(await shown(copy.rows)).toEqual([true]);
  });

  it('keeps one unreadable file from holding up the rest, and settles a chain once it can be read', async () => {
    const owner = await person();
    const broken = await page(owner, null, [{ content: 'gone' }, { summary: 'Restored version 1', content: 'gone' }, { summary: 'Restored version 2', content: 'gone' }]);
    const live = await page(owner, null, [{ content: 'a' }]);
    await prisma.artifact.update({ where: { id: live.id }, data: { openScope: 'link', followsLatest: true } });
    const ofLive = await page(owner, live.id, [{ summary: 'Copy of version 1', content: 'a' }]);
    const said = jest.spyOn(console, 'error').mockImplementation(() => {});
    // Only the file of version 2 of the broken page cannot be read, once
    const lost = `t/${broken.id}/1`;
    let failures = 1;
    const flaky = { get: async (key: string) => { if (key === lost && failures-- > 0) throw new Error('bucket down'); return stored.get(key)!; } };

    await reconcileWork(owner, flaky);

    expect(await works(broken.rows)).toEqual([null, null, null]);
    expect(await works(ofLive.rows)).toEqual([live.rows[0]]);
    expect(await shown(ofLive.rows)).toEqual([true]);

    await reconcileWork(owner, flaky);
    expect(await works(broken.rows)).toEqual([null, broken.rows[0], broken.rows[0]]);
    said.mockRestore();
  });

  it('moves what was made from a version while it could not be read onto the earlier work once it can', async () => {
    const owner = await person();
    const identifier = (await prisma.user.findUniqueOrThrow({ where: { id: owner } })).uuid;
    const original = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    // What a restore of version 2, its team copy and its record would have stored while version 2 was still blank
    const held = original.rows[1];
    stored.set(`t/${original.id}/2`, 'first');
    const later = (await prisma.artifactVersion.create({ data: { artifactId: original.id, number: 3, summary: 'Restored version 2', workId: held, fileKey: `t/${original.id}/2`, sizeBytes: 5 } })).id;
    await prisma.dailyPublisher.create({ data: { userId: owner, timeZone: 'UTC' } });
    await prisma.dailyPublication.create({ data: {
      userId: owner, requestId: identifier, artifactId: original.id, version: 2, workId: held, trigger: 'person', action: 'publish', destination: 'link',
      succeededAt: new Date(), timeZone: 'UTC', localDate: '2026-12-24', personal: true, team: false, dayEarned: true, teamDayEarned: false,
    } });

    await reconcileWork(owner, files);

    const first = original.rows[0];
    expect(await works([held, later])).toEqual([first, first]);
    expect(await prisma.dailyPublication.findFirstOrThrow({ where: { userId: owner } })).toMatchObject({ workId: first });
  });

  it('moves a row stranded on a version another request had just settled, with nothing left to compare', async () => {
    const owner = await person();
    const original = await page(owner, null, [{ content: 'first' }, { content: 'first' }]);
    const [first, second] = original.rows;
    await prisma.artifactVersion.update({ where: { id: first }, data: { workId: first } });
    await prisma.artifactVersion.update({ where: { id: second }, data: { workId: first } });
    stored.set(`t/${original.id}/2`, 'first');
    const late = (await prisma.artifactVersion.create({ data: { artifactId: original.id, number: 3, workId: second, fileKey: `t/${original.id}/2`, sizeBytes: 5 } })).id;

    await reconcileWork(owner, files);

    expect(await works([late])).toEqual([first]);
  });

  it('keeps what was seen on both sides of a page deleted while a file cannot be read', async () => {
    const owner = await person();
    const unreadable = { get: async () => { throw new Error('bucket down'); } };
    // A public page, a copy of it, and a copy of that copy made by this release while the middle one was still blank
    const a = await page(owner, null, [{ content: 'first' }]);
    const b = await page(owner, a.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    stored.set(`t/${b.id}/1`, 'first');
    const c = await page(owner, b.id, [{ content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: c.rows[0] }, data: { workId: b.rows[0] } });
    await prisma.artifactVersion.update({ where: { id: a.rows[0] }, data: { publishedAt: new Date() } });

    await reconcileWork(owner, unreadable, b.id);

    expect(await shown(c.rows)).toEqual([true]);

    // And the other way round: the copy that goes was the public one
    const source = await page(owner, null, [{ content: 'second' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'second' }]);
    await prisma.artifactVersion.update({ where: { id: copy.rows[0] }, data: { publishedAt: new Date() } });

    await reconcileWork(owner, unreadable, copy.id);

    expect(await shown(source.rows)).toEqual([true]);
  });

  it('carries a mark found at the last look to another copy of the same work', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const other = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[1] }, data: { publishedAt: new Date() } });
    // Only the restored version's own file fails: the other copy is compared as usual
    const failing = { get: async (key: string) => (key === `t/${source.id}/2` ? Promise.reject(new Error('gone')) : files.get(key)) };

    await reconcileWork(owner, failing, source.id);

    expect(await works(other.rows)).toEqual([source.rows[0]]);
    expect(await shown(other.rows)).toEqual([true]);
  });

  it('gives a version that is plainly different its own identity even while its source cannot be read', async () => {
    const owner = await person();
    const source = await page(owner, null, [
      { content: 'first' },
      { summary: 'Restored version 1', content: 'first' },
      { summary: 'Restored version 2', content: 'something quite different' },
    ]);
    const unreadable = { get: async () => { throw new Error('bucket down'); } };

    await reconcileWork(owner, unreadable);

    expect(await works(source.rows.slice(1))).toEqual([null, source.rows[2]]);
  });

  it('marks a copy at the end of an unreadable chain when the page it started on is deleted', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 2', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date() } });
    const unreadable = { get: async () => { throw new Error('bucket down'); } };

    await reconcileWork(owner, unreadable, source.id);

    expect(await shown(copy.rows)).toEqual([true]);
  });

  it('counts an unreadable copy of a public page as seen when that page is deleted', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date() } });
    const unreadable = { get: async () => { throw new Error('bucket down'); } };

    await reconcileWork(owner, unreadable);
    expect(await shown(copy.rows)).toEqual([false]);
    await reconcileWork(owner, unreadable, source.id);
    expect(await shown(copy.rows)).toEqual([true]);
  });

  it('leaves what it cannot read for later, and refuses nothing', async () => {
    const owner = await person();
    const original = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const said = jest.spyOn(console, 'error').mockImplementation(() => {});
    files.get.mockRejectedValueOnce(new Error('bucket down'));

    await expect(reconcileWork(owner, files)).resolves.toBeUndefined();
    expect(await works(original.rows)).toEqual([null, null]);

    await reconcileWork(owner, files);
    expect(await works(original.rows)).toEqual([null, original.rows[0]]);
    said.mockRestore();
  });
});
