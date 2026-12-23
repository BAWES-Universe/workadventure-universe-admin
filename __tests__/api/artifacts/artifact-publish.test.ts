import { NextRequest } from 'next/server';
import { POST as make } from '@/app/api/artifacts/route';
import { POST as change } from '@/app/api/artifacts/[id]/change/route';
import { POST as read } from '@/app/api/artifacts/[id]/read/route';
import { POST as open } from '@/app/api/artifacts/[id]/open/route';
import { POST as versions } from '@/app/api/artifacts/[id]/versions/route';
import { POST as code } from '@/app/api/artifacts/[id]/versions/[number]/route';
import { PUT as share } from '@/app/api/artifacts/[id]/share/route';
import { POST as publish } from '@/app/api/artifacts/[id]/publish/route';
import { POST as copy } from '@/app/api/artifacts/[id]/copy/route';
import { POST as pay } from '@/app/api/artifacts/[id]/pay/route';
import { POST as chatList } from '@/app/api/artifacts/chat/route';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy } from '@/lib/bot-privacy';
import { openByLink, resetPruneClock, setSharing, unpublishArtifact } from '@/lib/artifact-service';
import { checks, type Observation } from '@/lib/artifact-analytics/observation';
import { POST as unpublish } from '@/app/api/artifacts/[id]/unpublish/route';
import { POST as takenBackRoute } from '@/app/api/artifacts/[id]/taken-back/route';
import { POST as restore } from '@/app/api/artifacts/[id]/restore/route';
import { addBot, addUser, db, fakeFiles, fakePrisma, legacyLink } from '../../helpers/artifacts-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/artifacts-db').fakePrisma }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../../helpers/artifacts-db').fakeFiles }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({ loadBotPrivacy: jest.fn() }));
// The payment side has its own tests; here only who may ask about it
jest.mock('@/lib/app-direct/pay', () => ({ ...jest.requireActual('@/lib/app-direct/pay'), pageTakesPayments: async () => false, orderForArtifact: async () => null, startCheckout: async () => ({ status: 'unavailable' }) }));

/** Publish (game #2115): people who open an artifact only by its link see what its owner published, and nothing newer. */

const BOT_TOKEN = 'test-bot-token';
const ADMIN_TOKEN = 'test-admin-token';
const NEARBY = { kind: 'nearby', ref: 'bubble-1' };
const OTHER_BUBBLE = { kind: 'nearby', ref: 'bubble-2' };
const person = (id: string) => ({ signedIn: true, identifier: `uuid-${id}`, name: id });
const guest = { signedIn: false, name: 'Visitor' };
type Who = ReturnType<typeof person> | typeof guest;
const viewer = (who: Who, inChat: boolean, chat: object = NEARBY) => ({ person: who, inChat, chat });

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(handler: unknown, body: unknown, options: { id?: string; number?: string; token?: string | null; method?: string } = {}) {
  const token = options.token === undefined ? ADMIN_TOKEN : options.token;
  const request = new NextRequest('http://localhost:3333/api/artifacts', {
    method: options.method ?? 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id: options.id ?? '', number: options.number ?? '' }) });
  return { status: response.status, body: await response.json() };
}

const PAGE_1 = '<p>Summer meetup: pixel cafe</p>';
const PAGE_2 = '<p>Summer meetup: pixel cafe. Attendees: Sara 555-0100</p>';
const PAGE_3 = '<p>Summer meetup: pixel cafe at 5 PM</p>';

async function makePage(title = 'Summer meetup') {
  const res = await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title, kind: 'page', content: PAGE_1 }, { token: BOT_TOKEN });
  expect(res.status).toBe(200);
  return res.body.artifact.id as string;
}

/** The bot adds a version: what the owner asks for in chat, in the owner's own words. */
async function ask(id: string, content: string, title?: string) {
  const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content, ...(title ? { title } : {}) }, { id, token: BOT_TOKEN });
  expect(res.status).toBe(200);
  return res.body.artifact.version as number;
}

const shareAs = (id: string, openScope: string) => call(share, { viewer: viewer(person('owner'), true), openScope }, { id, method: 'PUT' });
const publishAs = (who: Who, id: string, inChat: boolean, version?: number) => call(publish, { viewer: viewer(who, inChat), ...(version ? { version } : {}) }, { id });
const openAs = (who: Who, id: string, inChat: boolean, version?: number) => call(open, { viewer: viewer(who, inChat), ...(version ? { version } : {}) }, { id });
const listOutside = async (who: Who) => ((await call(chatList, { viewer: viewer(who, false) })).body.artifacts ?? []) as { id: string; title: string }[];
const listInChat = async (who: Who) => ((await call(chatList, { viewer: viewer(who, true) })).body.artifacts ?? []) as { id: string; title: string }[];
const htmlOf = (url: string) => db.files.get(url.replace('https://files.example.test/', ''));

