import { NextRequest } from 'next/server';
import { POST as make } from '@/app/api/artifacts/route';
import { POST as mine } from '@/app/api/artifacts/mine/route';
import { POST as inChat } from '@/app/api/artifacts/in-chat/route';
import { POST as change } from '@/app/api/artifacts/[id]/change/route';
import { POST as read } from '@/app/api/artifacts/[id]/read/route';
import { POST as open } from '@/app/api/artifacts/[id]/open/route';
import { POST as versions } from '@/app/api/artifacts/[id]/versions/route';
import { POST as code } from '@/app/api/artifacts/[id]/versions/[number]/route';
import { PUT as share } from '@/app/api/artifacts/[id]/share/route';
import { POST as restore } from '@/app/api/artifacts/[id]/restore/route';
import { POST as copy } from '@/app/api/artifacts/[id]/copy/route';
import { DELETE as remove } from '@/app/api/artifacts/[id]/route';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy } from '@/lib/bot-privacy';
import { openArtifact, openByLink, pruneExpired, resetPruneClock } from '@/lib/artifact-service';
import { addBot, addUser, db, fakeFiles, fakePrisma, legacyLink } from '../../helpers/artifacts-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/artifacts-db').fakePrisma }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../../helpers/artifacts-db').fakeFiles }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({ loadBotPrivacy: jest.fn() }));

const BOT_TOKEN = 'test-bot-token';
const ADMIN_TOKEN = 'test-admin-token';
const NEARBY = { kind: 'nearby', ref: 'bubble-1' };
const DM = { kind: 'dm', ref: '!room:chat.example' };
const APP = '<html><body><h1>Quests</h1><button class="big">Done</button></body></html>';

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(handler: unknown, body: unknown, options: { id?: string; number?: string; token?: string | null; method?: string } = {}) {
  const token = options.token === undefined ? BOT_TOKEN : options.token;
  const request = new NextRequest('http://localhost:3333/api/artifacts', {
    method: options.method ?? 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id: options.id ?? '', number: options.number ?? '' }) });
  return { status: response.status, body: await response.json() };
}

const asGame = { token: ADMIN_TOKEN };
const person = (id: string) => ({ signedIn: true, identifier: `uuid-${id}`, name: id });
const guest = { signedIn: false, name: 'Visitor' };
type Who = ReturnType<typeof person> | typeof guest;
/** The game's word about a person: in a chat or not, and which chat (none by default is the bubble the artifacts are made in). */
const viewer = (who: Who, inChat = true, chat: object | null = NEARBY) => ({ person: who, inChat, ...(chat ? { chat } : {}) });

async function makeApp(who: ReturnType<typeof person> | typeof guest = person('owner'), chat: object = NEARBY, extra: object = {}) {
  const res = await call(make, { botId: 'bot1', person: who, chat, title: 'Quests board', kind: 'app', content: APP, ...extra });
  expect(res.status).toBe(200);
  return res.body;
}

const bucketKeys = () => [...db.files.keys()];

