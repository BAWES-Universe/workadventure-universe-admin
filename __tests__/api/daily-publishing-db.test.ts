/** Run with ROLES_DB_TEST=yes against migrated, throwaway PostgreSQL. No production API writes. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { recordPublish, type PublishEvent } from '@/lib/daily-publishing/record';
import { repeatPublishing } from '@/lib/daily-publishing/progress';
import { personalView, teamView } from '@/lib/daily-publishing/read';
import { BODY_BYTES, NOTE_MAX, WHY_MAX } from '@/lib/daily-publishing/http';
import { POST as me } from '@/app/api/daily-publishing/me/route';
import { POST as note } from '@/app/api/daily-publishing/note/route';
import { POST as pin } from '@/app/api/daily-publishing/pin/route';
import { POST as profile } from '@/app/api/daily-publishing/profile/route';
import { POST as team } from '@/app/api/daily-publishing/team/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const monday = '2026-12-14';
const tuesday = '2026-12-15';

run('daily publishing, separate personal and team calendars', () => {
  const userId = randomUUID();
  const identifier = randomUUID();
  const teamId = randomUUID();
  const artifactId = randomUUID();
  const teamCopyId = randomUUID();
  const who = { person: { signedIn: true, identifier }, timeZone: 'Asia/Kuwait' };
  const event = (version: number, at: string): PublishEvent & { destination: 'link' } => ({
    userId, artifactId, version, succeededAt: new Date(at), trigger: 'person',
    requestId: randomUUID(), destination: 'link', action: 'publish', previouslyPublished: false,
  });
  const record = (input: PublishEvent) => prisma.$transaction(tx => recordPublish(tx, input));
  const request = (body: unknown, token = process.env.ADMIN_API_TOKEN) => new NextRequest('https://test.invalid/', {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer ' + token },
  });

  beforeAll(async () => {
    await prisma.user.create({ data: { id: userId, uuid: identifier, name: 'Sara' } });
    await prisma.universe.create({ data: { id: teamId, slug: teamId, name: 'Falcon Studio', ownerId: userId } });
    await prisma.artifact.create({ data: {
      id: artifactId, makerBotId: randomUUID(), ownerId: userId, makerName: 'Brick', title: 'Quiz',
      kind: 'app', latestVersion: 2, openScope: 'link', publishedVersion: 2, publishedTitle: 'Improved quiz',
      versions: { create: [1, 2].map(number => ({ number, title: 'Quiz', fileKey: randomUUID(), sizeBytes: 1 })) },
    } });
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: teamId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('Sara’s week, including a racing request, midnight retry, delayed listing and a failed transaction', async () => {
    const totals = await repeatPublishing(prisma);
    expect((await me(request(who, 'wrong'))).status).toBe(401);
    expect((await me(request({ ...who, timeZone: 'invalid' }))).status).toBe(400);
    expect((await me(request({ ...who, person: { signedIn: false } }))).status).toBe(404);
    expect((await me(request(who))).status).toBe(200);
    const quiz = event(1, monday + 'T20:59:59Z');
    const [first, other] = await Promise.all([record(quiz), record(quiz)]);
    expect(other).toEqual(first);
    expect(first).toMatchObject({ personal: true, team: false, localDate: monday, dayEarned: true });
    const afterMidnight = new Date(monday + 'T21:00:01Z');
    expect(await record({ ...quiz, succeededAt: afterMidnight })).toEqual(first);
    expect(await prisma.dailyPublication.count({ where: { userId } })).toBe(1);
    await expect(record({ ...quiz, version: 2 })).rejects.toThrow('already used');
    const library = { ...quiz, teamId, teamCopyId, teamCopyVersion: 1, destination: 'library' as const, requestId: randomUUID(),
      previouslyPublished: true, succeededAt: afterMidnight };
    expect(await record(library)).toMatchObject({
      localDate: tuesday, team: true, teamDayEarned: true, personal: false, dayEarned: false,
    });
    expect(await personalView(prisma, userId, tuesday)).toMatchObject({ doneToday: false });
    // A team receipt names the exact Library revision it committed, and the same request cannot name another one
    await expect(record({ ...library, teamCopyVersion: undefined } as unknown as PublishEvent)).rejects.toThrow('Invalid daily publication');
    await expect(record({ ...library, requestId: library.requestId, teamCopyVersion: 2 })).rejects.toThrow('already used');
    expect(await prisma.dailyPublication.findUnique({ where: { userId_requestId: { userId, requestId: library.requestId } } }))
      .toMatchObject({ teamCopyVersion: 1 });
    const improved = { ...library, teamCopyVersion: 2, version: 2, previouslyPublished: false, requestId: randomUUID() };
    await expect(prisma.$transaction(async tx => {
      await recordPublish(tx, improved);
      throw new Error('Publish failed');
    })).rejects.toThrow('Publish failed');
    expect(await personalView(prisma, userId, tuesday)).toMatchObject({ doneToday: false });
    expect(await record(improved)).toMatchObject({ dayEarned: true, teamDayEarned: false, team: true });
    expect(await record({ ...event(2, tuesday + 'T19:00:00Z'), destination: 'discover' })).toMatchObject({ personal: false });
    // A failed check has no publish action. Neither that nor a later relisting takes away Tuesday or adds Wednesday.
    const wednesday = '2026-12-16';
    expect(await record({ ...event(2, wednesday), action: 'relist' })).toMatchObject({ personal: false });
    const personal = await personalView(prisma, userId, wednesday);
    expect(personal).toMatchObject({ doneToday: false, streak: 2, days: [
      { date: monday, items: [{ artifactId, version: 1 }] },
      { date: tuesday, items: [{ artifactId, version: 2 }] },
    ] });
    expect(await repeatPublishing(prisma)).toEqual({
      firstPublishers: totals.firstPublishers + 1, returningPublishers: totals.returningPublishers + 1,
    });
    const board = await teamView(prisma, userId, teamId, tuesday);
    expect(board.members[0].days.map(day => day.date)).toEqual([tuesday]);
    expect(board.members[0].streak).toBe(1);
    expect(JSON.stringify(board)).not.toContain(artifactId);
    expect((await team(request({ ...who, teamId: randomUUID() }))).status).toBe(404);

    // Learning notes are private and pins are resolved against current access.
    const secret = 'I learned about clocks';
    expect((await note(request({ ...who, date: tuesday, note: secret }))).status).toBe(200);
    expect((await note(request({ ...who, date: '2026-12-16', note: secret }))).status).toBe(404);
    expect(await (await me(request(who))).text()).toContain(secret);
    expect(await (await team(request({ ...who, teamId }))).text()).not.toContain(secret);
    const target = { ...who, artifactId, version: 2, why: 'Why I added a timer' };
    expect((await pin(request({ ...target, version: 1 }))).status).toBe(404);
    expect((await pin(request(target))).status).toBe(200);
    const response = await profile(request({ userId }));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ pins: [expect.objectContaining({ why: target.why, artifactId, version: 2 })] });
    await prisma.artifact.update({ where: { id: artifactId }, data: { openScope: 'me' } });
    expect(await (await profile(request({ userId }))).json()).toEqual({ pins: [] });
    expect((await pin(request({ ...target, why: null }))).status).toBe(200);
    await prisma.artifact.delete({ where: { id: artifactId } });
    expect(await personalView(prisma, userId, tuesday)).toMatchObject({ doneToday: true, streak: 2,
      days: [{ date: monday, items: [] }, { date: tuesday, items: [], note: secret }] });
  });

  it('remembers a direct publish zone and ignores late retries from the previous zone', async () => {
    const old = { ...event(12, '2026-12-21T21:30:00Z'), timeZone: 'UTC' };
    const next = { ...event(13, '2026-12-22T21:30:00Z'), timeZone: 'Asia/Kuwait' };
    const original = await record(old);
    expect((await record(next)).localDate).toBe('2026-12-23');
    expect(await record(old)).toEqual(original);
    expect((await record(event(14, '2026-12-23T21:30:00Z'))).localDate).toBe('2026-12-24');
  });

  it('serializes distinct simultaneous versions, protects old publications and rejects scheduled actions', async () => {
    for (const action of ['restore', 'share', 'relist', 'unpublish'] as const) {
      expect(await record({ ...event(4, '2026-12-17'), action })).toMatchObject({ personal: false, team: false });
    }
    expect(await record({ ...event(4, '2026-12-17'), previouslyPublished: true })).toMatchObject({ personal: false });
    const race = event(8, '2026-12-19');
    const twins = await Promise.all([record(race), record({ ...race, requestId: randomUUID() })]);
    expect(twins.filter(r => r.personal)).toHaveLength(1);
    expect(twins.filter(r => r.dayEarned)).toHaveLength(1);
    const results = await Promise.all([5, 6].map(n => record(event(n, '2026-12-17'))));
    expect(results.every(r => r.personal)).toBe(true);
    expect(results.filter(r => r.dayEarned)).toHaveLength(1);
    await expect(record({ ...event(7, '2026-12-18'), trigger: 'scheduled' } as unknown as PublishEvent)).rejects.toThrow();
  });
  it('keeps text short and clean, refuses a huge body and writes nothing on a plain read', async () => {
    const xmin = async () => (await prisma.$queryRaw<{ x: string }[]>`SELECT xmin::text AS x FROM daily_publishers WHERE user_id = ${userId}`)[0].x;
    expect((await me(request(who))).status).toBe(200);
    const before = await xmin();
    expect((await me(request(who))).status).toBe(200);
    expect((await team(request({ ...who, teamId }))).status).toBe(200);
    expect(await xmin()).toBe(before);
    expect((await me(request({ ...who, timeZone: 'UTC' }))).status).toBe(200);
    expect(await xmin()).not.toBe(before);
    expect((await me(request(who))).status).toBe(200);

    // Over the size is refused and nothing is stored
    const stored = async () => (await prisma.dailyLearningNote.findUnique({ where: { userId_localDate: { userId, localDate: tuesday } } }))?.note;
    expect((await note(request({ ...who, date: tuesday, note: 'x'.repeat(NOTE_MAX + 1) }))).status).toBe(400);
    expect(await stored()).toBe('I learned about clocks');
    expect((await note(request({ ...who, date: tuesday, note: 'x'.repeat(NOTE_MAX) }))).status).toBe(200);
    expect((await note(request({ ...who, date: tuesday, note: 'a'.repeat(BODY_BYTES) }))).status).toBe(413);
    expect(await stored()).toBe('x'.repeat(NOTE_MAX));
    // Control characters and direction marks go; a line break stays in a note
    const saved = await note(request({ ...who, date: tuesday, note: ' a\u0000b\u202Ec\r\nd\u0007 ' }));
    expect(await saved.json()).toEqual({ date: tuesday, note: 'abc\nd' });
    expect(await stored()).toBe('abc\nd');

    const second = randomUUID();
    await prisma.artifact.create({ data: {
      id: second, makerBotId: randomUUID(), ownerId: userId, makerName: 'Brick', title: 'Guide', kind: 'app',
      latestVersion: 1, openScope: 'public', publishedVersion: 1, publishedTitle: 'Guide',
      versions: { create: [{ number: 1, title: 'Guide', fileKey: randomUUID(), sizeBytes: 1 }] },
    } });
    try {
      const target = { ...who, artifactId: second, version: 1 };
      expect((await pin(request({ ...target, why: 'y'.repeat(WHY_MAX + 1) }))).status).toBe(400);
      expect(await prisma.dailyProfilePin.count({ where: { userId, artifactId: second } })).toBe(0);
      const one = await pin(request({ ...target, why: ' two\nlines\u202E here\u0000 ' }));
      expect(one.status).toBe(200);
      expect((await prisma.dailyProfilePin.findUnique({ where: { userId_artifactId: { userId, artifactId: second } } }))?.why).toBe('two lines here');
      expect((await pin(request({ ...target, why: 'y'.repeat(WHY_MAX) }))).status).toBe(200);
      expect((await pin(request({ ...target, why: null }))).status).toBe(200);
    } finally {
      await prisma.artifact.delete({ where: { id: second } });
    }
  });
  it('makes a pin wait for a publication being recorded for the same person, then checks what it left', async () => {
    const third = randomUUID();
    await prisma.artifact.create({ data: {
      id: third, makerBotId: randomUUID(), ownerId: userId, makerName: 'Brick', title: 'Map', kind: 'app',
      latestVersion: 1, openScope: 'public', publishedVersion: 1, publishedTitle: 'Map',
      versions: { create: [{ number: 1, title: 'Map', fileKey: randomUUID(), sizeBytes: 1 }] },
    } });
    try {
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const ready = new Promise<void>(resolve => { locked = resolve; });
      // What recordPublish does for an unpublish: it holds the person's row and then withdraws the page
      const unpublish = prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT 1 FROM daily_publishers WHERE user_id = ${userId} FOR UPDATE`;
        await tx.artifact.update({ where: { id: third }, data: { openScope: 'me' } });
        locked();
        await hold;
      });
      await ready;
      let answered = false;
      const racing = pin(request({ ...who, artifactId: third, version: 1, why: 'A map' })).then(r => { answered = true; return r; });
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(answered).toBe(false);
      release();
      await unpublish;
      expect((await racing).status).toBe(404);
      expect(await prisma.dailyProfilePin.count({ where: { userId, artifactId: third } })).toBe(0);
    } finally {
      await prisma.artifact.delete({ where: { id: third } });
    }
  });
  it('a pin made for one publication does not come back when the same version is published again', async () => {
    const page = randomUUID();
    const firstPublished = new Date('2026-12-14T08:00:00Z');
    await prisma.artifact.create({ data: {
      id: page, makerBotId: randomUUID(), ownerId: userId, makerName: 'Brick', title: 'Poster', kind: 'app',
      latestVersion: 1, openScope: 'link', publishedVersion: 1, publishedTitle: 'Poster', publishedAt: firstPublished,
      versions: { create: [{ number: 1, title: 'Poster', fileKey: randomUUID(), sizeBytes: 1 }] },
    } });
    try {
      const target = { ...who, artifactId: page, version: 1, why: 'Bolder colours' };
      expect((await pin(request(target))).status).toBe(200);
      expect(await (await profile(request({ userId }))).json()).toEqual({ pins: [expect.objectContaining({ artifactId: page })] });
      // What Unpublish and Publish do to the page, with no daily publishing call in between
      await prisma.artifact.update({ where: { id: page }, data: { publishedVersion: null, publishedAt: null } });
      expect(await (await profile(request({ userId }))).json()).toEqual({ pins: [] });
      await prisma.artifact.update({ where: { id: page }, data: { publishedVersion: 1, publishedAt: new Date('2026-12-15T09:00:00Z') } });
      expect(await (await profile(request({ userId }))).json()).toEqual({ pins: [] });
      expect(JSON.stringify(await (await me(request(who))).json())).not.toContain(page + '","version":1,"title":"Poster","kind":"app","makerName":"Brick"}],"teams"');
      // Choosing it again for the new publication shows it, and the answer carries no internal timestamp
      const again = await pin(request(target));
      expect(await again.text()).not.toContain('publishedAt');
      expect(await (await profile(request({ userId }))).json()).toEqual({ pins: [expect.objectContaining({ artifactId: page })] });
    } finally {
      await prisma.artifact.delete({ where: { id: page } });
    }
  });
});