describe('artifact Publish', () => {
  const env = { bot: process.env.BOT_SERVICE_TOKEN, admin: process.env.ADMIN_API_TOKEN };
  beforeAll(() => {
    process.env.BOT_SERVICE_TOKEN = BOT_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
  });
  afterAll(() => {
    process.env.BOT_SERVICE_TOKEN = env.bot;
    process.env.ADMIN_API_TOKEN = env.admin;
  });
  beforeEach(() => {
    db.reset();
    resetPruneClock();
    addUser('owner');
    addUser('friend');
    addUser('stranger');
    addBot('bot1', 'Scout');
    addBot('bot2', 'Pixel');
    (checkBotAccess as jest.Mock).mockReset().mockResolvedValue({ allowed: true, code: 'allowed', reason: null });
    (loadBotPrivacy as jest.Mock).mockReset().mockResolvedValue({ universeHides: false, choice: 'follow', hidden: false });
  });

  describe('who may publish', () => {
    it('is the owner alone: a person in its chat is told no, someone who cannot open it is told it is not there, and a bot has no route', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      expect((await publishAs(person('friend'), id, true)).status).toBe(403);
      // Public and not published is closed to someone outside: it is as if it were not there, so publish does not say otherwise
      expect((await publishAs(person('stranger'), id, false)).status).toBe(404);
      expect((await call(publish, { viewer: viewer(person('owner'), true) }, { id, token: BOT_TOKEN })).status).toBe(401);
      expect((await call(publish, { viewer: viewer(person('owner'), true) }, { id, token: null })).status).toBe(401);
      expect(db.artifacts[0].publishedVersion).toBeNull();
    });

    it('is only for an artifact shared by link or Public: "Just you" and "People in this chat" have nothing to publish to', async () => {
      const id = await makePage();
      const inChatOnly = await publishAs(person('owner'), id, true);
      expect(inChatOnly).toMatchObject({ status: 409, body: { error: 'not_shared' } });
      await shareAs(id, 'me');
      expect((await publishAs(person('owner'), id, true)).status).toBe(409);
      expect(db.artifacts[0].publishedVersion).toBeNull();
    });

    it('publishes the latest version under the title it has, and says when', async () => {
      const id = await makePage('Summer meetup');
      await shareAs(id, 'public');
      const res = await publishAs(person('owner'), id, true);
      expect(res.status).toBe(200);
      expect(res.body.artifact.published).toMatchObject({ version: 1 });
      expect(new Date(res.body.artifact.published.at).getTime()).toBeGreaterThan(Date.now() - 10_000);
      expect(db.artifacts[0]).toMatchObject({ publishedVersion: 1, publishedTitle: 'Summer meetup' });
    });

    it('publishes the version the owner was looking at, not a newer one that landed since', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await ask(id, PAGE_2);
      const res = await publishAs(person('owner'), id, true, 1);
      expect(res.body.artifact.published.version).toBe(1);
      expect((await publishAs(person('owner'), id, true, 9)).status).toBe(404);
      expect(db.artifacts[0].publishedVersion).toBe(1);
    });

    it('does not publish onto an artifact that went "Just you" after the owner pressed the button', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      const real = fakePrisma.artifactVersion.findUnique;
      // Another window makes it private while this call is between reading it and writing it
      const spy = jest.spyOn(fakePrisma.artifactVersion, 'findUnique').mockImplementationOnce(async (args: unknown) => {
        db.artifacts[0].openScope = 'me';
        return real(args);
      });
      const res = await publishAs(person('owner'), id, true);
      spy.mockRestore();
      expect(res.status).toBe(409);
      expect(db.artifacts[0].publishedVersion).toBeNull();
    });
  });

  describe('Public', () => {
    it('is not available to anyone outside until a version is published, and never shows the latest instead', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await expect(openByLink(id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      expect((await openAs(guest, id, false)).status).toBe(404);
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
      expect((await call(versions, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect((await call(copy, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      // Its owner and the people in its chat open it as they always did
      expect((await openAs(person('owner'), id, true)).status).toBe(200);
      expect((await openAs(person('friend'), id, true)).status).toBe(200);
    });

    it('does not let a visitor ask about paying on a page that is not published, and lets them once it is', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      expect((await call(pay, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      // Its owner and the people in its chat are asked as before: the answer is whether payments are on
      expect((await call(pay, { viewer: viewer(person('friend'), true) }, { id })).status).toBe(200);
      await publishAs(person('owner'), id, true);
      expect((await call(pay, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(200);
    });

    it('shows the published version to people outside, under the title it had then, and the latest to its owner and its chat', async () => {
      const id = await makePage('Summer meetup');
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      // The owner asks for the attendee list, and the title changes with it
      expect(await ask(id, PAGE_2, 'Summer meetup: who is coming')).toBe(2);

      const visitor = await openAs(person('stranger'), id, false);
      expect(visitor.status).toBe(200);
      expect(visitor.body.version.number).toBe(1);
      expect(htmlOf(visitor.body.version.url)).toBe(PAGE_1);
      // Nothing tells them a newer one exists: not its number, not its title
      expect(visitor.body.artifact).toMatchObject({ version: 1, title: 'Summer meetup' });
      expect(JSON.stringify(visitor.body)).not.toContain('who is coming');

      const guestView = await openAs(guest, id, false);
      expect(guestView.body.version.number).toBe(1);

      const page = await openByLink(id);
      expect(page).toMatchObject({ version: 1, title: 'Summer meetup' });
      expect(htmlOf(page.url as string)).toBe(PAGE_1);

      const inChat = await openAs(person('friend'), id, true);
      expect(inChat.body.version.number).toBe(2);
      expect(inChat.body.artifact).toMatchObject({ version: 2, title: 'Summer meetup: who is coming' });
      const owner = await openAs(person('owner'), id, true);
      expect(owner.body.version.number).toBe(2);
      expect(owner.body.artifact.published).toMatchObject({ version: 1, available: true });
    });

    it('treats a person who is not vouched to be in its chat as outside, even in another chat of their own', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      const elsewhere = await call(open, { viewer: viewer(person('friend'), true, OTHER_BUBBLE) }, { id });
      expect(elsewhere.body.version.number).toBe(1);
    });

    it('lets nobody outside reach an unpublished version any other way', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      const stranger = viewer(person('stranger'), false);
      // Open a version by number, its code, the list of versions, a copy
      expect((await call(open, { viewer: stranger, version: 2 }, { id })).status).toBe(404);
      expect((await call(code, { viewer: stranger }, { id, number: '2' })).status).toBe(404);
      const list = await call(versions, { viewer: stranger }, { id });
      expect(list.body.versions.map((v: { number: number }) => v.number)).toEqual([1]);
      const shown = await call(code, { viewer: stranger }, { id, number: '1' });
      expect(shown.body.content).toBe(PAGE_1);
      const copied = await call(copy, { viewer: stranger }, { id });
      expect(copied.status).toBe(200);
      expect(copied.body.artifact).toMatchObject({ title: 'Summer meetup', version: 1 });
      expect(htmlOf(copied.body.version.url)).toBe(PAGE_1);
      expect((await call(copy, { viewer: stranger, version: 2 }, { id })).status).toBe(404);
      // The people in its chat keep every version
      const inChat = await call(versions, { viewer: viewer(person('friend'), true) }, { id });
      expect(inChat.body.versions.map((v: { number: number }) => v.number)).toEqual([2, 1]);
    });

    it("gives another person's bot the published version when it reads the link someone pasted", async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      const pointed = { botId: 'bot2', person: person('stranger'), chat: OTHER_BUBBLE, referencedArtifactIds: [id] };
      const res = await call(read, pointed, { id, token: BOT_TOKEN });
      expect(res.status).toBe(200);
      expect(res.body.content).toBe(PAGE_1);
      expect(res.body.version.number).toBe(1);
      expect((await call(read, { ...pointed, version: 2 }, { id, token: BOT_TOKEN })).status).toBe(404);
      // In its own chat, a bot reads the latest, as the people there see it
      const here = await call(read, { botId: 'bot1', person: person('friend'), chat: NEARBY }, { id, token: BOT_TOKEN });
      expect(here.body.content).toBe(PAGE_2);
    });

    it('moves on only when the owner publishes again', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      await ask(id, PAGE_3, 'Summer meetup 2026');
      expect((await openAs(person('stranger'), id, false)).body.version.number).toBe(1);
      const again = await publishAs(person('owner'), id, true);
      expect(again.body.artifact.published.version).toBe(3);
      const after = await openAs(person('stranger'), id, false);
      expect(after.body.version.number).toBe(3);
      expect(after.body.artifact.title).toBe('Summer meetup 2026');
      expect(htmlOf(after.body.version.url)).toBe(PAGE_3);
    });

    it('is not available, never the latest, when the published version is gone, and tells its owner so', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      db.versions = db.versions.filter((v) => !(v.artifactId === id && v.number === 1)) as typeof db.versions;
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
      await expect(openByLink(id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      expect((await call(versions, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      // Nor can anyone start paying for it: the check that gates a checkout says no before any order is made
      expect((await call(pay, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      const owner = await openAs(person('owner'), id, true);
      expect(owner.body.artifact.published).toMatchObject({ version: 1, available: false });
      // One button fixes it: publish a version that is there
      const fixed = await publishAs(person('owner'), id, true);
      expect(fixed.body.artifact.published.version).toBe(2);
      expect((await openAs(person('stranger'), id, false)).body.version.number).toBe(2);
    });

    it("lists it for people outside the chat only once published, by the title and version that were published", async () => {
      const id = await makePage('Summer meetup');
      await shareAs(id, 'public');
      const listFor = async (who: Who, inChat: boolean) => (await call(chatList, { viewer: viewer(who, inChat) })).body.artifacts as { title: string; version: number }[];
      expect(await listFor(person('stranger'), false)).toEqual([]);
      expect((await listFor(person('friend'), true)).map((a) => a.title)).toEqual(['Summer meetup']);
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2, 'Summer meetup: who is coming');
      expect(await listFor(person('stranger'), false)).toMatchObject([{ title: 'Summer meetup', version: 1 }]);
      expect(await listFor(person('friend'), true)).toMatchObject([{ title: 'Summer meetup: who is coming', version: 2 }]);
    });
  });

  describe('a link', () => {
    it('that was never published works as it always did, for an older page: the latest version, for everyone', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      await ask(id, PAGE_2);
      expect((await openAs(person('stranger'), id, false)).body.version.number).toBe(2);
      expect((await openByLink(id)).version).toBe(2);
      const list = await call(versions, { viewer: viewer(person('stranger'), false) }, { id });
      expect(list.body.versions.map((v: { number: number }) => v.number)).toEqual([2, 1]);
      expect((await openAs(person('stranger'), id, false, 1)).status).toBe(200);
    });

    it('keeps showing what was published after Public is taken off, and publishes again the same way', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      await shareAs(id, 'link');
      expect((await openByLink(id)).version).toBe(1);
      expect((await openAs(person('stranger'), id, false)).body.version.number).toBe(1);
      const again = await publishAs(person('owner'), id, true);
      expect(again.status).toBe(200);
      expect((await openByLink(id)).version).toBe(2);
    });

    it('is not shown at all once it is only for the chat again, published or not', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      await publishAs(person('owner'), id, true);
      await shareAs(id, 'chat');
      await expect(openByLink(id)).rejects.toMatchObject({ code: 'not_found' });
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
      expect((await openAs(person('friend'), id, true)).status).toBe(200);
    });
  });

  describe('when it changed, for someone shown what was published (GPT audit 26 Nov, O12)', () => {
    const T1 = new Date('2026-11-20T10:00:00Z');
    const T2 = new Date('2026-11-21T10:00:00Z');
    const T3 = new Date('2026-11-22T10:00:00Z');
    const rowOf = (id: string) => db.artifacts.find((row) => row.id === id) as { updatedAt: Date; publishedAt: Date | null };
    const listFor = async (who: Who, inChat: boolean) =>
      (await call(chatList, { viewer: viewer(who, inChat) })).body as { artifacts: { id: string; updatedAt: string; version: number }[]; total: number };

    it('tells a visitor of the published version when it was published, never when the draft changed; the owner and the chat still see the change time', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      Object.assign(rowOf(id), { publishedAt: T1, updatedAt: T3 });
      const stranger = await openAs(person('stranger'), id, false);
      expect(stranger.body.artifact).toMatchObject({ version: 1, updatedAt: T1.toISOString() });
      expect((await openAs(person('friend'), id, true)).body.artifact).toMatchObject({ version: 2, updatedAt: T3.toISOString() });
      expect((await openAs(person('owner'), id, false)).body.artifact).toMatchObject({ version: 2, updatedAt: T3.toISOString() });
    });

    it('lists link-only artifacts by when what the person sees changed, so a draft never moves one up the list', async () => {
      const drafted = await makePage('Drafted');
      const other = await makePage('Other');
      const never = await makePage('Never published');
      for (const id of [drafted, other, never]) await shareAs(id, 'link');
      // An older page whose link shows every change, never published
      legacyLink(never);
      await publishAs(person('owner'), drafted, true);
      await publishAs(person('owner'), other, true);
      await ask(drafted, PAGE_2);
      // Drafted was published first, then changed last; Other was published after it; Never published shows its latest, changed in between
      Object.assign(rowOf(drafted), { publishedAt: T1, updatedAt: T3 });
      Object.assign(rowOf(other), { publishedAt: T2, updatedAt: T2 });
      Object.assign(rowOf(never), { publishedAt: null, updatedAt: new Date('2026-11-21T12:00:00Z') });
      const outside = await listFor(person('stranger'), false);
      expect(outside.artifacts.map((a) => a.id)).toEqual([never, other, drafted]);
      expect(outside.total).toBe(3);
      expect(outside.artifacts.find((a) => a.id === drafted)).toMatchObject({ version: 1, updatedAt: T1.toISOString() });
      // In the chat everyone sees the latest, by its change time
      const inside = await listFor(person('friend'), true);
      expect(inside.artifacts.map((a) => a.id)).toEqual([drafted, never, other]);
      expect(inside.artifacts[0].updatedAt).toBe(T3.toISOString());
    });
  });

  // ---- Publish round 2 (Khalid, 9 Dec): a first step for every new link, Unpublish, and versions that keep their title -----------------------

  describe('a page shared by link from now on', () => {
    it('opens for nobody outside until its owner publishes: not the latest, not a version, not a copy, not a payment', async () => {
      const id = await makePage();
      const shared = await shareAs(id, 'link');
      expect(shared.body.artifact).toMatchObject({ openScope: 'link', published: null, followsLatest: false });
      await expect(openByLink(id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      expect((await openAs(guest, id, false)).status).toBe(404);
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
      expect((await call(versions, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect((await call(code, { viewer: viewer(person('stranger'), false) }, { id, number: '1' })).status).toBe(404);
      expect((await call(copy, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect((await call(pay, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect(await listOutside(person('stranger'))).toEqual([]);
      // Its owner and the people in its chat open the latest, as they always did
      expect((await openAs(person('owner'), id, true)).status).toBe(200);
      expect((await openAs(person('friend'), id, true)).status).toBe(200);
      expect((await listInChat(person('friend'))).map((a) => a.title)).toEqual(['Summer meetup']);
      // Publishing opens it, at the version that was published
      await ask(id, PAGE_2);
      await publishAs(person('owner'), id, true);
      expect((await openByLink(id)).version).toBe(2);
      expect((await openAs(person('stranger'), id, false)).status).toBe(200);
      expect(await listOutside(person('stranger'))).toHaveLength(1);
    });

    it('is closed for a visitor again when it is shared by link a second time after being shared another way', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      expect((await openAs(person('stranger'), id, false)).status).toBe(200);
      await shareAs(id, 'chat');
      expect(db.artifacts[0].followsLatest).toBe(false);
      await shareAs(id, 'link');
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
    });

    it('stays "Every change goes live" while it is shared by link again and again the same way', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      await shareAs(id, 'link');
      expect(db.artifacts[0].followsLatest).toBe(true);
      expect((await openAs(person('stranger'), id, false)).status).toBe(200);
    });
  });

  describe('an older page whose link shows every change', () => {
    it('says so, and is pinned at what was published once its owner publishes: that is "Only publish when I choose"', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      await ask(id, PAGE_2);
      const before = await openAs(person('owner'), id, true);
      expect(before.body.artifact).toMatchObject({ followsLatest: true, published: null });
      expect((await openAs(person('stranger'), id, false)).body.version.number).toBe(2);
      const res = await publishAs(person('owner'), id, true);
      expect(res.body.artifact).toMatchObject({ followsLatest: false, published: { version: 2 } });
      await ask(id, PAGE_3);
      // People keep seeing it as it was when the owner chose, not the newer change
      expect((await openAs(person('stranger'), id, false)).body.version.number).toBe(2);
      expect((await openAs(person('friend'), id, true)).body.version.number).toBe(3);
      expect(db.artifacts[0].followsLatest).toBe(false);
    });

    it('is not "Every change goes live" for Public, nor once it is published', async () => {
      const id = await makePage();
      await shareAs(id, 'public');
      expect((await openAs(person('owner'), id, true)).body.artifact.followsLatest).toBe(false);
      db.artifacts[0].followsLatest = true;
      expect((await openAs(person('owner'), id, true)).body.artifact.followsLatest).toBe(false);
      await expect(openByLink(id)).rejects.toMatchObject({ code: 'not_found' });
    });
  });

  describe('Publish and a concurrent edit', () => {
    it('does not restore an older edit time when a version is made while it publishes', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      const real = fakePrisma.artifact.findUnique;
      let first = true;
      const later = new Date(Date.now() + 60_000);
      const spy = jest.spyOn(fakePrisma.artifact, 'findUnique').mockImplementation(async (args: unknown) => {
        const row = await real(args);
        if (first) {
          first = false;
          const read = { ...row };
          // Another edit lands right after this read
          db.artifacts[0].updatedAt = later;
          return read;
        }
        return row;
      });
      const res = await publishAs(person('owner'), id, true);
      spy.mockRestore();
      expect(res.status).toBe(200);
      expect(db.artifacts[0].updatedAt.getTime()).toBe(later.getTime());
      expect(db.artifacts[0].publishedVersion).toBe(1);
    });
  });

  describe('what a request records as its own transition when another request changes the page between its read and its write', () => {
    /** Another request's change lands right after this request's first read of the page. */
    async function racing(change: (row: (typeof db.artifacts)[number]) => void) {
      const real = fakePrisma.artifact.findUnique;
      let first = true;
      const spy = jest.spyOn(fakePrisma.artifact, 'findUnique').mockImplementation(async (args: unknown) => {
        const row = await real(args);
        if (first && row) {
          first = false;
          const read = { ...row };
          change(db.artifacts[0]);
          return read;
        }
        return row;
      });
      return () => spy.mockRestore();
    }
    const owner = () => viewer(person('owner'), true);

    it('an unpublish names the version it withdrew, not the one published in the same moment by another request', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      await publishAs(person('owner'), id, true, 1);
      await ask(id, PAGE_2);
      await publishAs(person('owner'), id, true, 2);
      expect(db.artifacts[0].publishedVersion).toBe(2);
      // Another window publishes version 1 again right after this request read version 2 as the published one
      const stop = await racing((row) => { row.publishedVersion = 1; });
      const observation: Observation = { id };
      await checks.run(observation, () => unpublishArtifact(id, owner() as never));
      stop();
      expect(observation.committed).toEqual({ kind: 'unpublish', version: 1 });
      expect(db.artifacts[0].publishedVersion).toBeNull();
    });

    it('a sharing change names who could ask for changes when it landed, not when it was read', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      const stop = await racing((row) => { row.changeScope = 'openers'; });
      const observation: Observation = { id };
      await checks.run(observation, () => setSharing(id, owner() as never, { openScope: 'chat' }));
      stop();
      expect(observation.committed).toMatchObject({ kind: 'share', fromScope: 'link', toScope: 'chat', fromChange: 'openers', toChange: 'openers' });
      expect(db.artifacts[0]).toMatchObject({ openScope: 'chat', changeScope: 'openers' });
    });
  });

  describe('the file-moving writes (an older link, "Just you") when who may ask for changes changes in the same moment', () => {
    async function racingChange() {
      const real = fakePrisma.artifact.findUnique;
      let reads = 0;
      let first = true;
      const spy = jest.spyOn(fakePrisma.artifact, 'findUnique').mockImplementation(async (args: unknown) => {
        const row = await real(args);
        reads++;
        if (first && row) {
          first = false;
          const read = { ...row };
          db.artifacts[0].changeScope = 'openers';
          return read;
        }
        return row;
      });
      return { reads: () => reads, stop: () => spy.mockRestore() };
    }
    const owner = () => viewer(person('owner'), true);
    const older = async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      return id;
    };

    it('sharing an older link another way records who could ask for changes when it landed', async () => {
      const id = await older();
      const race = await racingChange();
      const observation: Observation = { id };
      await checks.run(observation, () => setSharing(id, owner() as never, { openScope: 'chat' }));
      race.stop();
      expect(race.reads()).toBeGreaterThan(1);
      expect(observation.committed).toMatchObject({ kind: 'share', fromScope: 'link', toScope: 'chat', fromChange: 'openers', toChange: 'openers' });
    });

    it('publishing over an older link reads the page again instead of writing over the change', async () => {
      const id = await older();
      const race = await racingChange();
      const res = await publishAs(person('owner'), id, true);
      race.stop();
      expect(res.status).toBe(200);
      expect(race.reads()).toBeGreaterThan(2);
      expect(db.artifacts[0]).toMatchObject({ publishedVersion: 1, changeScope: 'openers' });
    });

    it('"Just you" meeting the same change is tried again and answered, not told to try again', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      const before = process.env.NEXT_PUBLIC_API_URL;
      process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example.test';
      const race = await racingChange();
      const observation: Observation = { id };
      try {
        await checks.run(observation, () => setSharing(id, owner() as never, { openScope: 'me' }));
      } finally {
        race.stop();
        if (before === undefined) delete process.env.NEXT_PUBLIC_API_URL; else process.env.NEXT_PUBLIC_API_URL = before;
      }
      expect(db.artifacts[0]).toMatchObject({ openScope: 'me', changeScope: 'openers' });
      expect(observation.committed).toMatchObject({ kind: 'share', fromScope: 'link', toScope: 'me', fromChange: 'openers', toChange: 'openers' });
    });
  });

  describe('Unpublish', () => {
    const unpublishAs = (who: Who, id: string, inChat: boolean) => call(unpublish, { viewer: viewer(who, inChat) }, { id });

    async function published() {
      const id = await makePage();
      await shareAs(id, 'link');
      await publishAs(person('owner'), id, true);
      return id;
    }

    it('is the owner alone: a person in its chat is told no, someone outside that it is not there, and a bot has no route', async () => {
      const id = await published();
      expect((await unpublishAs(person('friend'), id, true)).status).toBe(403);
      expect((await unpublishAs(person('stranger'), id, false)).status).toBe(403);
      expect((await call(unpublish, { viewer: viewer(person('owner'), true) }, { id, token: BOT_TOKEN })).status).toBe(401);
      expect((await call(unpublish, { viewer: viewer(person('owner'), true) }, { id, token: null })).status).toBe(401);
      expect(db.artifacts[0].publishedVersion).toBe(1);
      const hidden = await makePage();
      await shareAs(hidden, 'public');
      expect((await unpublishAs(person('stranger'), hidden, false)).status).toBe(404);
    });

    it('has nothing to do for "Just you" and "People in this chat"', async () => {
      const id = await makePage();
      expect(await unpublishAs(person('owner'), id, true)).toMatchObject({ status: 409, body: { error: 'not_shared' } });
      await shareAs(id, 'me');
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(409);
    });

    it('takes the page away from visitors at once, whoever has it open, and leaves the owner and the chat the latest', async () => {
      const id = await published();
      await ask(id, PAGE_2);
      expect((await openAs(person('stranger'), id, false)).status).toBe(200);
      const res = await unpublishAs(person('owner'), id, true);
      expect(res.status).toBe(200);
      expect(res.body.artifact).toMatchObject({ openScope: 'link', published: null, followsLatest: false });
      expect(db.artifacts[0]).toMatchObject({ publishedVersion: null, publishedTitle: null, publishedAt: null });
      // The visitor's next look, the public page, its versions, a copy: all not there, and never the latest in its place
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
      expect((await openAs(guest, id, false)).status).toBe(404);
      await expect(openByLink(id)).rejects.toMatchObject({ code: 'not_found' });
      expect((await call(versions, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect((await call(copy, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect((await call(pay, { viewer: viewer(person('stranger'), false) }, { id })).status).toBe(404);
      expect(await listOutside(person('stranger'))).toEqual([]);
      expect((await openAs(person('owner'), id, false)).body.version.number).toBe(2);
      expect((await openAs(person('friend'), id, true)).body.version.number).toBe(2);
    });

    it('takes back the address a visitor kept: the files move, the old ones go, and the owner still opens the page', async () => {
      const id = await published();
      await ask(id, PAGE_2);
      const handedOut = (await openAs(person('stranger'), id, false)).body.version.url as string;
      expect(await htmlOf(handedOut)).toBe(PAGE_1);
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      // The address the visitor kept no longer holds anything, for every version
      expect(db.files.has(handedOut.replace('https://files.example.test/', ''))).toBe(false);
      const after = (await openAs(person('owner'), id, false)).body.version;
      expect(after.url).not.toBe(handedOut);
      expect(await htmlOf(after.url)).toBe(PAGE_2);
      // And the page can still be published again, from the new addresses
      expect((await publishAs(person('owner'), id, true, 1)).status).toBe(200);
      expect(await htmlOf((await openAs(person('stranger'), id, false)).body.version.url)).toBe(PAGE_1);
    });

    it('tells a visitor only the published title, never one the page had before it was renamed', async () => {
      const id = await makePage('Q4 salaries draft');
      await shareAs(id, 'link');
      await ask(id, PAGE_2, 'Team page');
      await publishAs(person('owner'), id, true);
      const seen = await openAs(person('stranger'), id, false);
      expect(seen.body.version.title).toBe('Team page');
      const list = (await call(versions, { viewer: viewer(person('stranger'), false) }, { id })).body.versions as { title: string | null }[];
      expect(list.map((one) => one.title)).toEqual(['Team page']);
    });

    it('copies nothing when asked again with nothing published, and is not told it failed when only an old file could not be removed', async () => {
      const id = await published();
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      const keys = [...db.files.keys()].sort();
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      expect([...db.files.keys()].sort()).toEqual(keys);
      // The bucket will not let go of an old file: it is unpublished all the same, and the file stays listed for the next tidy-up
      await publishAs(person('owner'), id, true);
      const spy = jest.spyOn(fakeFiles, 'remove').mockRejectedValue(new Error('bucket down'));
      const res = await unpublishAs(person('owner'), id, true);
      spy.mockRestore();
      expect(res.status).toBe(200);
      expect(db.artifacts[0].publishedVersion).toBeNull();
      expect(db.retired.length).toBeGreaterThan(0);
    });

    it('tries the old files again when it is asked again, and is still told it is done', async () => {
      const id = await published();
      const failing = jest.spyOn(fakeFiles, 'remove').mockRejectedValue(new Error('bucket down'));
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      failing.mockRestore();
      // Nothing was removed while the bucket refused, and the files stay listed
      expect(db.retired.length).toBeGreaterThan(0);
      // The bucket works again: asking once more removes what is left, without copying anything
      const keys = [...db.files.keys()].sort();
      const before = db.retired.length;
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      expect(db.retired.length).toBeLessThan(before);
      expect(db.retired).toHaveLength(0);
      expect([...db.files.keys()].every((key) => keys.includes(key))).toBe(true);
    });

    describe('a reply other people read, from another chat, with a bot that did not make the page', () => {
      const everyone = (id: string) => ({
        botId: 'bot2',
        person: person('owner'),
        chat: OTHER_BUBBLE,
        everyoneHere: true,
        referencedArtifactIds: [id],
        content: '<p>mine</p>',
      });
      const copiesOf = (id: string) => db.artifacts.filter((row) => row.copiedFromId === id);

      it('makes no copy of a page that is shared by link but not published', async () => {
        const id = await makePage();
        await shareAs(id, 'link');
        const res = await call(change, everyone(id), { id, token: BOT_TOKEN });
        expect(res.status).toBe(404);
        expect(copiesOf(id)).toHaveLength(0);
      });

      it('makes no copy of a draft that is newer than what is published', async () => {
        const id = await makePage();
        await shareAs(id, 'link');
        await publishAs(person('owner'), id, true);
        await ask(id, PAGE_2);
        const res = await call(change, everyone(id), { id, token: BOT_TOKEN });
        expect(res.status).toBe(404);
        expect(copiesOf(id)).toHaveLength(0);
      });

      it('makes no new version either when the bot that made the page is asked from another chat, and no copy of a Public page that is not published', async () => {
        const id = await makePage();
        await shareAs(id, 'link');
        const same = await call(change, { ...everyone(id), botId: 'bot1' }, { id, token: BOT_TOKEN });
        expect(same.status).toBe(404);
        expect(db.versions.filter((version) => version.artifactId === id)).toHaveLength(1);
        const other = await makePage('Other page');
        await shareAs(other, 'public');
        expect((await call(change, everyone(other), { id: other, token: BOT_TOKEN })).status).toBe(404);
        expect(copiesOf(other)).toHaveLength(0);
      });

      it('tells someone who is not the owner, from another chat, that it is not there', async () => {
        const id = await makePage();
        await shareAs(id, 'link');
        await call(publish, { viewer: viewer(person('owner'), true) }, { id });
        await ask(id, PAGE_2);
        const res = await call(change, { ...everyone(id), person: person('friend') }, { id, token: BOT_TOKEN });
        expect(res.status).toBe(404);
        expect(copiesOf(id)).toHaveLength(0);
      });

      it('copies it when what is published is the latest', async () => {
        const id = await makePage();
        await shareAs(id, 'link');
        await publishAs(person('owner'), id, true);
        const res = await call(change, everyone(id), { id, token: BOT_TOKEN });
        expect(res.status).toBe(200);
        expect(copiesOf(id)).toHaveLength(1);
      });

      // The owner takes the page back, or publishes another version of it, in the very moment the copy is made
      it.each([
        ['takes it back', (id: string) => call(unpublish, { viewer: viewer(person('owner'), true) }, { id })],
        ['publishes an earlier version', (id: string) => publishAs(person('owner'), id, true, 1)],
      ])('makes no copy when the owner %s at the same moment', async (_name, owner) => {
        const id = await makePage();
        await shareAs(id, 'link');
        await ask(id, PAGE_2);
        await publishAs(person('owner'), id, true);
        const step = fakePrisma.$transaction;
        jest.spyOn(fakePrisma, '$transaction').mockImplementationOnce(async (fn: unknown, options: unknown) => {
          expect((await owner(id)).status).toBe(200);
          return step(fn as never, options as never);
        });
        const res = await call(change, everyone(id), { id, token: BOT_TOKEN });
        expect(res).toMatchObject({ status: 409, body: { error: 'stale_version' } });
        expect(copiesOf(id)).toHaveLength(0);
        // Asking again once it is settled is judged afresh, as before
        expect((await call(change, everyone(id), { id, token: BOT_TOKEN })).status).toBe(404);
      });

      it('changes it in its own chat as before, whatever is published', async () => {
        const id = await makePage();
        await shareAs(id, 'link');
        const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, everyoneHere: true, content: PAGE_2 }, { id, token: BOT_TOKEN });
        expect(res.status).toBe(200);
        expect(res.body.artifact.version).toBe(2);
      });
    });

    it('does not tell a visitor what was asked for or who asked', async () => {
      const id = await published();
      const seen = await openAs(person('stranger'), id, false);
      expect(seen.body.version).toMatchObject({ summary: null, askedByName: null });
      const owner = await openAs(person('owner'), id, true);
      expect(owner.body.version.askedByName).not.toBeNull();
    });

    it('may be asked again, and the page can be published again afterwards', async () => {
      const id = await published();
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      await ask(id, PAGE_2);
      expect((await publishAs(person('owner'), id, true)).status).toBe(200);
      expect((await openByLink(id)).version).toBe(2);
    });

    it('takes back the addresses an older "Every change goes live" page handed out when it is shared another way', async () => {
      for (const next of ['public', 'chat']) {
        const id = await makePage();
        await shareAs(id, 'link');
        legacyLink(id);
        const kept = (await openAs(person('stranger'), id, false)).body.version.url as string;
        expect(await htmlOf(kept)).toBe(PAGE_1);
        expect((await shareAs(id, next)).status).toBe(200);
        if (next === 'chat') {
          expect((await shareAs(id, 'link')).status).toBe(200);
        }
        expect(db.files.has(kept.replace('https://files.example.test/', ''))).toBe(false);
        expect(db.artifacts.find((row) => row.id === id)?.followsLatest).toBe(false);
        // The owner still opens it, from the new address
        expect(await htmlOf((await openAs(person('owner'), id, true)).body.version.url)).toBe(PAGE_1);
      }
    });

    it('does not tell a visitor of an older "Every change goes live" page who asked for the latest change either', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      expect((await openAs(person('stranger'), id, false)).body.version).toMatchObject({ summary: null, askedByName: null });
    });

    it('takes back the addresses an older "Every change goes live" page handed out when its owner publishes', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      await ask(id, PAGE_2);
      legacyLink(id);
      const kept = (await openAs(person('stranger'), id, false)).body.version.url as string;
      expect(await htmlOf(kept)).toBe(PAGE_2);
      expect((await publishAs(person('owner'), id, true, 1)).status).toBe(200);
      expect(db.files.has(kept.replace('https://files.example.test/', ''))).toBe(false);
      expect(db.artifacts[0]).toMatchObject({ publishedVersion: 1, followsLatest: false });
      const seen = (await openAs(person('stranger'), id, false)).body.version;
      expect(seen.number).toBe(1);
      expect(await htmlOf(seen.url)).toBe(PAGE_1);
    });

    it('tells a visitor it is not there when Unpublish lands between reading the page and reading its version', async () => {
      const id = await published();
      const real = fakePrisma.artifactVersion.findUnique;
      const spy = jest.spyOn(fakePrisma.artifactVersion, 'findUnique').mockImplementation(async (args: unknown) => {
        const row = await real(args);
        // The owner unpublishes right after this read of the version
        db.artifacts[0].publishedVersion = null;
        return row;
      });
      const res = await openAs(person('stranger'), id, false);
      spy.mockRestore();
      expect(res.status).toBe(404);
    });

    it('tells a visitor, and a person in the chat, it is not there when "Just you" lands between reading the page and reading its version', async () => {
      const id = await published();
      for (const [who, inChat] of [[person('stranger'), false], [person('friend'), true]] as const) {
        db.artifacts[0].openScope = 'link';
        const real = fakePrisma.artifactVersion.findUnique;
        const spy = jest.spyOn(fakePrisma.artifactVersion, 'findUnique').mockImplementation(async (args: unknown) => {
          const row = await real(args);
          // The page becomes private right after this read of the version
          db.artifacts[0].openScope = 'me';
          return row;
        });
        const res = await openAs(who, id, inChat);
        spy.mockRestore();
        expect(res.status).toBe(404);
      }
    });

    it('ends "Every change goes live" for an older page', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      legacyLink(id);
      expect((await unpublishAs(person('owner'), id, true)).status).toBe(200);
      expect(db.artifacts[0].followsLatest).toBe(false);
      expect((await openAs(person('stranger'), id, false)).status).toBe(404);
    });

    it('does not unpublish a page that went "Just you" after the owner pressed the button', async () => {
      const id = await published();
      const real = fakePrisma.artifact.findUnique;
      let first = true;
      const spy = jest.spyOn(fakePrisma.artifact, 'findUnique').mockImplementation(async (args: unknown) => {
        const row = await real(args);
        // Another window makes it private right after this call read it
        if (first) {
          first = false;
          const read = { ...row };
          db.artifacts[0].openScope = 'me';
          return read;
        }
        return row;
      });
      const res = await unpublishAs(person('owner'), id, true);
      spy.mockRestore();
      expect(res.status).toBe(409);
      expect(db.artifacts[0].publishedVersion).toBe(1);
    });
  });

  describe('Version history remembers when each version was published', () => {
    it('says when a version last went live, and keeps it after another is published or the page is unpublished', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2);
      const first = db.versions.find((v) => v.artifactId === id && v.number === 1)!.publishedAt as Date;
      expect(first).toBeInstanceOf(Date);
      await publishAs(person('owner'), id, true);
      await call(unpublish, { viewer: viewer(person('owner'), true) }, { id });
      const list = await call(versions, { viewer: viewer(person('owner'), true) }, { id });
      expect(list.body.versions.map((v: { number: number; publishedAt: string | null }) => [v.number, v.publishedAt !== null])).toEqual([
        [2, true],
        [1, true],
      ]);
      expect(db.versions.find((v) => v.artifactId === id && v.number === 1)!.publishedAt).toEqual(first);
    });

    it('is empty for a version that was never published', async () => {
      const id = await makePage();
      await ask(id, PAGE_2);
      const list = await call(versions, { viewer: viewer(person('owner'), true) }, { id });
      expect(list.body.versions.every((v: { publishedAt: string | null }) => v.publishedAt === null)).toBe(true);
    });
  });

  describe('"Edited" in the window\'s header', () => {
    it('is the time of the last change: publishing and unpublishing are not edits', async () => {
      const id = await makePage();
      await shareAs(id, 'link');
      const edited = new Date('2026-12-08T09:40:00Z');
      db.artifacts[0].updatedAt = edited;
      await publishAs(person('owner'), id, true);
      expect(db.artifacts[0].updatedAt).toEqual(edited);
      await call(unpublish, { viewer: viewer(person('owner'), true) }, { id });
      expect(db.artifacts[0].updatedAt).toEqual(edited);
    });
  });

  describe('Restore keeps the title of the version', () => {
    const restoreAs = (id: string, number: number) => call(restore, { viewer: viewer(person('owner'), true), number }, { id });

    it('brings the title back with the version, as a new current version, and visitors keep seeing what was published', async () => {
      const id = await makePage('Summer meetup');
      await shareAs(id, 'link');
      await publishAs(person('owner'), id, true);
      await ask(id, PAGE_2, 'Summer meetup: who is coming');
      const list = await call(versions, { viewer: viewer(person('owner'), true) }, { id });
      expect(list.body.versions.map((v: { number: number; title: string }) => [v.number, v.title])).toEqual([
        [2, 'Summer meetup: who is coming'],
        [1, 'Summer meetup'],
      ]);
      const res = await restoreAs(id, 1);
      expect(res.status).toBe(200);
      expect(res.body.artifact).toMatchObject({ title: 'Summer meetup', version: 3 });
      expect(res.body.version).toMatchObject({ number: 3, title: 'Summer meetup' });
      expect(db.artifacts[0].title).toBe('Summer meetup');
      // Nothing changes for visitors until the owner publishes
      expect((await openAs(person('stranger'), id, false)).body).toMatchObject({ version: { number: 1 }, artifact: { title: 'Summer meetup', version: 1 } });
      expect(db.artifacts[0]).toMatchObject({ publishedVersion: 1 });
    });

    it('leaves the title as it is for a version from before titles were kept', async () => {
      const id = await makePage('Summer meetup');
      await ask(id, PAGE_2, 'Summer meetup: who is coming');
      db.versions.find((v) => v.artifactId === id && v.number === 1)!.title = null;
      const res = await restoreAs(id, 1);
      expect(res.body.artifact.title).toBe('Summer meetup: who is coming');
    });

    it('is not offered for the version that is current already', async () => {
      const id = await makePage();
      expect(await restoreAs(id, 1)).toMatchObject({ status: 409, body: { error: 'already_latest' } });
    });
  });

  describe('a page its owner took back, for someone who had opened it', () => {
    const key = process.env.ENCRYPTION_KEY;
    beforeAll(() => {
      process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
    });
    afterAll(() => {
      if (key === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = key;
    });

    const openWith = (who: Who, id: string, inChat: boolean, seen?: string) => call(open, { viewer: viewer(who, inChat), ...(seen ? { seen } : {}) }, { id });
    const unpublishIt = (id: string) => call(unpublish, { viewer: viewer(person('owner'), true) }, { id });
    const takenBack = (id: string, body: unknown) => call(takenBackRoute, body, { id, token: null });

    async function published() {
      const id = await makePage();
      await shareAs(id, 'link');
      await publishAs(person('owner'), id, true);
      return id;
    }

    it('gives a proof to someone who opens it by its link, and to nobody who opens it as its owner or from its chat', async () => {
      const id = await published();
      expect((await openWith(person('stranger'), id, false)).body.seen).toEqual(expect.any(String));
      expect((await openWith(guest, id, false)).body.seen).toEqual(expect.any(String));
      expect((await openWith(person('owner'), id, true)).body.seen).toBeUndefined();
      expect((await openWith(person('friend'), id, true)).body.seen).toBeUndefined();
    });

    it('says it was taken back only with that proof, and the usual not found without it or with another page’s', async () => {
      const id = await published();
      const other = await published();
      const seen = (await openWith(person('stranger'), id, false)).body.seen as string;
      const theirs = (await openWith(person('stranger'), other, false)).body.seen as string;
      await unpublishIt(id);

      expect(await openWith(person('stranger'), id, false, seen)).toMatchObject({ status: 404, body: { error: 'unpublished' } });
      for (const wrong of [undefined, theirs, `${seen.slice(0, -1)}${seen.endsWith('A') ? 'B' : 'A'}`, 'x']) {
        expect(await openWith(person('stranger'), id, false, wrong)).toMatchObject({ status: 404, body: { error: 'not_found' } });
      }
      // The owner still opens it, and publishing again opens it as before
      expect((await openWith(person('owner'), id, true, seen)).status).toBe(200);
      await publishAs(person('owner'), id, true);
      expect((await openWith(person('stranger'), id, false, seen)).status).toBe(200);
    });

    it('says nothing new once it is no longer shared by link, proof or not', async () => {
      const id = await published();
      const seen = (await openWith(person('stranger'), id, false)).body.seen as string;
      expect(await shareAs(id, 'chat')).toMatchObject({ status: 200 });
      expect(await openWith(person('stranger'), id, false, seen)).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect((await takenBack(id, { seen })).body).toEqual({ takenBack: false });
    });

    it('answers the shared page yes only with the proof, and only while it is taken back', async () => {
      const id = await published();
      const seen = (await openWith(guest, id, false)).body.seen as string;
      expect((await takenBack(id, { seen })).body).toEqual({ takenBack: false });
      await unpublishIt(id);
      expect((await takenBack(id, { seen })).body).toEqual({ takenBack: true });
      for (const body of [{}, { seen: 'x' }, { seen: 7 }, null, { seen, padding: 'y'.repeat(600) }]) {
        expect((await takenBack(id, body)).body).toEqual({ takenBack: false });
      }
      expect((await takenBack('00000000-0000-4000-8000-000000000000', { seen })).body).toEqual({ takenBack: false });
    });

    it('stops reading a body that is too long even when it states no length', async () => {
      const id = await published();
      const seen = (await openWith(guest, id, false)).body.seen as string;
      await unpublishIt(id);
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new TextEncoder().encode(pulled === 1 ? JSON.stringify({ seen }) : ' '.repeat(400)));
          if (pulled > 50) controller.close();
        },
      });
      const request = new NextRequest(`https://orbit.test/api/artifacts/${id}/taken-back`, { method: 'POST', body, duplex: 'half' } as never);
      expect(request.headers.get('content-length')).toBeNull();
      const response = await takenBackRoute(request, { params: Promise.resolve({ id }) });
      expect(await response.json()).toEqual({ takenBack: false });
      expect(pulled).toBeLessThan(10);
    });
  });
});