describe('artifacts', () => {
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
    (checkBotAccess as jest.Mock).mockReset().mockResolvedValue({ allowed: true, code: 'allowed', reason: null });
    (loadBotPrivacy as jest.Mock).mockReset().mockResolvedValue({ universeHides: false, choice: 'follow', hidden: false });
  });

  describe('who may call', () => {
    it('refuses a call without a token, or with a wrong one', async () => {
      expect((await call(make, {}, { token: null })).status).toBe(401);
      expect((await call(make, {}, { token: 'nope' })).status).toBe(401);
      expect((await call(open, {}, { token: null, id: 'x' })).status).toBe(401);
    });

    it('keeps the game routes for the admin token, and lets the bot server use either of its own', async () => {
      const made = await makeApp();
      const body = { viewer: viewer(person('owner')) };
      expect((await call(open, body, { id: made.artifact.id, token: BOT_TOKEN })).status).toBe(401);
      expect((await call(open, body, { id: made.artifact.id, ...asGame })).status).toBe(200);
      expect((await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'page', content: '<p>x</p>' }, { token: ADMIN_TOKEN })).status).toBe(200);
    });

    it('answers 400 for a body that is not what the route takes', async () => {
      expect((await call(make, 'not json')).status).toBe(400);
      expect((await call(make, { botId: 'bot1' })).status).toBe(400);
      expect((await call(make, { botId: 'bot1', person: { signedIn: true }, chat: NEARBY, title: 'T', kind: 'app', content: 'x' })).status).toBe(400);
      expect((await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'exe', content: 'x' })).status).toBe(400);
    });
  });

  describe('make', () => {
    it('keeps the artifact under the person who asked, with the bot as its maker and version 1 in the bucket', async () => {
      const made = await makeApp();
      expect(made.artifact).toMatchObject({ title: 'Quests board', kind: 'app', makerBotId: 'bot1', makerName: 'Scout', owner: { name: 'Owner' }, version: 1, openScope: 'chat', changeScope: 'owner', chatKind: 'nearby', expiresAt: null });
      expect(made.version).toMatchObject({ number: 1, summary: 'First version', askedByName: 'owner', sizeBytes: Buffer.byteLength(APP) });
      expect(made.hidden).toBe(false);
      expect(db.files.get(bucketKeys()[0])).toBe(APP);
      // A bot is never told where the file is served from; only the game's open route says
      expect(made.version).not.toHaveProperty('url');
      expect(db.artifacts[0].ownerId).toBe('owner');
    });

    it('lists it under the person who asked, and not under anyone else', async () => {
      await makeApp();
      const own = await call(mine, { person: person('owner') }, asGame);
      expect(own.body.artifacts.map((a: { title: string }) => a.title)).toEqual(['Quests board']);
      expect((await call(mine, { person: person('friend') }, asGame)).body.artifacts).toEqual([]);
      expect((await call(mine, { person: guest }, asGame)).body.artifacts).toEqual([]);
    });

    it('keeps what a guest asked for for a day, with nobody as owner', async () => {
      const made = await makeApp(guest);
      expect(made.artifact.owner).toBeNull();
      expect(made.artifact.changeScope).toBe('openers');
      const left = new Date(made.artifact.expiresAt).getTime() - Date.now();
      expect(left).toBeGreaterThan(23 * 3600 * 1000);
      expect(left).toBeLessThanOrEqual(24 * 3600 * 1000);
      expect(db.artifacts[0].ownerId).toBeNull();
    });

    it('treats a guest account as a guest even when the caller says signed in', async () => {
      addUser('visitor', { isGuest: true });
      const made = await makeApp({ signedIn: true, identifier: 'uuid-visitor', name: 'Visitor' } as never);
      expect(made.artifact.owner).toBeNull();
    });

    it('asks the same access rules as the bot access route: nearby chat for a nearby chat, direct message for a direct one', async () => {
      await makeApp(person('owner'), NEARBY);
      await makeApp(person('owner'), DM);
      expect((checkBotAccess as jest.Mock).mock.calls.map(([call]) => call.action)).toEqual(['chat', 'dm']);
    });

    it('refuses someone the bot does not allow, and stores nothing', async () => {
      (checkBotAccess as jest.Mock).mockResolvedValue({ allowed: false, code: 'not_allowed', reason: "Scout's owner limits who can chat with it." });
      const res = await call(make, { botId: 'bot1', person: person('stranger'), chat: NEARBY, title: 'T', kind: 'app', content: APP });
      expect(res).toMatchObject({ status: 403, body: { error: 'not_allowed', message: "Scout's owner limits who can chat with it." } });
      expect(db.artifacts).toHaveLength(0);
      expect(bucketKeys()).toHaveLength(0);
    });

    it('answers 404 for a bot that is not there', async () => {
      (checkBotAccess as jest.Mock).mockResolvedValue(null);
      expect((await call(make, { botId: 'gone', person: person('owner'), chat: NEARBY, title: 'T', kind: 'app', content: APP })).status).toBe(404);
    });

    it('tells the bot server when the bot hides its chats, so the text stays out of PostHog and Sentry', async () => {
      (loadBotPrivacy as jest.Mock).mockResolvedValue({ universeHides: true, choice: 'follow', hidden: true });
      const made = await makeApp();
      expect(made.hidden).toBe(true);
      const read1 = await call(read, { botId: 'bot1', person: person('owner'), chat: NEARBY }, { id: made.artifact.id });
      expect(read1.body.hidden).toBe(true);
    });

    it('refuses a blank title, a blank file and a file over the cap', async () => {
      expect((await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: '   ', kind: 'app', content: APP })).body.error).toBe('title_required');
      expect((await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'app', content: ' ' })).body.error).toBe('empty_content');
      // 2 MB until a super admin changes it (#666)
      const big = await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'app', content: 'a'.repeat(2 * 1024 * 1024 + 1) });
      expect(big).toMatchObject({ status: 413, body: { error: 'too_large', message: 'An artifact can hold up to 2 MB.' } });
      expect(db.artifacts).toHaveLength(0);
      expect(bucketKeys()).toHaveLength(0);
    });

    it('follows the size a super admin set', async () => {
      db.settings.set('bot-limits', { artifacts: { size: 0.5 } });
      const big = await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'app', content: 'a'.repeat(512 * 1024 + 1) });
      expect(big).toMatchObject({ status: 413, body: { error: 'too_large', message: 'An artifact can hold up to 512 KB.' } });
      db.settings.set('bot-limits', { artifacts: { size: 10 } });
      const fits = await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'app', content: 'a'.repeat(5 * 1024 * 1024) });
      expect(fits.status).toBe(200);
    });

    it('leaves no file behind when the database fails', async () => {
      const original = db.artifacts.push;
      db.artifacts.push = () => {
        throw new Error('database is down');
      };
      const res = await call(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'T', kind: 'app', content: APP });
      db.artifacts.push = original;
      expect(res.status).toBe(500);
      expect(bucketKeys()).toHaveLength(0);
    });
  });

  describe('the size of one request (Orbit #669 review)', () => {
    /** Four times the size of one version, at the smallest size a super admin can set (0.1 MB). */
    const ROOM = Math.round(0.1 * 1024 * 1024) * 4;
    const tooLargeAnswer = { status: 413, body: { error: 'too_large', message: 'An artifact can hold up to 102 KB.' } };

    it('lets a change name the whole of a full-size file, old and new', async () => {
      db.settings.set('bot-limits', { artifacts: { size: 0.5 } });
      const full = 'a'.repeat(512 * 1024);
      const made = await makeApp(person('owner'), NEARBY, { content: full });
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, edits: [{ old: full, new: 'b'.repeat(512 * 1024) }] }, { id: made.artifact.id });
      expect(res.status).toBe(200);
      expect(res.body.artifact.version).toBe(2);
    });

    it('turns away a body over four times the size before reading it as JSON', async () => {
      db.settings.set('bot-limits', { artifacts: { size: 0.1 } });
      // Not JSON either way: the size answers first when it is over, the parser when it is not
      expect(await call(make, 'x'.repeat(ROOM + 1))).toMatchObject(tooLargeAnswer);
      expect((await call(make, 'x'.repeat(ROOM))).status).toBe(400);
      expect(db.artifacts).toHaveLength(0);
    });

    it('believes a length the caller states, and stops a body that runs past it', async () => {
      db.settings.set('bot-limits', { artifacts: { size: 0.1 } });
      const stated = new NextRequest('http://localhost:3333/api/artifacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(ROOM + 1), Authorization: `Bearer ${BOT_TOKEN}` },
        body: '{}',
      });
      const first = await (make as Handler)(stated, { params: Promise.resolve({}) });
      expect({ status: first.status, body: await first.json() }).toMatchObject(tooLargeAnswer);
      let cancelled = false;
      const endless = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024).fill(120)),
        cancel: () => {
          cancelled = true;
        },
      });
      const streamed = new NextRequest('http://localhost:3333/api/artifacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BOT_TOKEN}` },
        body: endless,
        duplex: 'half',
      } as ConstructorParameters<typeof NextRequest>[1]);
      const second = await (make as Handler)(streamed, { params: Promise.resolve({}) });
      expect({ status: second.status, body: await second.json() }).toMatchObject(tooLargeAnswer);
      expect(cancelled).toBe(true);
    });
  });

  describe('addresses with no id, as a built app calls them', () => {
    const built = (handler: unknown, body: object) =>
      (handler as (request: NextRequest, context: { params: undefined }) => Promise<Response>)(
        new NextRequest('http://localhost:3333/api/artifacts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
          body: JSON.stringify(body),
        }),
        { params: undefined },
      );

    it('saves a new page', async () => {
      const response = await built(make, { botId: 'bot1', person: person('owner'), chat: NEARBY, title: 'Quests board', kind: 'page', content: APP });
      expect(response.status).toBe(200);
      expect(db.artifacts).toHaveLength(1);
    });

    it('lists what a person made', async () => {
      await makeApp();
      const response = await built(mine, { person: person('owner') });
      expect(response.status).toBe(200);
    });
  });

  describe('change', () => {
    it('applies small edits as a new version and keeps the old one', async () => {
      const made = await makeApp();
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, baseVersion: 1, edits: [{ old: 'class="big"', new: 'class="huge"' }], summary: 'Bigger buttons' }, { id: made.artifact.id });
      expect(res.status).toBe(200);
      expect(res.body.artifact.version).toBe(2);
      expect(res.body.version).toMatchObject({ number: 2, summary: 'Bigger buttons', askedByName: 'owner' });
      expect(res.body.version).not.toHaveProperty('url');
      const list = await call(versions, { viewer: viewer(person('owner')) }, { id: made.artifact.id, ...asGame });
      expect(list.body.versions.map((v: { number: number }) => v.number)).toEqual([2, 1]);
      const v1 = await call(code, { viewer: viewer(person('owner')) }, { id: made.artifact.id, number: '1', ...asGame });
      const v2 = await call(code, { viewer: viewer(person('owner')) }, { id: made.artifact.id, number: '2', ...asGame });
      expect(v1.body.content).toBe(APP);
      expect(v2.body.content).toBe(APP.replace('class="big"', 'class="huge"'));
    });

    it('takes the whole new file instead of edits, and a new title', async () => {
      const made = await makeApp();
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>new</p>', title: 'Renamed' }, { id: made.artifact.id });
      expect(res.body.artifact).toMatchObject({ version: 2, title: 'Renamed' });
      expect(db.files.get(db.versions[1].fileKey)).toBe('<p>new</p>');
    });

    it('wants edits or the file, never both and never neither', async () => {
      const made = await makeApp();
      const both = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: 'x', edits: [{ old: 'a', new: 'b' }] }, { id: made.artifact.id });
      const neither = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY }, { id: made.artifact.id });
      expect(both.body.error).toBe('edits_or_content');
      expect(neither.body.error).toBe('edits_or_content');
    });

    it('changes nothing when an edit finds nothing or finds its text twice', async () => {
      const made = await makeApp(person('owner'), NEARBY, { content: '<b>a</b><b>a</b>' });
      const missing = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, edits: [{ old: 'zzz', new: 'y' }] }, { id: made.artifact.id });
      const twice = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, edits: [{ old: '<b>a</b>', new: 'y' }] }, { id: made.artifact.id });
      expect(missing).toMatchObject({ status: 422, body: { error: 'edit_not_found' } });
      expect(twice).toMatchObject({ status: 422, body: { error: 'edit_ambiguous' } });
      expect(db.artifacts[0].latestVersion).toBe(1);
      expect(bucketKeys()).toHaveLength(1);
    });

    it('refuses a change made on a version that is no longer the latest', async () => {
      const made = await makeApp();
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id: made.artifact.id });
      const stale = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, baseVersion: 1, content: '<p>3</p>' }, { id: made.artifact.id });
      expect(stale).toMatchObject({ status: 409, body: { error: 'stale_version' } });
      expect(db.artifacts[0].latestVersion).toBe(2);
      expect(bucketKeys()).toHaveLength(2);
    });

    it('lets only one of two changes made on the same version win, and leaves no file for the other', async () => {
      const made = await makeApp();
      const body = (content: string) => ({ botId: 'bot1', person: person('owner'), chat: NEARBY, baseVersion: 1, content });
      const results = await Promise.all([
        call(change, body('<p>a</p>'), { id: made.artifact.id }),
        call(change, body('<p>b</p>'), { id: made.artifact.id }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(db.artifacts[0].latestVersion).toBe(2);
      expect(bucketKeys()).toHaveLength(2);
    });

    it('keeps the owner as the only one who can ask for a change until they allow everyone who can open it', async () => {
      const made = await makeApp();
      const asFriend = { botId: 'bot1', person: person('friend'), chat: NEARBY, content: '<p>x</p>' };
      expect(await call(change, asFriend, { id: made.artifact.id })).toMatchObject({ status: 403, body: { error: 'change_not_allowed' } });
      await call(share, { viewer: viewer(person('owner')), changeScope: 'openers' }, { id: made.artifact.id, method: 'PUT', ...asGame });
      const allowed = await call(change, asFriend, { id: made.artifact.id });
      expect(allowed.status).toBe(200);
      expect(allowed.body.version.askedByName).toBe('friend');
      expect(db.versions[1].askedById).toBe('friend');
    });

    it('does not let anyone but the owner change it from another chat, even with the link and the right', async () => {
      const made = await makeApp();
      await call(share, { viewer: viewer(person('owner')), openScope: 'link', changeScope: 'openers' }, { id: made.artifact.id, method: 'PUT', ...asGame });
      const elsewhere = await call(change, { botId: 'bot1', person: person('friend'), chat: { kind: 'nearby', ref: 'other-bubble' }, content: '<p>x</p>' }, { id: made.artifact.id });
      // Not in the chat it was made in and not the owner: as if it were not there
      expect(elsewhere).toMatchObject({ status: 404, body: { error: 'not_found' } });
      const ownerElsewhere = await call(change, { botId: 'bot1', person: person('owner'), chat: DM, content: '<p>x</p>' }, { id: made.artifact.id });
      expect(ownerElsewhere.status).toBe(200);
    });

    it('lets the owner change what they made in a direct message from the nearby chat', async () => {
      const made = await makeApp(person('owner'), DM, { title: 'Direct' });
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>x</p>' }, { id: made.artifact.id });
      expect(res.status).toBe(200);
      expect(db.versions.filter((v) => v.artifactId === made.artifact.id)).toHaveLength(2);
    });

    it('answers 404 to someone who may not even open it', async () => {
      const made = await makeApp();
      const res = await call(change, { botId: 'bot1', person: person('stranger'), chat: { kind: 'nearby', ref: 'other-bubble' }, content: '<p>x</p>' }, { id: made.artifact.id });
      expect(res.status).toBe(404);
    });

    it('lets anyone in the chat change what a guest asked for, and keeps it a day from the last change', async () => {
      const made = await makeApp(guest);
      const res = await call(change, { botId: 'bot1', person: person('friend'), chat: NEARBY, content: '<p>x</p>' }, { id: made.artifact.id });
      expect(res.status).toBe(200);
      expect(res.body.artifact.owner).toBeNull();
      expect(new Date(res.body.artifact.expiresAt).getTime()).toBeGreaterThanOrEqual(new Date(made.artifact.expiresAt).getTime());
    });

    it('keeps every version until a super admin sets a number, then stops there', async () => {
      const made = await makeApp();
      db.artifacts[0].latestVersion = 5000;
      db.versions[0].number = 5000;
      expect((await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>x</p>' }, { id: made.artifact.id })).status).toBe(200);
      db.settings.set('bot-limits', { artifacts: { versions: 200 } });
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>y</p>' }, { id: made.artifact.id });
      expect(res).toMatchObject({ status: 409, body: { error: 'too_many_versions' } });
    });

    it('leaves no file behind when the version cannot be saved', async () => {
      const made = await makeApp();
      db.failNextVersionCreate = true;
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>x</p>' }, { id: made.artifact.id });
      expect(res.status).toBe(500);
      expect(bucketKeys()).toHaveLength(1);
    });
  });

  describe('when something fails after the save', () => {
    it('keeps the file of a version that is already saved', async () => {
      const made = await makeApp();
      const readAgain = fakePrisma.artifact.findUnique;
      // The change reads the artifact once before it saves and once after; only the second read fails
      const spy = jest.spyOn(fakePrisma.artifact, 'findUnique').mockImplementationOnce(readAgain).mockRejectedValueOnce(new Error('read back failed'));
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const res = await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id: made.artifact.id });
      spy.mockRestore();
      expect(res.status).toBe(500);
      const saved = db.versions.find((v) => v.artifactId === made.artifact.id && v.number === 2);
      expect(saved).toBeDefined();
      expect(bucketKeys()).toContain(saved!.fileKey);
    });
  });

  describe('in this chat', () => {
    it('lists what was made in the chat, the most recently changed first, for people who may open it', async () => {
      const first = await makeApp(person('owner'), NEARBY, { title: 'First' });
      const second = await makeApp(person('owner'), NEARBY, { title: 'Second' });
      await makeApp(person('owner'), DM, { title: 'Elsewhere' });
      db.artifacts.find((a) => a.id === first.artifact.id)!.updatedAt = new Date(Date.now() + 5000);
      const res = await call(inChat, { botId: 'bot1', person: person('friend'), chat: NEARBY });
      expect(res.status).toBe(200);
      expect(res.body.artifacts.map((a: { title: string }) => a.title)).toEqual(['First', 'Second']);
      expect(res.body.artifacts[1].id).toBe(second.artifact.id);
      expect(res.body.hidden).toBe(false);
    });

    it("also lists the asking person's own artifacts from their other chats, in both directions, and only theirs", async () => {
      const OTHER_BUBBLE = { kind: 'nearby', ref: 'bubble-2' };
      const FRIEND_DM = { kind: 'dm', ref: '!friend:chat.example' };
      await makeApp(person('owner'), NEARBY, { title: 'Bubble' });
      await makeApp(person('owner'), DM, { title: 'Direct' });
      await makeApp(person('friend'), OTHER_BUBBLE, { title: 'Friends' });
      const titles = async (who: Who, chat: object) => (await call(inChat, { botId: 'bot1', person: who, chat })).body.artifacts.map((a: { title: string }) => a.title).sort();
      expect(await titles(person('owner'), DM)).toEqual(['Bubble', 'Direct']);
      expect(await titles(person('owner'), NEARBY)).toEqual(['Bubble', 'Direct']);
      // Someone else in the bubble gets the bubble's and their own, and never the owner's direct message
      expect(await titles(person('friend'), NEARBY)).toEqual(['Bubble', 'Friends']);
      expect(await titles(person('friend'), FRIEND_DM)).toEqual(['Friends']);
      // A guest has no account, so nothing from elsewhere
      expect(await titles(guest, OTHER_BUBBLE)).toEqual(['Friends']);
    });

    it("keeps this chat's artifacts in the list when the person has many more elsewhere", async () => {
      const here = await makeApp(person('owner'), NEARBY, { title: 'Here' });
      for (let i = 0; i < 25; i++) await makeApp(person('owner'), DM, { title: `Elsewhere ${i}` });
      db.artifacts.find((a) => a.id === here.artifact.id)!.updatedAt = new Date(Date.now() - 60000);
      const res = await call(inChat, { botId: 'bot1', person: person('owner'), chat: NEARBY });
      expect(res.body.artifacts).toHaveLength(20);
      expect(res.body.artifacts[0].id).toBe(here.artifact.id);
    });

    it('leaves out what a guest asked for once its day is over', async () => {
      await makeApp(guest);
      db.artifacts[0].expiresAt = new Date(Date.now() - 1000);
      expect((await call(inChat, { botId: 'bot1', person: guest, chat: NEARBY })).body.artifacts).toEqual([]);
    });

    it("keeps this chat's live artifacts in the list when a guest's expired ones are newer and not yet pruned", async () => {
      const live = await makeApp(guest, NEARBY, { title: 'Live' });
      const liveRow = db.artifacts.find((a) => a.id === live.artifact.id)!;
      liveRow.updatedAt = new Date(Date.now() - 60000);
      // The first call prunes; the expired ones below arrive after it, so they are still there for the next call
      await call(inChat, { botId: 'bot1', person: guest, chat: NEARBY });
      for (let i = 0; i < 25; i++) db.artifacts.push({ ...liveRow, id: `gone-${i}`, title: `Gone ${i}`, updatedAt: new Date(), expiresAt: new Date(Date.now() - 1000) });
      const res = await call(inChat, { botId: 'bot1', person: guest, chat: NEARBY });
      expect(res.body.artifacts.map((a: { title: string }) => a.title)).toEqual(['Live']);
    });

    it("keeps the person's artifacts from other chats in the list when their newer copies, which are in no chat, would fill it", async () => {
      const elsewhere = await makeApp(person('owner'), DM, { title: 'Elsewhere' });
      const row = db.artifacts.find((a) => a.id === elsewhere.artifact.id)!;
      row.updatedAt = new Date(Date.now() - 60000);
      for (let i = 0; i < 25; i++) db.artifacts.push({ ...row, id: `copy-${i}`, title: `Copy ${i}`, chatKind: null, chatRef: null, updatedAt: new Date() });
      const res = await call(inChat, { botId: 'bot1', person: person('owner'), chat: NEARBY });
      expect(res.body.artifacts.map((a: { title: string }) => a.title)).toEqual(['Elsewhere']);
    });

    it('goes through the same bot access check as the other bot calls', async () => {
      (checkBotAccess as jest.Mock).mockResolvedValue({ allowed: false, code: 'not_allowed', reason: 'No.' });
      expect((await call(inChat, { botId: 'bot1', person: person('friend'), chat: NEARBY })).status).toBe(403);
    });
  });

  describe('read', () => {
    it('gives the bot the latest file, or the version asked for', async () => {
      const made = await makeApp();
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id: made.artifact.id });
      const latest = await call(read, { botId: 'bot1', person: person('owner'), chat: NEARBY }, { id: made.artifact.id });
      const first = await call(read, { botId: 'bot1', person: person('owner'), chat: NEARBY, version: 1 }, { id: made.artifact.id });
      expect(latest.body).toMatchObject({ content: '<p>2</p>', version: { number: 2 } });
      expect(first.body).toMatchObject({ content: APP, version: { number: 1 } });
      expect(first.body.version).not.toHaveProperty('url');
      expect((await call(read, { botId: 'bot1', person: person('owner'), chat: NEARBY, version: 9 }, { id: made.artifact.id })).body.error).toBe('version_not_found');
    });

    it('turns down a version number the database could not hold, instead of failing there', async () => {
      const made = await makeApp();
      const tooBig = await call(read, { botId: 'bot1', person: person('owner'), chat: NEARBY, version: 2147483648 }, { id: made.artifact.id });
      expect(tooBig.status).toBe(400);
      const fromAddress = await call(code, { viewer: viewer(person('owner')) }, { ...asGame, id: made.artifact.id, number: '2147483648' });
      expect(fromAddress).toMatchObject({ status: 404, body: { error: 'version_not_found' } });
    });

    it('does not read it out to a bot in a chat whose people may not open it', async () => {
      const made = await makeApp();
      const res = await call(read, { botId: 'bot1', person: person('stranger'), chat: { kind: 'nearby', ref: 'elsewhere' } }, { id: made.artifact.id });
      expect(res.status).toBe(404);
    });
  });

  describe('open', () => {
    it('opens for the owner with everything they may do', async () => {
      const made = await makeApp();
      const res = await call(open, { viewer: viewer(person('owner'), false) }, { id: made.artifact.id, ...asGame });
      expect(res.body.you).toEqual({ owner: true, change: true, manage: true, copy: true, inChat: false });
      expect(res.body.version.number).toBe(1);
    });

    it('opens for people in the chat, who can look but not change or share', async () => {
      const made = await makeApp();
      const res = await call(open, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
      expect(res.status).toBe(200);
      expect(res.body.you).toEqual({ owner: false, change: false, manage: false, copy: true, inChat: true });
    });

    it('opens for a guest who is in the chat, who cannot make a copy', async () => {
      const made = await makeApp();
      const res = await call(open, { viewer: viewer(guest) }, { id: made.artifact.id, ...asGame });
      expect(res.body.you).toMatchObject({ owner: false, copy: false });
    });

    it('does not open for someone outside the chat, until the owner shares the link', async () => {
      const made = await makeApp();
      const closed = await call(open, { viewer: viewer(person('stranger'), false) }, { id: made.artifact.id, ...asGame });
      expect(closed.status).toBe(404);
      await call(share, { viewer: viewer(person('owner')), openScope: 'link' }, { id: made.artifact.id, method: 'PUT', ...asGame });
      legacyLink(made.artifact.id);
      const opened = await call(open, { viewer: viewer(person('stranger'), false) }, { id: made.artifact.id, ...asGame });
      expect(opened.status).toBe(200);
      await call(share, { viewer: viewer(person('owner')), openScope: 'chat' }, { id: made.artifact.id, method: 'PUT', ...asGame });
      expect((await call(open, { viewer: viewer(person('stranger'), false) }, { id: made.artifact.id, ...asGame })).status).toBe(404);
    });

    it('does not give the file address or the versions to someone who cannot open it', async () => {
      const made = await makeApp();
      const outside = { viewer: viewer(person('stranger'), false) };
      expect((await call(versions, outside, { id: made.artifact.id, ...asGame })).status).toBe(404);
      expect((await call(code, outside, { id: made.artifact.id, number: '1', ...asGame })).status).toBe(404);
    });

    it('opens an older version when asked, and 404s for one that is not there', async () => {
      const made = await makeApp();
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id: made.artifact.id });
      const old = await call(open, { viewer: viewer(person('owner')), version: 1 }, { id: made.artifact.id, ...asGame });
      expect(old.body.version.number).toBe(1);
      expect(old.body.artifact.version).toBe(2);
      expect((await call(open, { viewer: viewer(person('owner')), version: 7 }, { id: made.artifact.id, ...asGame })).status).toBe(404);
      expect((await call(code, { viewer: viewer(person('owner')) }, { id: made.artifact.id, number: 'abc', ...asGame })).status).toBe(404);
    });

    it('answers 404 for an id that is not there, and for a guest artifact once its day is over', async () => {
      expect((await call(open, { viewer: viewer(person('owner')) }, { id: 'missing', ...asGame })).status).toBe(404);
      const made = await makeApp(guest);
      db.artifacts[0].expiresAt = new Date(Date.now() - 1000);
      expect((await call(open, { viewer: viewer(guest) }, { id: made.artifact.id, ...asGame })).status).toBe(404);
    });
  });

  describe('who can reach an artifact (nothing leaks between people, chats or bots)', () => {
    const OTHER_BUBBLE = { kind: 'nearby', ref: 'bubble-2' };
    const opening = (id: string, who: Who, inChat: boolean, chat: object | null) => call(open, { viewer: viewer(who, inChat, chat) }, { id, ...asGame });
    // These tests are about who can open an artifact shared by link, as links worked before Publish had a first step: they show the latest
    const sharing = async (id: string, body: object) => {
      const res = await call(share, { viewer: viewer(person('owner'), false, null), ...body }, { id, method: 'PUT', ...asGame });
      if ((body as { openScope?: string }).openScope === 'link' && res.status === 200) legacyLink(id);
      return res;
    };

    it('opens for the owner from anywhere, with or without the game vouching for a chat', async () => {
      const made = await makeApp();
      expect((await opening(made.artifact.id, person('owner'), false, null)).status).toBe(200);
      expect((await opening(made.artifact.id, person('owner'), true, OTHER_BUBBLE)).status).toBe(200);
    });

    it('tells the owner whether they are in the chat it was made in right now, only for that chat', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      expect((await opening(id, person('owner'), true, NEARBY)).body.you.inChat).toBe(true);
      expect((await opening(id, person('owner'), true, OTHER_BUBBLE)).body.you.inChat).toBe(false);
      expect((await opening(id, person('owner'), false, NEARBY)).body.you.inChat).toBe(false);
      expect((await opening(id, person('owner'), false, null)).body.you.inChat).toBe(false);
    });

    it('opens for a person who is in the chat it was made in, and for nobody who is only in another chat', async () => {
      const made = await makeApp();
      expect((await opening(made.artifact.id, person('friend'), true, NEARBY)).status).toBe(200);
      expect((await opening(made.artifact.id, person('stranger'), true, OTHER_BUBBLE)).status).toBe(404);
    });

    it('does not take "in a chat" for "in this chat": the chat the game names has to be the one it was made in', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      // Another bubble; the bubble name but another kind of chat; no chat named at all; named but not vouched for
      expect((await opening(id, person('stranger'), true, OTHER_BUBBLE)).status).toBe(404);
      expect((await opening(id, person('stranger'), true, { kind: 'dm', ref: NEARBY.ref })).status).toBe(404);
      expect((await opening(id, person('stranger'), true, null)).status).toBe(404);
      expect((await opening(id, person('stranger'), false, NEARBY)).status).toBe(404);
    });

    it('applies the same chat check to the versions, the code, copying and the rights shown', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const wrong = { viewer: viewer(person('stranger'), true, OTHER_BUBBLE) };
      expect((await call(versions, wrong, { id, ...asGame })).status).toBe(404);
      expect((await call(code, wrong, { id, number: '1', ...asGame })).status).toBe(404);
      expect((await call(copy, wrong, { id, ...asGame })).status).toBe(404);
      expect((await opening(id, person('friend'), true, OTHER_BUBBLE)).status).toBe(404);
      const right = await opening(id, person('friend'), true, NEARBY);
      expect(right.body.you).toEqual({ owner: false, change: false, manage: false, copy: true, inChat: true });
    });

    it('keeps a direct message artifact to its owner, whoever else is in some chat', async () => {
      const made = await makeApp(person('owner'), DM);
      expect((await opening(made.artifact.id, person('owner'), false, null)).status).toBe(200);
      expect((await opening(made.artifact.id, person('friend'), true, NEARBY)).status).toBe(404);
      expect((await opening(made.artifact.id, person('friend'), true, DM)).status).toBe(200);
    });

    it('lets a signed-out guest open only what was made in the chat they are in, or what is shared by link', async () => {
      const made = await makeApp();
      expect((await opening(made.artifact.id, guest, true, OTHER_BUBBLE)).status).toBe(404);
      expect((await opening(made.artifact.id, guest, true, NEARBY)).status).toBe(200);
      await sharing(made.artifact.id, { openScope: 'link' });
      expect((await opening(made.artifact.id, guest, false, null)).status).toBe(200);
    });

    it('opens by link for anyone, and closes again the moment the owner takes the link back', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await sharing(id, { openScope: 'link' });
      expect((await opening(id, person('stranger'), false, null)).status).toBe(200);
      await sharing(id, { openScope: 'chat' });
      expect((await opening(id, person('stranger'), false, null)).status).toBe(404);
    });

    it('does not let anyone but the owner share or restore, even from inside the chat', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id });
      expect((await call(share, { viewer: viewer(person('friend')), openScope: 'link' }, { id, method: 'PUT', ...asGame })).status).toBe(403);
      expect((await call(restore, { viewer: viewer(person('friend')), number: 1 }, { id, ...asGame })).status).toBe(403);
      expect((await call(share, { viewer: viewer(person('stranger'), true, OTHER_BUBBLE), openScope: 'link' }, { id, method: 'PUT', ...asGame })).status).toBe(404);
    });

    it("does not show one person's artifacts in another person's list", async () => {
      await makeApp();
      expect((await call(mine, { person: person('friend') }, asGame)).body.artifacts).toEqual([]);
      expect((await call(mine, { person: guest }, asGame)).body.artifacts).toEqual([]);
    });

    it('lands a change asked for as only theirs where nobody else sees it, judged as it is written', async () => {
      const mine = { botId: 'bot1', person: person('owner'), chat: DM, onlyTheirOwn: true };
      const id = (await makeApp(person('owner'), DM)).artifact.id;
      expect((await call(change, { ...mine, content: '<p>2</p>' }, { id })).status).toBe(200);
      // A link that follows every change shows it to others: the write is refused
      Object.assign(db.artifacts.find((a) => a.id === id)!, { openScope: 'link', followsLatest: true, publishedVersion: null });
      const refused = await call(change, { ...mine, content: '<p>3</p>' }, { id });
      expect(refused.status).toBe(409);
      expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(2);
      // A link showing a published version does not show the next one
      Object.assign(db.artifacts.find((a) => a.id === id)!, { followsLatest: false, publishedVersion: 1 });
      expect((await call(change, { ...mine, content: '<p>3</p>' }, { id })).status).toBe(200);
      // A reply everyone here reads would put what was made in front of them
      const forAll = await call(change, { ...mine, content: '<p>4</p>', everyoneHere: true }, { id });
      expect(forAll.status).toBe(409);
      expect(forAll.body.error).toBe('shared_with_others');
      expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(3);
    });

    it("changes nobody else's page when the change is asked for as only theirs", async () => {
      const id = (await makeApp(person('owner'), DM)).artifact.id;
      // Anyone who can open it may ask for changes, and it is open by a link showing a published version
      Object.assign(db.artifacts.find((a) => a.id === id)!, { openScope: 'link', changeScope: 'openers', publishedVersion: 1 });
      const asked = { botId: 'bot1', person: person('friend'), chat: DM, content: '<p>mine</p>' };
      const refused = await call(change, { ...asked, onlyTheirOwn: true }, { id });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('shared_with_others');
      expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
      // The same change is allowed when it is not asked for as only theirs
      expect((await call(change, asked, { id })).status).toBe(200);
    });

    describe('between bots', () => {
      beforeEach(() => addBot('bot2', 'Pixel'));

      it('makes no copy in a chat others read when the change is asked for as only theirs', async () => {
        const made = await makeApp();
        const other = { botId: 'bot2', person: person('owner'), chat: NEARBY, content: '<p>x</p>', onlyTheirOwn: true };
        const refused = await call(change, other, { id: made.artifact.id });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toBe('shared_with_others');
        expect(db.artifacts).toHaveLength(1);
      });

      it("lets any bot in the chat read the owner's artifact when the owner asks it, whichever bot made it, but a change from another bot is made on its own copy (Orbit #800)", async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const other = { botId: 'bot2', person: person('owner'), chat: NEARBY };
        expect((await call(read, other, { id })).status).toBe(200);
        expect((await call(inChat, other)).body.artifacts).toHaveLength(1);
        const changed = await call(change, { ...other, content: '<p>x</p>' }, { id });
        expect(changed.status).toBe(200);
        // The original keeps its one version and its text; the change is version 1 of a new artifact bot2 made
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
        expect((await call(code, { viewer: viewer(person('owner')) }, { id, number: '1', ...asGame })).body.content).toBe(APP);
        expect(changed.body.artifact.id).not.toBe(id);
        expect(changed.body.artifact).toMatchObject({ title: 'Quests board', version: 1, makerBotId: 'bot2', makerName: 'Pixel', copiedFromId: id, chatKind: 'nearby', openScope: 'chat', changeScope: 'owner' });
        expect(changed.body.artifact.owner).toEqual({ name: 'Owner' });
        expect(changed.body.version).toMatchObject({ number: 1, summary: 'Copy of version 1, changed', askedByName: 'owner' });
        const copyId = changed.body.artifact.id;
        expect((await call(code, { viewer: viewer(person('owner')) }, { id: copyId, number: '1', ...asGame })).body.content).toBe('<p>x</p>');
        // From then on it is bot2's own: more changes are new versions of the copy, and both are listed in the chat
        const again = await call(change, { ...other, edits: [{ old: 'x', new: 'y' }] }, { id: copyId });
        expect(again.body.artifact).toMatchObject({ id: copyId, version: 2 });
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
        expect((await call(inChat, other)).body.artifacts.map((a: { id: string }) => a.id).sort()).toEqual([id, copyId].sort());
      });

      it('applies the edits to the original\'s latest text, carries its songs over, and leaves it untouched (Orbit #800)', async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const base = { botId: 'bot1', person: person('owner'), chat: NEARBY };
        await call(change, { ...base, content: '<audio src="song.mp3"></audio>', media: undefined }, { id });
        const latest = db.versions.find((v) => v.artifactId === id && v.number === 2)!;
        latest.media = [{ name: 'song.mp3', contentType: 'audio/mpeg', sizeBytes: 3, key: `${latest.fileKey.slice(0, latest.fileKey.lastIndexOf('/'))}/song.mp3` }];
        db.files.set(latest.media[0].key, new Uint8Array([1, 2, 3]));
        const res = await call(change, { botId: 'bot2', person: person('owner'), chat: NEARBY, baseVersion: 2, edits: [{ old: 'audio', new: 'video', all: true }], title: 'Song video', summary: 'Video' }, { id });
        expect(res.status).toBe(200);
        expect(res.body.artifact).toMatchObject({ title: 'Song video', copiedFromId: id, version: 1 });
        expect(res.body.version).toMatchObject({ number: 1, summary: 'Video', media: [{ name: 'song.mp3', contentType: 'audio/mpeg', sizeBytes: 3 }] });
        expect((await call(code, { viewer: viewer(person('owner')) }, { id: res.body.artifact.id, number: '1', ...asGame })).body.content).toBe('<video src="song.mp3"></video>');
        // The original is as it was: version 2, its title, its text, its song
        const original = db.artifacts.find((a) => a.id === id)!;
        expect(original).toMatchObject({ latestVersion: 2, title: 'Quests board' });
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(2);
        expect(await fakeFiles.get(latest.fileKey)).toBe('<audio src="song.mp3"></audio>');
        expect(db.files.get(latest.media[0].key)).toEqual(new Uint8Array([1, 2, 3]));
        // The copy has its own copy of the song, so deleting one never takes it from the other
        const copyKey = db.versions.find((v) => v.artifactId === res.body.artifact.id)!.media[0].key;
        expect(copyKey).not.toBe(latest.media[0].key);
        expect(db.files.get(copyKey)).toEqual(new Uint8Array([1, 2, 3]));
      });

      it('still holds a change by another bot to the version it read, and to the same rules as any change (Orbit #800)', async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const other = { botId: 'bot2', person: person('owner'), chat: NEARBY };
        await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id });
        expect((await call(change, { ...other, baseVersion: 1, content: '<p>x</p>' }, { id })).status).toBe(409);
        expect((await call(change, { ...other, edits: [{ old: 'nowhere', new: 'x' }] }, { id })).status).toBe(422);
        expect((await call(change, { ...other, content: ' ' }, { id })).status).toBe(422);
        // Nothing was made by the refused ones
        expect(db.artifacts).toHaveLength(1);
        expect(bucketKeys().filter((key) => key.includes('/v1-') || key.includes('/v2-'))).toHaveLength(2);
      });

      it("makes the copy for the person who asked, so someone the owner allowed gets their own and the owner's stays as it is (Orbit #800)", async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        await sharing(id, { changeScope: 'openers' });
        const friend = { botId: 'bot2', person: person('friend'), chat: NEARBY };
        const res = await call(change, { ...friend, content: '<p>friend</p>' }, { id });
        expect(res.status).toBe(200);
        expect(res.body.artifact.owner).toEqual({ name: 'Friend' });
        expect(res.body.artifact.copiedFromId).toBe(id);
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
        // The owner does not own it, and it is not open to the people the original was shared with except those in the chat
        expect((await call(mine, { person: person('owner') }, asGame)).body.artifacts.map((a: { id: string }) => a.id)).toEqual([id]);
      });

      it('makes no copy for someone the owner stopped allowing while the change was being stored', async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        await sharing(id, { changeScope: 'openers' });
        const friend = { botId: 'bot2', person: person('friend'), chat: NEARBY };
        const put = jest.spyOn(fakeFiles, 'put').mockImplementationOnce(async (key, body) => {
          db.files.set(key, body);
          // The owner takes back who may ask for changes after the ask was allowed and before the copy is written
          db.artifacts.find((a) => a.id === id)!.changeScope = 'owner';
        });
        try {
          const res = await call(change, { ...friend, content: '<p>friend</p>' }, { id });
          expect(res.status).toBe(409);
        } finally {
          put.mockRestore();
        }
        expect(db.artifacts).toHaveLength(1);
        expect(bucketKeys().filter((key) => key.includes('/v1-'))).toHaveLength(1);
      });

      it('makes a copy for a guest that goes after a day like their other artifacts, and one for a deleted maker bot (Orbit #800)', async () => {
        const guestMade = await makeApp(guest, NEARBY, { title: 'Guest' });
        const res = await call(change, { botId: 'bot2', person: guest, chat: NEARBY, content: '<p>g</p>' }, { id: guestMade.artifact.id });
        expect(res.status).toBe(200);
        expect(res.body.artifact).toMatchObject({ copiedFromId: guestMade.artifact.id, owner: null, changeScope: 'openers' });
        expect(res.body.artifact.expiresAt).not.toBeNull();
        // The guest's original keeps its own end of day: making the copy did not push it further
        const originalEnds = db.artifacts.find((a) => a.id === guestMade.artifact.id)!.expiresAt;
        expect(new Date(res.body.artifact.expiresAt).getTime()).toBeGreaterThanOrEqual(originalEnds.getTime());
        expect(db.versions.filter((v) => v.artifactId === guestMade.artifact.id)).toHaveLength(1);
        const made = await makeApp();
        db.bots.splice(db.bots.findIndex((bot) => bot.id === 'bot1'), 1);
        const orphan = await call(change, { botId: 'bot2', person: person('owner'), chat: NEARBY, content: '<p>o</p>' }, { id: made.artifact.id });
        expect(orphan.status).toBe(200);
        expect(orphan.body.artifact).toMatchObject({ makerBotId: 'bot2', copiedFromId: made.artifact.id });
        expect(db.versions.filter((v) => v.artifactId === made.artifact.id)).toHaveLength(1);
      });

      it("makes the copy even when the original is at its version limit, since the copy starts at version 1 (Orbit #800)", async () => {
        db.settings.set('bot-limits', { artifacts: { versions: 2 } });
        const made = await makeApp();
        const id = made.artifact.id;
        await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id });
        expect((await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>3</p>' }, { id })).status).toBe(409);
        const res = await call(change, { botId: 'bot2', person: person('owner'), chat: NEARBY, content: '<p>3</p>' }, { id });
        expect(res.status).toBe(200);
        expect(res.body.artifact.version).toBe(1);
      });

      it('leaves no file behind when the copy cannot be saved (Orbit #800)', async () => {
        const made = await makeApp();
        const before = bucketKeys().length;
        const original = db.artifacts.push;
        db.artifacts.push = () => {
          throw new Error('database is down');
        };
        const res = await call(change, { botId: 'bot2', person: person('owner'), chat: NEARBY, content: '<p>x</p>' }, { id: made.artifact.id });
        db.artifacts.push = original;
        expect(res.status).toBe(500);
        expect(bucketKeys()).toHaveLength(before);
        expect(db.artifacts).toHaveLength(1);
      });

      it('follows the person asking, not the bot: someone else in the chat only gets what the owner allowed', async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const friend = { botId: 'bot2', person: person('friend'), chat: NEARBY };
        // In the chat they may open it, but changes are the owner's until the owner allows them
        expect((await call(read, friend, { id })).status).toBe(200);
        expect((await call(change, { ...friend, content: '<p>x</p>' }, { id })).status).toBe(403);
        await sharing(id, { changeScope: 'openers' });
        expect((await call(change, { ...friend, content: '<p>x</p>' }, { id })).status).toBe(200);
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
      });

      it("keeps one bot's artifacts out of another bot's chats with the same person, unless the person pointed at one (game #1781)", async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const inDm = { botId: 'bot2', person: person('owner'), chat: DM };
        // Not listed, not read, not changed: as if it were not there
        expect((await call(inChat, inDm)).body.artifacts).toEqual([]);
        expect((await call(read, inDm, { id })).status).toBe(404);
        expect((await call(change, { ...inDm, content: '<p>x</p>' }, { id })).status).toBe(404);
        expect((await call(read, { ...inDm, referencedArtifactIds: [] }, { id })).status).toBe(404);
        expect((await call(read, { ...inDm, referencedArtifactIds: ['some-other-id'] }, { id })).status).toBe(404);
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
        // The person pasted its link into this chat: bot2 opens it and changes it for them, on a copy in this chat (Orbit #800)
        const pointed = { ...inDm, referencedArtifactIds: [id] };
        expect((await call(read, pointed, { id })).status).toBe(200);
        const copied = await call(change, { ...pointed, content: '<p>x</p>' }, { id });
        expect(copied.status).toBe(200);
        expect(copied.body.artifact).toMatchObject({ copiedFromId: id, makerBotId: 'bot2', chatKind: 'dm' });
        expect(db.artifacts.find((a) => a.id === copied.body.artifact.id)!.chatRef).toBe(DM.ref);
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
        // Pointing does not widen the list: bot2 now finds the copy it made, and still not the original
        expect((await call(inChat, inDm)).body.artifacts.map((a: { id: string }) => a.id)).toEqual([copied.body.artifact.id]);
        // The maker finds its own work in a direct message, with no pointing
        const maker = { botId: 'bot1', person: person('owner'), chat: DM };
        // (this test gives both bots the same chat, so bot2's copy is in it as well)
        expect((await call(inChat, maker)).body.artifacts.map((a: { id: string }) => a.id).sort()).toEqual([id, copied.body.artifact.id].sort());
        expect((await call(read, maker, { id })).status).toBe(200);
        expect((await call(change, { ...maker, content: '<p>y</p>' }, { id })).status).toBe(200);
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(2);
      });

      it('does not let a pointed-at id open what the rules would not: someone else\'s artifact stays closed, and a change stays in its chat', async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const stranger = { botId: 'bot2', person: person('stranger'), chat: OTHER_BUBBLE, referencedArtifactIds: [id] };
        expect((await call(read, stranger, { id })).status).toBe(404);
        expect((await call(change, { ...stranger, content: '<p>x</p>' }, { id })).status).toBe(404);
        await sharing(id, { openScope: 'link', changeScope: 'openers' });
        expect((await call(read, stranger, { id })).status).toBe(200);
        expect((await call(change, { ...stranger, content: '<p>x</p>' }, { id })).status).toBe(403);
      });

      it('finds nothing by id for a guest, a deleted maker bot, or an artifact that has run out, even when pointed at', async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const guestMade = await makeApp(guest, NEARBY, { title: 'Guest' });
        // The maker bot is gone: its artifacts are reached only by pointing (or from the chat they were made in)
        db.bots.splice(db.bots.findIndex((bot) => bot.id === 'bot1'), 1);
        const inDm = { botId: 'bot2', person: person('owner'), chat: DM };
        expect((await call(read, inDm, { id })).status).toBe(404);
        expect((await call(read, { ...inDm, referencedArtifactIds: [id] }, { id })).status).toBe(200);
        // A guest owns nothing, so there is nothing of theirs to point at from another chat
        const guestElsewhere = { botId: 'bot2', person: guest, chat: OTHER_BUBBLE, referencedArtifactIds: [guestMade.artifact.id] };
        expect((await call(read, guestElsewhere, { id: guestMade.artifact.id })).status).toBe(404);
        // Past its day it is gone for everyone, pointed at or not
        db.artifacts.find((a) => a.id === id)!.expiresAt = new Date(Date.now() - 1000);
        expect((await call(read, { ...inDm, referencedArtifactIds: [id] }, { id })).status).toBe(404);
      });

      it('takes at most a few pointed-at ids, each a plain id', async () => {
        const made = await makeApp();
        const base = { botId: 'bot1', person: person('owner'), chat: NEARBY };
        expect((await call(read, { ...base, referencedArtifactIds: Array.from({ length: 21 }, (_, i) => `id-${i}`) }, { id: made.artifact.id })).status).toBe(400);
        expect((await call(read, { ...base, referencedArtifactIds: [''] }, { id: made.artifact.id })).status).toBe(400);
        expect((await call(read, { ...base, referencedArtifactIds: 'x' }, { id: made.artifact.id })).status).toBe(400);
        expect((await call(read, { ...base, referencedArtifactIds: null }, { id: made.artifact.id })).status).toBe(200);
      });

      it("lets someone's bot read an artifact shared by link from any chat when the person pasted it, but not change it", async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const elsewhere = { botId: 'bot2', person: person('stranger'), chat: OTHER_BUBBLE, referencedArtifactIds: [id] };
        expect((await call(read, elsewhere, { id })).status).toBe(404);
        await sharing(id, { openScope: 'link', changeScope: 'openers' });
        expect((await call(read, elsewhere, { id })).status).toBe(200);
        // "People who can open it" may ask for changes only inside the chat it was made in
        expect((await call(change, { ...elsewhere, content: '<p>x</p>' }, { id })).status).toBe(403);
        expect(db.versions.filter((v) => v.artifactId === id)).toHaveLength(1);
      });

      it("does not let a bot reach another person's artifact from a chat that is not its own", async () => {
        const made = await makeApp();
        const id = made.artifact.id;
        const elsewhere = { botId: 'bot2', person: person('stranger'), chat: OTHER_BUBBLE };
        expect((await call(read, elsewhere, { id })).status).toBe(404);
        expect((await call(change, { ...elsewhere, content: '<p>x</p>' }, { id })).status).toBe(404);
        expect((await call(inChat, elsewhere)).body.artifacts).toEqual([]);
      });

      it('lets the owner take a copy they made to any bot, and nobody else', async () => {
        const made = await makeApp();
        const copied = await call(copy, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
        const copyId = copied.body.artifact.id;
        // The copy is the friend's, made from Scout's artifact: Scout finds it, another bot only when pointed at
        const asOwner = { botId: 'bot1', person: person('friend'), chat: DM };
        expect((await call(read, asOwner, { id: copyId })).status).toBe(200);
        expect((await call(change, { ...asOwner, content: '<p>mine</p>' }, { id: copyId })).status).toBe(200);
        const otherBot = { ...asOwner, botId: 'bot2' };
        expect((await call(read, otherBot, { id: copyId })).status).toBe(404);
        expect((await call(read, { ...otherBot, referencedArtifactIds: [copyId] }, { id: copyId })).status).toBe(200);
        expect((await call(read, { ...asOwner, person: person('owner'), referencedArtifactIds: [copyId] }, { id: copyId })).status).toBe(404);
      });
    });
  });

  describe('share', () => {
    it('lets only the owner share, and says which part is wrong', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      expect((await call(share, { viewer: viewer(person('friend')), openScope: 'link' }, { id, method: 'PUT', ...asGame })).status).toBe(403);
      expect((await call(share, { viewer: viewer(person('stranger'), false), openScope: 'link' }, { id, method: 'PUT', ...asGame })).status).toBe(404);
      expect((await call(share, { viewer: viewer(person('owner')), openScope: 'everyone' }, { id, method: 'PUT', ...asGame })).body.error).toBe('invalid_open_scope');
      expect((await call(share, { viewer: viewer(person('owner')), changeScope: 'nobody' }, { id, method: 'PUT', ...asGame })).body.error).toBe('invalid_change_scope');
      expect((await call(share, { viewer: viewer(person('owner')) }, { id, method: 'PUT', ...asGame })).body.error).toBe('nothing_to_change');
      const ok = await call(share, { viewer: viewer(person('owner')), openScope: 'link', changeScope: 'openers' }, { id, method: 'PUT', ...asGame });
      expect(ok.body.artifact).toMatchObject({ openScope: 'link', changeScope: 'openers' });
    });

    it('gives a guest nothing to share', async () => {
      const made = await makeApp(guest);
      const res = await call(share, { viewer: viewer(guest), openScope: 'link' }, { id: made.artifact.id, method: 'PUT', ...asGame });
      expect(res.status).toBe(403);
    });
  });

  describe('restore', () => {
    it('makes a new version out of an older one and deletes nothing', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id });
      const res = await call(restore, { viewer: viewer(person('owner')), number: 1 }, { id, ...asGame });
      expect(res.status).toBe(200);
      expect(res.body.version).toMatchObject({ number: 3, summary: 'Restored version 1' });
      const v3 = await call(code, { viewer: viewer(person('owner')) }, { id, number: '3', ...asGame });
      expect(v3.body.content).toBe(APP);
      expect((await call(versions, { viewer: viewer(person('owner')) }, { id, ...asGame })).body.versions).toHaveLength(3);
      expect(bucketKeys()).toHaveLength(3);
    });

    it('refuses a version that is over the size limit as it is now, and still restores a smaller one', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: 'a'.repeat(400 * 1024) }, { id });
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>3</p>' }, { id });
      db.settings.set('bot-limits', { artifacts: { size: 0.25 } });
      const over = await call(restore, { viewer: viewer(person('owner')), number: 2 }, { id, ...asGame });
      expect(over).toMatchObject({ status: 413, body: { error: 'too_large' } });
      expect(db.artifacts.find((a) => a.id === id)?.latestVersion).toBe(3);
      expect((await call(restore, { viewer: viewer(person('owner')), number: 1 }, { id, ...asGame })).status).toBe(200);
    });

    it('refuses to restore the latest, a missing version, and anyone but the owner', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      expect((await call(restore, { viewer: viewer(person('owner')), number: 1 }, { id, ...asGame })).body.error).toBe('already_latest');
      expect((await call(restore, { viewer: viewer(person('owner')), number: 5 }, { id, ...asGame })).body.error).toBe('version_not_found');
      expect((await call(restore, { viewer: viewer(person('friend')), number: 1 }, { id, ...asGame })).status).toBe(403);
    });
  });

  describe('make a copy', () => {
    it('gives the person their own artifact, in no chat, that only they can open', async () => {
      const made = await makeApp();
      await call(share, { viewer: viewer(person('owner')), openScope: 'link' }, { id: made.artifact.id, method: 'PUT', ...asGame });
      legacyLink(made.artifact.id);
      const res = await call(copy, { viewer: viewer(person('stranger'), false) }, { id: made.artifact.id, ...asGame });
      expect(res.status).toBe(200);
      expect(res.body.artifact).toMatchObject({ title: 'Quests board', owner: { name: 'Stranger' }, version: 1, makerName: 'Scout', chatKind: null, copiedFromId: made.artifact.id, openScope: 'chat', changeScope: 'owner' });
      expect(res.body.you.owner).toBe(true);
      const copyId = res.body.artifact.id;
      expect(copyId).not.toBe(made.artifact.id);
      expect((await call(mine, { person: person('stranger') }, asGame)).body.artifacts.map((a: { id: string }) => a.id)).toEqual([copyId]);
      expect((await call(open, { viewer: viewer(person('friend')) }, { id: copyId, ...asGame })).status).toBe(404);
      expect((await call(open, { viewer: viewer(person('stranger'), false) }, { id: copyId, ...asGame })).status).toBe(200);
    });

    it('does not copy a version that is over the size limit as it is now', async () => {
      const made = await makeApp();
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: 'a'.repeat(400 * 1024) }, { id: made.artifact.id });
      db.settings.set('bot-limits', { artifacts: { size: 0.25 } });
      const res = await call(copy, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
      expect(res).toMatchObject({ status: 413, body: { error: 'too_large' } });
      expect(db.artifacts).toHaveLength(1);
    });

    it('is in no chat, even when copied from inside the chat the original was made in', async () => {
      const made = await makeApp();
      const copied = await call(copy, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
      expect(copied.body.artifact.chatKind).toBeNull();
      expect(copied.body.you.inChat).toBe(false);
    });

    it('is the copier\'s to change with any bot they talk to, and the original is untouched', async () => {
      const made = await makeApp();
      const copied = await call(copy, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
      const changed = await call(change, { botId: 'bot1', person: person('friend'), chat: DM, content: '<p>mine</p>' }, { id: copied.body.artifact.id });
      expect(changed.body.artifact.version).toBe(2);
      expect(db.artifacts.find((a) => a.id === made.artifact.id)?.latestVersion).toBe(1);
    });

    it('copies the file itself, so deleting the original leaves the copy whole', async () => {
      const made = await makeApp();
      const copied = await call(copy, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
      db.artifacts = db.artifacts.filter((a) => a.id === copied.body.artifact.id) as typeof db.artifacts;
      const code1 = await call(code, { viewer: viewer(person('friend')) }, { id: copied.body.artifact.id, number: '1', ...asGame });
      expect(code1.body.content).toBe(APP);
      expect(bucketKeys()).toHaveLength(2);
    });

    it('copies an older version when asked', async () => {
      const made = await makeApp();
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id: made.artifact.id });
      const copied = await call(copy, { viewer: viewer(person('owner')), version: 1 }, { id: made.artifact.id, ...asGame });
      expect(copied.body.version.summary).toBe('Copy of version 1');
      const text = await call(code, { viewer: viewer(person('owner')) }, { id: copied.body.artifact.id, number: '1', ...asGame });
      expect(text.body.content).toBe(APP);
    });

    it('needs an account, and the right to open the original', async () => {
      const made = await makeApp();
      expect(await call(copy, { viewer: viewer(guest) }, { id: made.artifact.id, ...asGame })).toMatchObject({ status: 403, body: { error: 'sign_in_required' } });
      expect((await call(copy, { viewer: viewer(person('stranger'), false) }, { id: made.artifact.id, ...asGame })).status).toBe(404);
    });
  });

  describe('delete', () => {
    const opening = (id: string, who: Who, inChat: boolean, chat: object | null) => call(open, { viewer: viewer(who, inChat, chat) }, { id, ...asGame });
    // These tests are about who can open an artifact shared by link, as links worked before Publish had a first step: they show the latest
    const sharing = async (id: string, body: object) => {
      const res = await call(share, { viewer: viewer(person('owner'), false, null), ...body }, { id, method: 'PUT', ...asGame });
      if ((body as { openScope?: string }).openScope === 'link' && res.status === 200) legacyLink(id);
      return res;
    };
    const removing = (id: string, who: Who = person('owner'), extra: { inChat?: boolean; token?: string } = {}) =>
      call(remove, { viewer: viewer(who, extra.inChat ?? true) }, { id, method: 'DELETE', token: extra.token ?? ADMIN_TOKEN });

    it('removes the artifact, every version and every file, and the link and card then answer "no such artifact"', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id });
      await sharing(id, { openScope: 'link' });
      expect(bucketKeys()).toHaveLength(2);
      expect(await removing(id)).toMatchObject({ status: 200, body: { deleted: true } });
      expect(db.artifacts).toHaveLength(0);
      expect(db.versions).toHaveLength(0);
      expect(bucketKeys()).toHaveLength(0);
      expect((await opening(id, person('owner'), false, null)).status).toBe(404);
      expect((await opening(id, person('stranger'), false, null)).status).toBe(404);
      expect((await call(versions, { viewer: viewer(person('owner')) }, { id, ...asGame })).status).toBe(404);
      expect((await call(read, { botId: 'bot1', person: person('owner'), chat: NEARBY }, { id })).status).toBe(404);
      expect((await removing(id)).status).toBe(404);
    });

    it('leaves a copy made earlier whole, with its own file', async () => {
      const made = await makeApp();
      const copied = await call(copy, { viewer: viewer(person('friend')) }, { id: made.artifact.id, ...asGame });
      await removing(made.artifact.id);
      expect(bucketKeys()).toHaveLength(1);
      const reopened = await opening(copied.body.artifact.id, person('friend'), false, null);
      expect(reopened.status).toBe(200);
      expect((await call(code, { viewer: viewer(person('friend')) }, { id: copied.body.artifact.id, number: '1', ...asGame })).body.content).toBe(APP);
    });

    it('is the owner only: someone who can open it hears 403, someone who cannot hears 404, and nothing is removed', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      expect((await removing(id, person('friend'))).status).toBe(403);
      expect((await removing(id, person('stranger'), { inChat: false })).status).toBe(404);
      await sharing(id, { openScope: 'link', changeScope: 'openers' });
      expect((await removing(id, person('stranger'), { inChat: false })).status).toBe(403);
      expect((await removing(id, guest)).status).toBe(403);
      expect(db.artifacts).toHaveLength(1);
      expect(bucketKeys()).toHaveLength(1);
    });

    it('is for the game only, and a guest artifact has no owner to delete it', async () => {
      const made = await makeApp(guest);
      expect((await removing(made.artifact.id, guest, { token: BOT_TOKEN })).status).toBe(401);
      expect((await removing(made.artifact.id, guest)).status).toBe(403);
      expect(db.artifacts).toHaveLength(1);
    });

    it('is done once the rows are gone, and the files the bucket would not remove go with the next clean-up', async () => {
      const made = await makeApp();
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const failing = jest.spyOn(fakeFiles, 'remove').mockRejectedValueOnce(new Error('bucket down'));
      expect((await removing(made.artifact.id)).status).toBe(200);
      failing.mockRestore();
      expect(db.artifacts).toHaveLength(0);
      expect(bucketKeys()).toHaveLength(1);
      await pruneExpired({ files: fakeFiles, now: new Date() });
      expect(bucketKeys()).toHaveLength(0);
    });

    it('does not leave a file behind when a change lands while it is deleting', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      // After the delete read the artifact, and before the step that takes its rows: inside that step its row is held,
      // and a new version starts by writing to that row, so it lands before the step or finds no artifact
      const step = fakePrisma.$transaction;
      const spy = jest.spyOn(fakePrisma, '$transaction').mockImplementationOnce(async (fn: unknown) => {
        expect((await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id })).status).toBe(200);
        return step(fn as never);
      });
      expect((await removing(id)).status).toBe(200);
      spy.mockRestore();
      expect(db.artifacts).toHaveLength(0);
      expect(db.versions).toHaveLength(0);
      expect(bucketKeys()).toHaveLength(0);
    });
  });

  describe('the public link page', () => {
    // These tests are about who can open an artifact shared by link, as links worked before Publish had a first step: they show the latest
    const sharing = async (id: string, body: object) => {
      const res = await call(share, { viewer: viewer(person('owner'), false, null), ...body }, { id, method: 'PUT', ...asGame });
      if ((body as { openScope?: string }).openScope === 'link' && res.status === 200) legacyLink(id);
      return res;
    };
    const page = (id: string) => openByLink(id, { files: fakeFiles, now: new Date() });

    it('shows the latest version of what the owner shared by link, and of the people only the owner’s name', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await call(change, { botId: 'bot1', person: person('owner'), chat: NEARBY, content: '<p>2</p>' }, { id });
      await sharing(id, { openScope: 'link' });
      const view = await page(id);
      expect(view).toMatchObject({ title: 'Quests board', kind: 'app', makerName: 'Scout', version: 2, content: null });
      expect(view.url).toContain(db.versions.find((v) => v.artifactId === id && v.number === 2)!.fileKey);
      expect(Object.keys(view).sort()).toEqual(['byName', 'content', 'kind', 'line', 'makerName', 'pictureId', 'title', 'url', 'version']);
    });

    it('names nobody on the link until its owner has been offered the choice, as every page that existed has not', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const shared = await sharing(id, { openScope: 'link' });
      expect(shared.body.artifact.nameOnLink).toBeNull();
      expect((await page(id)).byName).toBeNull();
    });

    it('names the owner beside the Brick once they share it with the choice on, until they turn it off', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const artifact = db.artifacts.find((a) => a.id === id)!;
      db.users.find((user) => user.id === artifact.ownerId)!.name = 'AH(Melon)';
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect((await page(id)).byName).toBe('AH(Melon)');
      const editedAt = db.artifacts.find((a) => a.id === id)!.updatedAt;
      const off = await sharing(id, { nameOnLink: false });
      expect(off.status).toBe(200);
      expect(off.body.artifact).toMatchObject({ openScope: 'link', nameOnLink: false, owner: { name: 'AH(Melon)' } });
      // Not an edit of the page
      expect(db.artifacts.find((a) => a.id === id)!.updatedAt).toEqual(editedAt);
      expect((await page(id)).byName).toBeNull();
      await sharing(id, { nameOnLink: true });
      expect((await page(id)).byName).toBe('AH(Melon)');
    });

    it('tells the owner alone the very name the link would show, on or off', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const owner = db.users.find((user) => user.id === db.artifacts.find((a) => a.id === id)!.ownerId)!;
      const opened = async (who: string) => (await openArtifact(id, viewer(person(who)) as Parameters<typeof openArtifact>[1], null, { files: fakeFiles, now: new Date() })).artifact;
      owner.name = 'AH(Melon)';
      expect((await opened('owner')).linkName).toBe('AH(Melon)');
      // The maker page's name, where one was chosen, is what the link shows
      const chosen = jest.spyOn(fakePrisma.discoverMaker, 'findMany').mockResolvedValue([{ userId: owner.id, name: 'Melon Studio' }] as never);
      expect((await opened('owner')).linkName).toBe('Melon Studio');
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect((await page(id)).byName).toBe('Melon Studio');
      chosen.mockRestore();
      // An email address is never shown, so there is no name to quote
      owner.name = 'melon@example.com';
      expect((await opened('owner')).linkName).toBeNull();
      expect(await opened('friend')).not.toHaveProperty('linkName');
    });

    it('takes a name sent with a share only as the first offer: a window left behind cannot undo what was chosen since', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const kept = () => db.artifacts.find((a) => a.id === id)!.nameOnLink;
      await sharing(id, { openScope: 'link', nameOnLink: true });
      await sharing(id, { nameOnLink: false });
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect(kept()).toBe(false);
      await sharing(id, { openScope: 'chat' });
      expect((await sharing(id, { openScope: 'link', nameOnLink: true })).status).toBe(200);
      expect(kept()).toBe(false);
    });

    it('keeps a link that was already open without a name nameless when it is closed and opened again', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const kept = () => db.artifacts.find((a) => a.id === id)!.nameOnLink;
      // Open by link with no choice: a page from before, or one shared from a window without the switch
      await sharing(id, { openScope: 'link' });
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect(kept()).toBeNull();
      await sharing(id, { openScope: 'chat' });
      expect(kept()).toBe(false);
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect(kept()).toBe(false);
      expect((await page(id)).byName).toBeNull();
    });

    it.each(['me', 'chat'])('keeps a name choice saved while the files of a page being shared as %s are moved', async (openScope) => {
      // A private page needs Orbit's own address to be served from
      const before = process.env.NEXT_PUBLIC_API_URL;
      process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example';
      try {
        const made = await makeApp();
        const id = made.artifact.id;
        // Open by its link with no choice yet, showing every change: sharing it another way moves its files
        await sharing(id, { openScope: 'link' });
        const step = fakePrisma.$transaction;
        const spy = jest.spyOn(fakePrisma, '$transaction').mockImplementationOnce(async (fn: unknown) => {
          // Another window turns the name on while the first one is still copying
          expect((await sharing(id, { nameOnLink: true })).status).toBe(200);
          return step(fn as never);
        });
        expect((await sharing(id, { openScope })).status).toBe(200);
        spy.mockRestore();
        expect(db.artifacts.find((a) => a.id === id)).toMatchObject({ openScope, followsLatest: false, nameOnLink: true });
      } finally {
        if (before === undefined) delete process.env.NEXT_PUBLIC_API_URL;
        else process.env.NEXT_PUBLIC_API_URL = before;
      }
    });

    it('keeps a page that was published before nameless when its link is opened again, until its owner turns the name on', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      // Published, then taken off the link before there was a choice: opening the link again shows that version at once
      Object.assign(db.artifacts.find((a) => a.id === id)!, { publishedVersion: 1, publishedTitle: 'Quests board', publishedAt: new Date() });
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect(db.artifacts.find((a) => a.id === id)!.nameOnLink).toBeNull();
      expect((await page(id)).byName).toBeNull();
      await sharing(id, { nameOnLink: true });
      expect((await page(id)).byName).not.toBeNull();
    });

    it('never puts an email address on the page as a name, and takes only true or false', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      const owner = db.users.find((user) => user.id === db.artifacts.find((a) => a.id === id)!.ownerId)!;
      owner.name = 'melon@example.com';
      await sharing(id, { openScope: 'link', nameOnLink: true });
      expect((await page(id)).byName).toBeNull();
      expect((await sharing(id, { nameOnLink: 'no' })).status).toBe(400);
    });

    it('lets only the owner say whether the link names them', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await sharing(id, { openScope: 'link', nameOnLink: true });
      const refused = await sharing(id, { nameOnLink: false, viewer: viewer(person('someone-else'), false, null) });
      expect(refused.status).toBe(403);
      expect(db.artifacts.find((a) => a.id === id)!.nameOnLink).toBe(true);
    });

    it('keeps the choice when the page becomes Just you, and takes one sent along with it', async () => {
      // A private page needs Orbit's own address to be served from
      const before = process.env.NEXT_PUBLIC_API_URL;
      process.env.NEXT_PUBLIC_API_URL = 'https://orbit.example';
      try {
        const made = await makeApp();
        const id = made.artifact.id;
        const kept = () => db.artifacts.find((a) => a.id === id)!;
        await sharing(id, { nameOnLink: false });
        expect((await sharing(id, { openScope: 'me' })).status).toBe(200);
        expect(kept()).toMatchObject({ openScope: 'me', nameOnLink: false });
        await sharing(id, { openScope: 'link' });
        expect((await sharing(id, { openScope: 'me', nameOnLink: true })).status).toBe(200);
        expect(kept()).toMatchObject({ openScope: 'me', nameOnLink: true });
      } finally {
        if (before === undefined) delete process.env.NEXT_PUBLIC_API_URL;
        else process.env.NEXT_PUBLIC_API_URL = before;
      }
    });

    it('says the same for what is not shared by link, what is switched off again, what is deleted and what is not there', async () => {
      const made = await makeApp();
      const id = made.artifact.id;
      await expect(page(id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      await sharing(id, { openScope: 'link' });
      await expect(page(id)).resolves.toBeDefined();
      await sharing(id, { openScope: 'chat' });
      await expect(page(id)).rejects.toMatchObject({ code: 'not_found' });
      await sharing(id, { openScope: 'link' });
      await call(remove, { viewer: viewer(person('owner')) }, { id, method: 'DELETE', token: ADMIN_TOKEN });
      await expect(page(id)).rejects.toMatchObject({ code: 'not_found' });
      await expect(page('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'not_found' });
    });

    it('does not show a guest artifact that has run out', async () => {
      const made = await makeApp(guest);
      db.artifacts.find((a) => a.id === made.artifact.id)!.openScope = 'link';
      db.artifacts.find((a) => a.id === made.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      await expect(page(made.artifact.id)).rejects.toMatchObject({ code: 'not_found' });
    });

    it('gives a document its text, to be drawn on the page', async () => {
      const made = await makeApp(person('owner'), NEARBY, { kind: 'markdown', content: '# Notes\n\nHello' });
      await sharing(made.artifact.id, { openScope: 'link' });
      expect(await page(made.artifact.id)).toMatchObject({ kind: 'markdown', content: '# Notes\n\nHello' });
    });
  });

  describe('guest artifacts', () => {
    it('are cleared with their files once their day is over, whenever the next artifact is made', async () => {
      const gone = await makeApp(guest);
      await call(change, { botId: 'bot1', person: guest, chat: NEARBY, content: '<p>2</p>' }, { id: gone.artifact.id });
      const kept = await makeApp(person('owner'));
      db.artifacts.find((a) => a.id === gone.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      expect(bucketKeys()).toHaveLength(3);
      await makeApp(person('friend'));
      expect(db.artifacts.map((a) => a.id)).not.toContain(gone.artifact.id);
      expect(db.artifacts.map((a) => a.id)).toContain(kept.artifact.id);
      expect(db.versions.filter((v) => v.artifactId === gone.artifact.id)).toHaveLength(0);
      expect(bucketKeys()).toHaveLength(2);
    });

    it('are also cleared when someone opens an artifact, at most once a minute', async () => {
      const gone = await makeApp(guest);
      const kept = await makeApp(person('owner'));
      db.artifacts.find((a) => a.id === gone.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      expect((await call(open, { viewer: viewer(person('owner')) }, { id: kept.artifact.id, ...asGame })).status).toBe(200);
      await new Promise((resolve) => setImmediate(resolve));
      expect(db.artifacts.map((a) => a.id)).not.toContain(gone.artifact.id);
      expect(bucketKeys()).toHaveLength(1);

      const second = await makeApp(guest);
      db.artifacts.find((a) => a.id === second.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      await call(open, { viewer: viewer(person('owner')) }, { id: kept.artifact.id, ...asGame });
      await new Promise((resolve) => setImmediate(resolve));
      expect(db.artifacts.map((a) => a.id)).toContain(second.artifact.id);
    });

    it('are cleared in batches, so a long backlog does not stay', async () => {
      for (let i = 0; i < 60; i++) {
        db.artifacts.push({ id: `old-${i}`, ownerId: null, expiresAt: new Date(Date.now() - 1000), versions: [] });
      }
      expect(await pruneExpired({ files: fakeFiles, now: new Date() })).toBe(60);
      expect(db.artifacts.filter((a) => String(a.id).startsWith('old-'))).toHaveLength(0);
    });

    it('keeps one, with its files, that was changed while the clearing ran', async () => {
      const busy = await makeApp(guest);
      const gone = await makeApp(guest);
      for (const made of [busy, gone]) db.artifacts.find((a) => a.id === made.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      const findMany = fakePrisma.artifact.findMany;
      // Between finding the expired ones and deleting them, a change pushes the end of one of them further
      const spy = jest.spyOn(fakePrisma.artifact, 'findMany').mockImplementationOnce(async (args: unknown) => {
        const found = await findMany(args as never);
        db.artifacts.find((a) => a.id === busy.artifact.id)!.expiresAt = new Date(Date.now() + 60_000);
        return found;
      });
      expect(await pruneExpired({ files: fakeFiles, now: new Date() })).toBe(1);
      spy.mockRestore();
      expect(db.artifacts.map((a) => a.id)).toEqual([busy.artifact.id]);
      expect(db.versions.filter((v) => v.artifactId === busy.artifact.id).map((v) => v.fileKey).every((key) => bucketKeys().includes(key))).toBe(true);
      expect(bucketKeys()).toHaveLength(1);
    });

    it('tries again with the files the bucket would not remove', async () => {
      const gone = await makeApp(guest);
      db.artifacts.find((a) => a.id === gone.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const failing = jest.spyOn(fakeFiles, 'remove').mockRejectedValueOnce(new Error('bucket down'));
      expect(await pruneExpired({ files: fakeFiles, now: new Date() })).toBe(1);
      expect(db.artifacts.map((a) => a.id)).not.toContain(gone.artifact.id);
      expect(bucketKeys()).toHaveLength(1);
      failing.mockRestore();
      // The next pass has nothing new to clear but still removes what was left behind
      await pruneExpired({ files: fakeFiles, now: new Date() });
      expect(bucketKeys()).toHaveLength(0);
    });

    it('keeps the files of two passes that both failed while they overlapped', async () => {
      const first = await makeApp(guest);
      db.artifacts.find((a) => a.id === first.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      let failFirst: (error: Error) => void = () => undefined;
      const failing = jest
        .spyOn(fakeFiles, 'remove')
        .mockImplementationOnce(() => new Promise<void>((_, reject) => { failFirst = reject; }))
        .mockRejectedValueOnce(new Error('bucket down'));
      // The first pass waits on the bucket while a second one clears another artifact and fails too
      const slow = pruneExpired({ files: fakeFiles, now: new Date() });
      await new Promise((resolve) => setImmediate(resolve));
      const second = await makeApp(guest);
      db.artifacts.find((a) => a.id === second.artifact.id)!.expiresAt = new Date(Date.now() - 1000);
      await pruneExpired({ files: fakeFiles, now: new Date() });
      failFirst(new Error('bucket down'));
      await slow;
      failing.mockRestore();
      expect(bucketKeys()).toHaveLength(2);
      await pruneExpired({ files: fakeFiles, now: new Date() });
      expect(bucketKeys()).toHaveLength(0);
    });

    it('clears nothing when nothing has run out', async () => {
      await makeApp(guest);
      expect(await pruneExpired({ files: fakeFiles, now: new Date() })).toBe(0);
    });
  });
});
