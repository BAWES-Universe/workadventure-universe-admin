/** ROLES_DB_TEST=yes, against a migrated throwaway PostgreSQL. No remote files or providers. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { acceptCheckResult, setOnDiscover, type ItemRef } from '@/lib/discover';
import { createShelf } from '@/lib/discover-shelves';
import { setDiscoverStar } from '@/lib/discover-stars';
import { share } from '@/lib/discover-counts';
import { claimNews, newsTold, type GoodNews } from '@/lib/discover-news';
import { POST as due } from '@/app/api/bricks/news/due/route';
import { POST as told } from '@/app/api/bricks/news/[id]/told/route';

jest.mock('@/lib/discover-measure', () => ({ recordStar: jest.fn() }));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ago = (days: number) => new Date(Date.now() - days * DAY);
/** Noon UTC, `days` from today: after the hour news goes out, and after every star given today. */
const noon = (days: number) => {
  const at = new Date(Date.now() + days * DAY);
  at.setUTCHours(12, 0, 0, 0);
  return at;
};

run('A Brick’s good news about its person’s work', () => {
  type Person = { id: string; uuid: string };
  let maker: Person;
  let brick: string;
  let shelf: string;
  const people: string[] = [];
  const items: string[] = [];
  const subjects: string[] = [];

  const person = async (matrix?: string): Promise<Person> => {
    const user = await prisma.user.create({ data: { name: 'Person', uuid: randomUUID(), matrixChatId: matrix, createdAt: ago(400) } });
    people.push(user.id);
    return { id: user.id, uuid: user.uuid! };
  };
  const crowd = (size: number) => Promise.all(Array.from({ length: size }, () => person()));

  beforeAll(() => {
    share.rankingsMs = 0;
    share.sinceMs = 0;
  });
  beforeEach(async () => {
    const token = randomUUID().slice(0, 8);
    maker = await person(`@maker-${token}:example.test`);
    brick = (await ensureDefaultBrick(maker.id)).brick!.id;
    shelf = (await createShelf({ slug: 'news-' + token, labelEn: 'News', labelAr: 'أخبار' }, null)).id;
  });
  afterEach(async () => {
    await prisma.artifactFact.deleteMany({ where: { artifactId: { in: subjects } } });
    await prisma.bot.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people.splice(0) } } });
    await prisma.discoverGate.deleteMany({ where: { subjectId: { in: subjects.splice(0) } } });
    await prisma.discoverEvent.deleteMany({ where: { OR: [{ itemId: { in: items.splice(0) } }, { data: { path: ['shelfId'], equals: shelf } }] } });
    await prisma.discoverShelf.delete({ where: { id: shelf } });
  });
  afterAll(() => prisma.$disconnect());

  async function page(title = 'Moon Maze', owner = maker) {
    const { id } = await prisma.artifact.create({
      data: {
        ownerId: owner.id,
        title,
        kind: 'app',
        openScope: 'link',
        makerBotId: randomUUID(),
        makerName: 'Lina',
        publishedVersion: 1,
        latestVersion: 1,
        publishedTitle: title,
        publishedAt: new Date(),
        versions: { create: [{ number: 1, fileKey: randomUUID(), sizeBytes: 10 }] },
      },
    });
    const ref: ItemRef = { kind: 'artifact', id };
    subjects.push(id);
    const status = await setOnDiscover(ref, { on: true }, owner.id);
    items.push(status.itemId!);
    const row = await prisma.discoverListing.findFirstOrThrow({ where: { itemId: status.itemId! } });
    await acceptCheckResult({ listingId: row.id, epoch: row.epoch, outcome: { kind: 'pass', shelfId: shelf } });
    return id;
  }
  const star = (id: string, userId: string) => setDiscoverStar({ kind: 'artifact', subjectId: id }, userId, true, true);
  // Openings that count, on `days` ago
  const openedBy = (artifactId: string, fans: Person[], days = 0) =>
    prisma.artifactFact.createMany({
      data: fans.map((fan) => ({
        id: randomUUID(),
        action: 'open',
        artifactId,
        version: 1,
        userId: fan.id,
        occurredAt: ago(days),
        surface: 'game',
        viewer: 'person',
        publicOpen: true,
        verifiedRenderedAt: ago(days),
      })),
    });
  // Other suites share this database: only this maker's news is looked at
  const mine = async (at: Date): Promise<GoodNews[]> => (await claimNews(at)).filter((one) => one.userId === maker.uuid);

  it('tells the first star from the next day, once, with no name and no time', async () => {
    const id = await page();
    const [fan, other] = await crowd(2);
    await star(id, fan.id);

    expect(await mine(noon(0))).toEqual([]);
    // Not before the hour it goes out, whatever the day
    const early = noon(1);
    early.setUTCHours(8);
    expect(await mine(early)).toEqual([]);

    const [news] = await mine(noon(1));
    expect(news).toEqual({
      id: expect.any(String),
      brickId: brick,
      userId: maker.uuid,
      matrixUserId: expect.stringMatching(/^@maker-/),
      news: 'first_star',
      title: 'Moon Maze',
    });
    // Not confirmed: the same one again after a while, never a second
    expect(await mine(new Date(noon(1).getTime() + HOUR / 2))).toEqual([]);
    expect(await mine(new Date(noon(1).getTime() + 2 * HOUR))).toEqual([news]);
    expect(await newsTold(news.id)).toBe(true);
    expect(await mine(new Date(noon(1).getTime() + 4 * HOUR))).toEqual([]);

    await star(id, other.id);
    expect(await mine(noon(9))).toEqual([]);
  });

  it('says one thing a week, then milestones, and never about nothing', async () => {
    const quiet = await page('Quiet one');
    expect(await mine(noon(1))).toEqual([]);

    const id = await page('Big one');
    const fans = await crowd(27);
    await star(id, fans[0].id);
    await openedBy(id, fans);
    // Opened today: in no row yet, so the star first
    const [first] = await mine(noon(0));
    expect(first).toMatchObject({ news: 'people', title: 'Big one', count: 25 });
    expect(first).not.toHaveProperty('copies');
    await newsTold(first.id);
    // The smaller milestone went with the bigger one, and this week is used up
    expect(await mine(noon(1))).toEqual([]);
    const [next] = await mine(noon(8));
    expect(next).toMatchObject({ title: 'Big one' });
    expect(['first_star', 'trending']).toContain(next.news);
    expect(await prisma.discoverNews.count({ where: { subjectId: id, news: { in: ['people_25', 'people_5'] }, toldAt: { not: null } } })).toBe(2);
    expect(await prisma.discoverNews.count({ where: { subjectId: quiet } })).toBe(0);
  });

  it('drops a first star that would come too late, and says nothing of a Trending that has passed', async () => {
    const id = await page('Loved one');
    const fans = await crowd(5);
    for (const fan of fans) await star(id, fan.id);
    const got = await mine(noon(1));
    expect(got.map((one) => one.news)).not.toContain('first_star');
    expect(await prisma.discoverNews.findFirstOrThrow({ where: { subjectId: id, news: 'first_star' } })).toMatchObject({ toldAt: expect.any(Date), claimedAt: new Date(0) });
    // A Trending message never confirmed, asked for again once the work has left the row
    await prisma.discoverNews.deleteMany({ where: { userId: maker.id } });
    const passed = await prisma.discoverNews.create({
      data: { id: randomUUID(), userId: maker.id, kind: 'artifact', subjectId: id, news: 'trending', claimedAt: noon(19) },
    });
    expect(await mine(noon(20))).toEqual([]);
    expect(await prisma.discoverNews.findUniqueOrThrow({ where: { id: passed.id } })).toMatchObject({ toldAt: expect.any(Date) });
  });

  it('says since when for work from before counting, and the copies only from five', async () => {
    const id = await page('Old favourite');
    await prisma.discoverListing.updateMany({ where: { item: { artifactId: id } }, data: { listedAt: ago(40) } });
    const fans = await crowd(8);
    await openedBy(id, fans);
    const copy = (owner: Person) =>
      prisma.artifact.create({
        data: { ownerId: owner.id, title: 'Copy', kind: 'app', openScope: 'link', makerBotId: randomUUID(), makerName: 'Lina', copiedFromId: id, publishedVersion: 1, latestVersion: 1 },
      });
    for (const fan of fans.slice(0, 4)) await copy(fan);
    // Someone who copied it without ever opening it is not one "of them"
    await copy(await person());

    const [news] = await mine(noon(0));
    expect(news).toMatchObject({ news: 'people', count: 5, since: expect.any(String) });
    expect(news).not.toHaveProperty('copies');
    expect(news).not.toHaveProperty('timeZone');
    await copy(fans[4]);
    expect(await mine(new Date(noon(0).getTime() + 2 * HOUR))).toEqual([{ ...news, copies: 5 }]);
  });

  it('leaves the copies out when there are more of them than the milestone', async () => {
    const id = await page('Copied a lot');
    const fans = await crowd(7);
    await openedBy(id, fans);
    for (const fan of fans.slice(0, 6)) {
      await prisma.artifact.create({
        data: { ownerId: fan.id, title: 'Copy', kind: 'app', openScope: 'link', makerBotId: randomUUID(), makerName: 'Lina', copiedFromId: id, publishedVersion: 1, latestVersion: 1 },
      });
    }
    const [news] = await mine(noon(0));
    expect(news).toMatchObject({ news: 'people', count: 5 });
    expect(news).not.toHaveProperty('copies');
  });

  it('keeps to the person’s own noon when their time zone is known', async () => {
    const id = await page();
    const [fan] = await crowd(1);
    await star(id, fan.id);
    await prisma.dailyPublisher.create({ data: { userId: maker.id, timeZone: 'America/Los_Angeles' } });
    // 12:00 UTC is 4 in the morning there; 21:00 UTC is 1 PM; 05:00 UTC the next day is 9 PM
    expect(await mine(noon(2))).toEqual([]);
    expect(await mine(new Date(noon(2).getTime() + 17 * HOUR))).toEqual([]);
    expect(await mine(new Date(noon(2).getTime() + 9 * HOUR))).toMatchObject([{ news: 'first_star' }]);
  });

  it('says nothing to someone with no Brick to hear it from', async () => {
    const id = await page();
    const [fan] = await crowd(1);
    await star(id, fan.id);
    await prisma.bot.update({ where: { id: brick }, data: { enabled: false } });
    expect(await mine(noon(1))).toEqual([]);
    expect(await prisma.discoverNews.count({ where: { userId: maker.id } })).toBe(0);
  });

  it('closes what can no longer be said', async () => {
    const id = await page();
    const [fan] = await crowd(1);
    await star(id, fan.id);
    expect(await mine(noon(1))).toHaveLength(1);
    await setOnDiscover({ kind: 'artifact', id }, { on: false }, maker.id);
    expect(await mine(noon(2))).toEqual([]);
    expect(await prisma.discoverNews.findFirstOrThrow({ where: { subjectId: id } })).toMatchObject({ toldAt: expect.any(Date) });
  });

  it('is for the bot server alone', async () => {
    process.env.BOT_SERVICE_TOKEN = 'news-test-token';
    const bot = 'Bearer news-test-token';
    const request = (authorization?: string) =>
      new NextRequest('https://orbit.example.test/api/bricks/news/due', { method: 'POST', headers: authorization ? { authorization } : {} });
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    expect((await due(request())).status).toBe(401);
    expect((await told(request(), params('none'))).status).toBe(401);
    expect((await due(request(process.env.ADMIN_API_TOKEN))).status).toBe(401);
    expect((await due(request(bot))).status).toBe(200);
    expect((await told(request(bot), params('none'))).status).toBe(404);
  });

  it('does not ask again about a milestone or a first star that is no longer true', async () => {
    const id = await page();
    const fans = await crowd(5);
    await openedBy(id, fans);
    expect(await mine(noon(0))).toMatchObject([{ news: 'people', count: 5 }]);
    await prisma.artifactFact.deleteMany({ where: { artifactId: id } });
    expect(await mine(new Date(noon(0).getTime() + 2 * HOUR))).toEqual([]);
    expect(await prisma.discoverNews.findFirstOrThrow({ where: { subjectId: id, news: 'people_5' } })).toMatchObject({ toldAt: expect.any(Date) });

    const other = await page('Sun Maze');
    const [fan] = await crowd(1);
    await star(other, fan.id);
    // The week after the first piece of news
    expect(await mine(noon(8))).toMatchObject([{ news: 'first_star', title: 'Sun Maze' }]);
    await setDiscoverStar({ kind: 'artifact', subjectId: other }, fan.id, false, true);
    expect(await mine(new Date(noon(8).getTime() + 2 * HOUR))).toEqual([]);
    expect(await prisma.discoverNews.findFirstOrThrow({ where: { subjectId: other, news: 'first_star' } })).toMatchObject({ toldAt: expect.any(Date) });
  });
});
