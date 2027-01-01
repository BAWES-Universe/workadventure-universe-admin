/** Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database. Its rows are deleted afterwards. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { me } from '@/lib/daily-publishing/http';
import { prisma } from '@/lib/db';
import { deleteArtifact, publishArtifact, setSharing } from '@/lib/artifact-service';
import { artifactFiles, type ArtifactFiles } from '@/lib/artifact-storage';
import { readLimits, reconcileWork } from '@/lib/daily-publishing/reconcile';
import { recordPublish, wasShown } from '@/lib/daily-publishing/record';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

interface Made { summary?: string; content?: string; media?: { name: string; contentType: string; sizeBytes: number }[] }

run('the work identity of versions made before it was kept', () => {
  const users: string[] = [];
  const universes: string[] = [];
  const stored = new Map<string, string>();
  const files = {
    get: jest.fn(async (key: string) => stored.get(key)!),
    etag: jest.fn(async (key: string) => {
      const bytes = stored.get(key);
      if (bytes === undefined) throw new Error('no such file');
      return bytes;
    }),
  };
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
  // What a delete does first: it looks, and closes what cannot be compared once the page is gone
  const lost = () => Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
  const lastLook = (userId: string, with_: unknown, leaving: string) => reconcileWork(userId, with_ as ArtifactFiles, leaving, true);
  const remove = async (userId: string, artifactId: string, with_: unknown = files) => {
    const identifier = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).uuid;
    await deleteArtifact(artifactId, { person: { identifier, signedIn: true }, inChat: false }, { files: { ...(with_ as typeof files), remove: async () => {} } as unknown as ArtifactFiles, now: new Date() });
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
    files.etag.mockClear();
  });
  afterAll(() => prisma.$disconnect());

  it('the release check counts the work identity indexes in all three migrations', async () => {
    const doc = readFileSync(join(__dirname, '../../docs/RELEASE-0.5.0-MIGRATIONS.md'), 'utf8');
    const rows = await prisma.$queryRaw<{ name: string; indisvalid: boolean }[]>`
      SELECT indexrelid::regclass::text AS name, indisvalid FROM pg_index WHERE indexrelid::regclass::text LIKE '%work_id_idx'`;
    expect(rows.map((row) => row.name).sort()).toEqual(['artifact_versions_work_id_idx', 'daily_publications_user_id_work_id_idx', 'daily_work_ties_user_id_work_id_idx']);
    expect(rows.every((row) => row.indisvalid)).toBe(true);
    expect(doc.match(/LIKE '%work_id_idx';` answers true [^.]+/)?.[0]).toContain('three times');
  });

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
    files.etag.mockClear();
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

    await lastLook(owner, files, source.id);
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
    const flaky = { ...files, get: async (key: string) => { if (key === lost && failures-- > 0) throw new Error('bucket down'); return stored.get(key)!; } };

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
    const unreadable = { ...files, get: async () => { throw lost(); } };
    // A public page, a copy of it, and a copy of that copy made by this release while the middle one was still blank
    const a = await page(owner, null, [{ content: 'first' }]);
    const b = await page(owner, a.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    stored.set(`t/${b.id}/1`, 'first');
    const c = await page(owner, b.id, [{ content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: c.rows[0] }, data: { workId: b.rows[0] } });
    await prisma.artifactVersion.update({ where: { id: a.rows[0] }, data: { publishedAt: new Date() } });

    await lastLook(owner, unreadable, b.id);

    expect(await shown(c.rows)).toEqual([true]);

    // And the other way round: the copy that goes was the public one
    const source = await page(owner, null, [{ content: 'second' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'second' }]);
    await prisma.artifactVersion.update({ where: { id: copy.rows[0] }, data: { publishedAt: new Date() } });

    await lastLook(owner, unreadable, copy.id);

    expect(await shown(source.rows)).toEqual([true]);
  });

  it('carries a mark found at the last look to another copy of the same work', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const other = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[1] }, data: { publishedAt: new Date() } });
    // Only the restored version's own file fails: the other copy is compared as usual
    const get = jest.fn(async (key: string) => (key === `t/${source.id}/1` ? Promise.reject(lost()) : files.get(key)));
    const failing = { ...files, get };

    await lastLook(owner, failing, source.id);

    expect(get).toHaveBeenCalledWith(`t/${source.id}/1`, expect.anything());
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
    const unreadable = { ...files, get: async () => { throw lost(); } };

    await reconcileWork(owner, unreadable);

    expect(await works(source.rows.slice(1))).toEqual([null, source.rows[2]]);
  });

  it('counts carried files as the same only when their bytes are', async () => {
    const owner = await person();
    const picture = (key: string) => [{ name: 'a.png', contentType: 'image/png', sizeBytes: 3, key }];
    const original = await page(owner, null, [
      { content: 'first', media: picture('m/one') },
      { summary: 'Restored version 1', content: 'first', media: picture('m/copied') },
      // Same name, type and size, another picture
      { summary: 'Restored version 1', content: 'first', media: picture('m/changed') },
      // Cannot be looked at now
      { summary: 'Restored version 1', content: 'first', media: picture('m/missing') },
    ]);
    stored.set('m/one', 'red').set('m/copied', 'red').set('m/changed', 'tan');

    await reconcileWork(owner, files);

    expect(await works(original.rows.slice(1))).toEqual([original.rows[0], original.rows[2], null]);
  });

  it('finds a difference in a later batch although an earlier file cannot be looked at', async () => {
    const owner = await person();
    const nine = (kept: string) => Array.from({ length: 9 }, (_, index) => ({ name: `${index}.png`, contentType: 'image/png', sizeBytes: 3, key: `${kept}/${index}` }));
    const original = await page(owner, null, [{ content: 'first', media: nine('n/one') }, { summary: 'Restored version 1', content: 'first', media: nine('n/two') }]);
    for (let index = 0; index < 9; index += 1) stored.set(`n/one/${index}`, 'red').set(`n/two/${index}`, index === 8 ? 'tan' : 'red');
    stored.delete('n/two/0');

    await reconcileWork(owner, files);

    expect(await works(original.rows.slice(1))).toEqual([original.rows[1]]);
  });

  // A public page published long ago, and a restore of it that reads as the same: what the restore is, the files say
  const restoreOfPublished = async (restored = 'first') => {
    const owner = await person();
    const identifier = (await prisma.user.findUniqueOrThrow({ where: { id: owner } })).uuid;
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: restored }]);
    await prisma.artifact.update({ where: { id: source.id }, data: { openScope: 'link' } });
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date(Date.UTC(2026, 0, 1)) } });
    const who = { person: { identifier, signedIn: true }, inChat: false };
    const publish = (with_: unknown = files) => publishArtifact(source.id, who, { version: 2 }, { files: with_ as ArtifactFiles, now: new Date() });
    return { owner, identifier, source, publish };
  };
  const down = () => ({ ...files, get: async () => { throw lost(); } });
  // Storage that is not answering, against a file that is gone (`down`): only the second can never be read
  const silent = () => ({ ...files, get: async () => { throw new Error('bucket down'); } });
  const credit = async (userId: string) => (await prisma.dailyPublication.findMany({ where: { userId }, orderBy: { succeededAt: 'asc' } }))
    .map((row) => ({ personal: row.personal, dayEarned: row.dayEarned, team: row.team, teamDayEarned: row.teamDayEarned, waits: [...row.personalWaits, ...row.teamWaits] }));
  const none = { personal: false, dayEarned: false, team: false, teamDayEarned: false };

  it('gives no second day for a restore that cannot be compared with what was already published', async () => {
    const { owner, source, publish } = await restoreOfPublished();

    await publish(down());

    expect(await works([source.rows[1]])).toEqual([null]);
    expect(await credit(owner)).toEqual([{ ...none, waits: [source.rows[0]] }]);

    // Read again: it is the published work, so it never earns, however often it is looked at
    await reconcileWork(owner, files);
    await reconcileWork(owner, files);

    expect(await works([source.rows[1]])).toEqual([source.rows[0]]);
    expect(await credit(owner)).toEqual([{ ...none, waits: [] }]);
  });

  it('gives the waiting credit, once, when the restore turns out to be other work', async () => {
    // The same length, so only the bytes tell them apart
    const { owner, publish } = await restoreOfPublished('other');

    await publish(down());
    expect(await credit(owner)).toEqual([{ ...none, waits: [expect.any(String)] }]);

    // Still unreadable: nothing is decided
    await reconcileWork(owner, down());
    expect(await credit(owner)).toEqual([{ ...none, waits: [expect.any(String)] }]);

    await reconcileWork(owner, files);
    await reconcileWork(owner, files);

    expect(await credit(owner)).toEqual([{ ...none, personal: true, dayEarned: true, waits: [] }]);
  });

  it('gives a late personal credit no second day on a date already earned', async () => {
    const { owner, publish } = await restoreOfPublished('other');
    const another = await page(owner, null, [{ content: 'new today' }]);
    await prisma.artifact.update({ where: { id: another.id }, data: { openScope: 'link' } });
    const identifier = (await prisma.user.findUniqueOrThrow({ where: { id: owner } })).uuid;

    await publish(down());
    await publishArtifact(another.id, { person: { identifier, signedIn: true }, inChat: false }, { version: 1 }, { files: down() as unknown as ArtifactFiles, now: new Date() });
    await reconcileWork(owner, files);

    expect(await credit(owner)).toEqual([
      { ...none, personal: true, dayEarned: false, waits: [] },
      { ...none, personal: true, dayEarned: true, waits: [] },
    ]);
  });

  it.each([['first', false], ['other', true]])('holds a team’s credit the same way, for a restore reading “%s”', async (restored, fresh) => {
    const { owner, source } = await restoreOfPublished(restored);
    const universe = await prisma.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
    universes.push(universe.id);
    const give = (requestId: string, version: number, teamCopyVersion: number, previouslyPublished: boolean, unsureOf: string[]) => prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId, artifactId: source.id, version, trigger: 'person', action: 'publish', destination: 'library',
      teamId: universe.id, teamCopyId: 'copy', teamCopyVersion, previouslyPublished, unsureOf, succeededAt: new Date(),
    }));
    // The team already got the first version
    await give('one', 1, 1, true, []);
    // Nothing has been compared: the database gave up before it could
    const seen = await wasShown(prisma, owner, source.id, 2);
    expect(seen).toEqual({ shown: false, unsureOf: [source.rows[0]] });
    await give('two', 2, 2, seen.shown, seen.unsureOf);
    expect((await credit(owner))[1]).toEqual({ ...none, waits: [source.rows[0], source.rows[0]] });

    await reconcileWork(owner, files);

    // The team's day was already earned by the first version
    expect((await credit(owner))[1]).toEqual({ personal: fresh, dayEarned: fresh, team: fresh, teamDayEarned: false, waits: [] });
  });

  it('counts what was never compared as seen when its page is deleted', async () => {
    const { owner, source, publish } = await restoreOfPublished('other');
    await publish(down());

    await lastLook(owner, down(), source.id);
    await prisma.artifact.delete({ where: { id: source.id } });
    await reconcileWork(owner, files);

    expect(await credit(owner)).toEqual([{ ...none, waits: [] }]);
  });

  it('keeps a page while storage does not answer for a file it must be compared by, and calls nothing the same work unread', async () => {
    const { owner, source, publish } = await restoreOfPublished('other');
    await publish(silent());

    await expect(remove(owner, source.id, silent())).rejects.toMatchObject({ code: 'busy', status: 503 });
    expect(await prisma.artifact.count({ where: { id: source.id } })).toBe(1);

    // Asked again once it answers: the two differ, so the work earns, and the page goes
    await remove(owner, source.id);
    await reconcileWork(owner, files);
    expect(await prisma.artifact.count({ where: { id: source.id } })).toBe(0);
    // The publish has its credit (the second row is the delete taking the page back)
    expect((await credit(owner))[0]).toMatchObject({ personal: true, waits: [] });
  });

  it('keeps waiting when the page deleted is not one the comparison needs', async () => {
    const { owner, source, publish } = await restoreOfPublished('other');
    const copy = await page(owner, source.id, [{ content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: copy.rows[0] }, data: { workId: source.rows[0] } });
    await publish(down());

    await lastLook(owner, down(), copy.id);
    await prisma.artifact.delete({ where: { id: copy.id } });
    expect(await credit(owner)).toEqual([{ ...none, waits: expect.arrayContaining([source.rows[0]]) }]);

    await reconcileWork(owner, files);
    expect(await credit(owner)).toEqual([{ ...none, personal: true, dayEarned: true, waits: [] }]);
  });

  it.each(['before', 'after'])('gives nothing for a copy whose source is deleted while it is being published (%s the delete)', async (when) => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date(Date.UTC(2026, 0, 1)) } });
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    const universe = await prisma.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
    universes.push(universe.id);
    // What it reads as a repeat of is asked before the delete; the record lands on either side of it
    const seen = await wasShown(prisma, owner, copy.id, 1);
    const record = () => prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId: 'copy', artifactId: copy.id, version: 1, workId: copy.rows[0], trigger: 'person', action: 'publish', destination: 'library',
      teamId: universe.id, teamCopyId: 'item', teamCopyVersion: 1, previouslyPublished: seen.shown, unsureOf: seen.unsureOf, succeededAt: new Date(),
    }));
    if (when === 'before') await record();

    await remove(owner, source.id, down());
    if (when === 'after') await record();
    await reconcileWork(owner, files);

    const [row] = await credit(owner);
    expect(row).toMatchObject({ personal: false, dayEarned: false, waits: [] });
    // The team was never given the source: the copy is that work, and this is the first time it gets it
    expect(row).toMatchObject({ team: true });
  });

  it.each([['its own page', false], ['the page its source was copied from', true]])('gives no personal credit to a team copy recorded after %s was deleted', async (_, copied) => {
    const owner = await person();
    const first = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: first.rows[1] }, data: { publishedAt: new Date(Date.UTC(2026, 0, 1)) } });
    const given = copied ? await page(owner, first.id, [{ summary: 'Copy of version 2', content: 'first' }]) : first;
    const number = copied ? 1 : 2;
    const id = given.rows[number - 1];
    const universe = await prisma.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
    universes.push(universe.id);
    // Read before the files are stored; the delete lands while they are
    const seen = await wasShown(prisma, owner, given.id, number);
    await remove(owner, first.id, down());
    await prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId: 'late', artifactId: given.id, version: number, workId: id, trigger: 'person', action: 'publish',
      destination: 'library', teamId: universe.id, teamCopyId: 'item', teamCopyVersion: 1, previouslyPublished: seen.shown, unsureOf: seen.unsureOf, succeededAt: new Date(),
    }));
    await reconcileWork(owner, files);

    const [row] = await credit(owner);
    // The team never had it
    expect(row).toMatchObject({ personal: false, dayEarned: false, team: true, waits: [] });
  });

  // Publishing takes the version's row and then the publisher's lock; unpublishing takes them the other way round
  it.each(['row first', 'lock first'])('does not deadlock the last look with a publication of a copy (%s)', async (order) => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await prisma.dailyPublisher.create({ data: { userId: owner, timeZone: 'UTC' } });
    let held = () => {};
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const other = prisma.$transaction(async (tx) => {
      const row = () => tx.artifactVersion.update({ where: { id: copy.rows[0] }, data: { publishedAt: new Date() } });
      const lock = () => tx.$queryRaw`SELECT 1 FROM daily_publishers WHERE user_id = ${owner} FOR UPDATE`;
      await (order === 'row first' ? row() : lock());
      held();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await (order === 'row first' ? lock() : row());
    });
    await holding;

    await expect(Promise.all([other, lastLook(owner, down(), source.id)])).resolves.toBeDefined();
    expect(await works(copy.rows)).toEqual([source.rows[0]]);
  }, 20000);

  it('still finds the work of a record written under a deleted page’s own version', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await lastLook(owner, down(), copy.id);
    // Read before the look closed the pair, written after it: it still names the copy's own row
    await prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId: 'copy', artifactId: copy.id, version: 1, workId: copy.rows[0], trigger: 'person', action: 'publish', destination: 'link', previouslyPublished: false, succeededAt: new Date(),
    }));

    await remove(owner, copy.id, down());

    expect((await wasShown(prisma, owner, source.id, 1)).shown).toBe(true);
  });

  it('leaves a file that never answers for later, and holds nothing up', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const before = { ...readLimits };
    Object.assign(readLimits, { oneMs: 50, allMs: 80 });
    let stopped = 0;
    const silent = { ...files, get: (_: string, signal?: AbortSignal) => new Promise<string>(() => { signal?.addEventListener('abort', () => { stopped += 1; }); }) };
    try {
      await reconcileWork(owner, silent);
    } finally {
      Object.assign(readLimits, before);
    }

    expect(await works([source.rows[1]])).toEqual([null]);
    expect(stopped).toBeGreaterThan(0);
  });

  it('reads the page being acted on first, so silent files elsewhere do not use up its time', async () => {
    const owner = await person();
    const old = await page(owner, null, [{ content: 'first' }, ...Array.from({ length: 16 }, () => ({ summary: 'Restored version 1', content: 'first' }))]);
    const acted = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'other' }]);
    const before = { ...readLimits };
    Object.assign(readLimits, { oneMs: 100, allMs: 150 });
    const silent = { ...files, get: (key: string) => (key.startsWith(`t/${old.id}/`) ? new Promise<string>(() => {}) : files.get(key)) };
    try {
      await lastLook(owner, silent, acted.id);
    } finally {
      Object.assign(readLimits, before);
    }

    expect(await works([acted.rows[1]])).toEqual([acted.rows[1]]);
    expect(await works([old.rows[1]])).toEqual([null]);
  });

  it('knows a restore of an unreadable one for other work when the two files differ', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }, { summary: 'Restored version 2', content: 'other' }]);
    const firstOnly = { ...files, get: async (key: string) => { if (key.endsWith('/0')) throw new Error('bucket down'); return files.get(key); } };

    await reconcileWork(owner, firstOnly);

    expect(await works(source.rows.slice(1))).toEqual([null, source.rows[2]]);
  });

  it('sees a link that shows every change as it is now, before its mark is written down', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    await prisma.artifact.update({ where: { id: source.id }, data: { openScope: 'link', followsLatest: true } });
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: copy.rows[0] }, data: { workId: source.rows[0] } });

    expect((await wasShown(prisma, owner, copy.id, 1)).shown).toBe(true);
  });

  it('keeps what was seen on a copy made while the page it was made from was being deleted', async () => {
    const owner = await person();
    const master = await page(owner, null, [{ content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: master.rows[0] }, data: { publishedAt: new Date() } });
    const between = await page(owner, master.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await remove(owner, between.id, down());
    // The copy of the middle one landed after the last look, naming a row that is now gone
    const late = await page(owner, null, [{ content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: late.rows[0] }, data: { workId: between.rows[0] } });

    await remove(owner, master.id);

    expect(await works(late.rows)).toEqual([master.rows[0]]);
    expect((await wasShown(prisma, owner, late.id, 1)).shown).toBe(true);
  });

  it.each(['the other page', 'the page published'])('gives the credit when what it might have repeated was found different and %s then deleted', async (gone) => {
    const owner = await person();
    const original = await page(owner, null, [{ content: 'first' }]);
    const other = await page(owner, original.id, [{ summary: 'Copy of version 1', content: 'other' }]);
    // The one that was seen, and the one that is being published
    const [seenPage, published] = gone === 'the other page' ? [other, original] : [original, other];
    await prisma.artifactVersion.update({ where: { id: seenPage.rows[0] }, data: { publishedAt: new Date() } });
    const seen = await wasShown(prisma, owner, published.id, 1);
    expect(seen.unsureOf).toEqual([seenPage.rows[0]]);
    // Read again, and different: one of the two is deleted before the record is written
    await remove(owner, gone === 'the other page' ? other.id : original.id);

    await prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId: 'late', artifactId: published.id, version: 1, workId: published.rows[0], trigger: 'person', action: 'publish', destination: 'link', previouslyPublished: seen.shown, unsureOf: seen.unsureOf, succeededAt: new Date(),
    }));
    await reconcileWork(owner, files);

    expect((await credit(owner))[0]).toMatchObject({ personal: true, dayEarned: true, waits: [] });
  });

  it('keeps waiting on work that a delete closed into a parent this version may still repeat', async () => {
    const owner = await person();
    const master = await page(owner, null, [{ content: 'first' }]);
    const older = await page(owner, master.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    const newer = await page(owner, master.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    // Seen before the record existed: no receipt, only the date on the row
    await prisma.artifactVersion.update({ where: { id: older.rows[0] }, data: { publishedAt: new Date() } });
    const seen = await wasShown(prisma, owner, newer.id, 1);
    await remove(owner, older.id, down());

    await prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId: 'newer', artifactId: newer.id, version: 1, trigger: 'person', action: 'publish', destination: 'link', previouslyPublished: seen.shown, unsureOf: seen.unsureOf, succeededAt: new Date(),
    }));
    expect(await credit(owner)).toEqual([{ ...none, waits: [older.rows[0]] }]);
    await reconcileWork(owner, files);

    expect(await credit(owner)).toEqual([{ ...none, waits: [] }]);
  });

  it('closes only the comparisons that need the page being deleted', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }, { summary: 'Restored version 1', content: 'other' }]);

    await lastLook(owner, down(), source.id);

    expect(await works(copy.rows)).toEqual([source.rows[0], null]);
  });

  it('keeps a team’s hold on work whose source page is deleted before it can be compared', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    const universe = await prisma.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
    universes.push(universe.id);
    const give = (requestId: string, artifactId: string, previouslyPublished: boolean) => prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId, artifactId, version: 1, trigger: 'person', action: 'publish', destination: 'library',
      teamId: universe.id, teamCopyId: requestId, teamCopyVersion: 1, previouslyPublished, succeededAt: new Date(),
    }));
    await give('source', source.id, false);

    await lastLook(owner, down(), source.id);
    await prisma.artifact.delete({ where: { id: source.id } });
    const seen = await wasShown(prisma, owner, copy.id, 1);
    await give('copy', copy.id, seen.shown);

    expect((await credit(owner))[1]).toEqual({ ...none, waits: [] });
  });

  it('knows a restore of a restore that was published, though the rows made meanwhile were not moved', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { content: 'first' }, { content: 'first' }]);
    // The database failed after the middle one was settled and before what named it was moved along
    await prisma.artifactVersion.update({ where: { id: source.rows[1] }, data: { workId: source.rows[0] } });
    await prisma.artifactVersion.update({ where: { id: source.rows[2] }, data: { workId: source.rows[1] } });
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date() } });

    expect((await wasShown(prisma, owner, source.id, 3)).shown).toBe(true);
  });

  it('does not keep the calendar waiting on storage that does not answer', async () => {
    const { owner, identifier, publish } = await restoreOfPublished('other');
    await publish(down());
    // Nothing answers until the calendar has; then everything does, so that the look it left running can end inside this test
    let silent = true;
    const held: (() => void)[] = [];
    const get = jest.spyOn(artifactFiles, 'get').mockImplementation(() => new Promise<string>((resolve) => { if (silent) held.push(() => resolve('x')); else resolve('x'); }));
    const before = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = 'calendar-test';
    try {
      const asked = await me(new NextRequest('http://orbit.test/api/daily-publishing/me', {
        method: 'POST', headers: { authorization: 'Bearer calendar-test', 'content-type': 'application/json' },
        body: JSON.stringify({ person: { identifier, signedIn: true }, timeZone: 'UTC' }),
      }));
      expect(asked.status).toBe(200);
      expect(await credit(owner)).toEqual([{ ...none, waits: [expect.any(String)] }]);
    } finally {
      silent = false;
      held.forEach((release) => release());
      // The waiting credit being answered is the last thing that look does
      for (let tries = 0; tries < 200 && (await credit(owner))[0].waits.length; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      get.mockRestore();
      process.env.ADMIN_API_TOKEN = before;
    }
  }, 15000);

  it('looks at waiting credit again when its owner opens their calendar', async () => {
    const { owner, identifier, publish } = await restoreOfPublished('other');
    await publish(down());
    const get = jest.spyOn(artifactFiles, 'get').mockImplementation(files.get);
    const etag = jest.spyOn(artifactFiles, 'etag').mockImplementation(files.etag);
    const before = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = 'calendar-test';
    try {
      const answer = await me(new NextRequest('http://orbit.test/api/daily-publishing/me', {
        method: 'POST', headers: { authorization: 'Bearer calendar-test', 'content-type': 'application/json' },
        body: JSON.stringify({ person: { identifier, signedIn: true }, timeZone: 'UTC' }),
      }));
      expect(await answer.json()).toMatchObject({ doneToday: true });
      expect(await credit(owner)).toEqual([{ ...none, personal: true, dayEarned: true, waits: [] }]);
    } finally {
      get.mockRestore();
      etag.mockRestore();
      process.env.ADMIN_API_TOKEN = before;
    }
  });

  it('finds what a team already holds whichever way the two versions are asked about', async () => {
    const owner = await person();
    const universe = await prisma.universe.create({ data: { slug: `work-${randomUUID().slice(0, 8)}`, name: 'Team', ownerId: owner } });
    universes.push(universe.id);
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const item = await prisma.libraryItem.create({ data: { universeId: universe.id, title: 'Page', kind: 'page', makerBotId: 'bot', makerName: 'Scout', addedById: owner, addedByName: 'Maker', sourceArtifactId: source.id } });
    // Given by the earlier Orbit during the rollout, so it names no work
    await prisma.libraryItemVersion.create({ data: { itemId: item.id, number: 1, title: 'Page', sourceVersion: 2, addedById: owner, addedByName: 'Maker', fileKey: `l/${item.id}`, sizeBytes: 5 } });

    // It reads as a repeat of what the team holds, which nothing has compared yet
    expect(await wasShown(prisma, owner, source.id, 1)).toEqual({ shown: false, unsureOf: [source.rows[1]] });

    // The restore is given its identity between a request reading it and writing its record
    await prisma.libraryItemVersion.updateMany({ where: { itemId: item.id }, data: { workId: source.rows[0] } });
    await prisma.artifactVersion.update({ where: { id: source.rows[1] }, data: { workId: source.rows[0] } });
    const record = await prisma.$transaction((tx) => recordPublish(tx, {
      userId: owner, requestId: 'late', artifactId: source.id, version: 2, workId: source.rows[1], trigger: 'person', action: 'publish',
      destination: 'library', teamId: universe.id, teamCopyId: item.id, teamCopyVersion: 2, previouslyPublished: false, succeededAt: new Date(),
    }));
    expect(record).toMatchObject({ team: false, teamDayEarned: false });
  });

  it('keeps a new receipt for a publication after a withdrawal, and one for the same publication asked twice', async () => {
    const owner = await person();
    const identifier = (await prisma.user.findUniqueOrThrow({ where: { id: owner } })).uuid;
    const source = await page(owner, null, [{ content: 'first' }]);
    await prisma.artifact.update({ where: { id: source.id }, data: { openScope: 'link' } });
    const ctx = () => ({ files: files as unknown as ArtifactFiles, now: new Date() });
    const publish = () => publishArtifact(source.id, { person: { identifier, signedIn: true }, inChat: false }, { version: 1 }, ctx());
    const receipts = async () => (await prisma.dailyPublication.findMany({ where: { userId: owner }, orderBy: { succeededAt: 'asc' } })).map((row) => [row.action, row.personal]);

    await publish();
    await publish();
    expect(await receipts()).toEqual([['publish', true]]);

    await setSharing(source.id, { person: { identifier, signedIn: true }, inChat: false }, { openScope: 'chat' }, ctx());
    await setSharing(source.id, { person: { identifier, signedIn: true }, inChat: false }, { openScope: 'link' }, ctx());
    await publish();
    await publish();
    expect(await receipts()).toEqual([['publish', true], ['share', false], ['relist', false], ['publish', false]]);
  });

  it('refuses a delete whose last look could not be done, and only then', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const said = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failing = jest.spyOn(prisma, '$executeRaw').mockRejectedValue(new Error('database gone'));
    try {
      await expect(reconcileWork(owner, files)).resolves.toBeUndefined();
      await expect(reconcileWork(owner, files, source.id, true)).rejects.toThrow('database gone');
    } finally {
      failing.mockRestore();
      said.mockRestore();
    }
  });

  it('marks a copy at the end of an unreadable chain when the page it started on is deleted', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }, { summary: 'Restored version 1', content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 2', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date() } });
    const unreadable = { ...files, get: async () => { throw lost(); } };

    await lastLook(owner, unreadable, source.id);

    expect(await shown(copy.rows)).toEqual([true]);
  });

  it('counts an unreadable copy of a public page as seen when that page is deleted', async () => {
    const owner = await person();
    const source = await page(owner, null, [{ content: 'first' }]);
    const copy = await page(owner, source.id, [{ summary: 'Copy of version 1', content: 'first' }]);
    await prisma.artifactVersion.update({ where: { id: source.rows[0] }, data: { publishedAt: new Date() } });
    const unreadable = { ...files, get: async () => { throw lost(); } };

    await reconcileWork(owner, unreadable);
    expect(await shown(copy.rows)).toEqual([false]);
    await lastLook(owner, unreadable, source.id);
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
