import { NextRequest } from 'next/server';
import { POST as make } from '@/app/api/artifacts/route';
import { POST as inChat } from '@/app/api/artifacts/in-chat/route';
import { POST as chatList } from '@/app/api/artifacts/chat/route';
import { POST as change } from '@/app/api/artifacts/[id]/change/route';
import { POST as read } from '@/app/api/artifacts/[id]/read/route';
import { POST as open } from '@/app/api/artifacts/[id]/open/route';
import { POST as versions } from '@/app/api/artifacts/[id]/versions/route';
import { POST as code } from '@/app/api/artifacts/[id]/versions/[number]/route';
import { PUT as share } from '@/app/api/artifacts/[id]/share/route';
import { POST as picture } from '@/app/api/artifacts/[id]/versions/[number]/picture/route';
import { POST as publish } from '@/app/api/artifacts/[id]/publish/route';
import { POST as unpublish } from '@/app/api/artifacts/[id]/unpublish/route';
import { POST as restore } from '@/app/api/artifacts/[id]/restore/route';
import { POST as copy } from '@/app/api/artifacts/[id]/copy/route';
import { DELETE as remove } from '@/app/api/artifacts/[id]/route';
import { GET as mineOne } from '@/app/api/me/artifacts/[id]/route';
import { GET as privateFile } from '@/app/af/[token]/[number]/[name]/route';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy } from '@/lib/bot-privacy';
import { getSessionUser } from '@/lib/auth-session';
import { previewKey } from '@/lib/artifact-picture';
import { openByLink, resetPruneClock } from '@/lib/artifact-service';
import { addBot, addUser, db, legacyLink } from '../../helpers/artifacts-db';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../../helpers/artifacts-db').fakePrisma }));
jest.mock('@/lib/artifact-storage', () => ({ artifactFiles: jest.requireActual('../../helpers/artifacts-db').fakeFiles }));
jest.mock('@/lib/bot-access', () => ({ checkBotAccess: jest.fn() }));
jest.mock('@/lib/bot-privacy', () => ({ loadBotPrivacy: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));

/**
 * THE ACCESS MATRIX (Discover build brief 5, 10 Dec 2026). One place where every way of asking for an artifact meets every way an
 * artifact can be shared, so a change to Publish, Library or Discover cannot quietly widen who sees what.
 *
 * Agreed list: discover-plan-8-dec/discover-agreed-summary-v1-2.md "Release gates" (owner, stranger, same and other Brick owner, private and
 * shared chat, forwarded id, stale membership, explicit version, copy, tool output, media, direct address, the real reply audience), the
 * new rows of discover-review-and-library-v1-1.md section 4 item 2, and the access checks of October's 42 (consensus-A6.1, section 14:
 * the numbers are in the test names as "Oct #n").
 *
 * Read it as a table. ARTIFACTS (rows) are what one owner made and shared in every way there is today; ASKERS (columns) are the people and
 * Bricks who can come asking; each test below is one way of asking, and compares what EVERY asker gets for EVERY artifact with the table
 * written out next to it. A change that lets someone see more (or less) changes a line of that table, on purpose, in the PR that does it.
 *
 * Tests only, against the real routes and the real rules, with the in-memory database the other artifact tests use. Rows for the Library
 * and for Discover are `todo` until their pieces (briefs 2 and 3) land; each says which brief brings it.
 */

const BOT_TOKEN = 'test-bot-token';
const ADMIN_TOKEN = 'test-admin-token';
const ORBIT = 'https://orbit.example.test';
const BUCKET = 'files.example.test';
/** The bubble the artifacts were made in, another bubble, and the direct chat of the owner with the Brick that made them. */
const NEARBY = { kind: 'nearby', ref: 'bubble-1' };
const ELSEWHERE = { kind: 'nearby', ref: 'bubble-2' };
const DM = { kind: 'dm', ref: '!room:chat.example' };
const NOWHERE = '00000000-0000-4000-8000-000000000000';

/** What only the owner may ever read: the draft after what was published, and what was said about it. */
const PUBLIC_MARK = 'PUBLIC-MARKER';
const DRAFT_MARK = 'DRAFT-V2-SECRET';
const DRAFT_RENAME = 'Draft rename';
const DRAFT_CLIP = 'draft-clip.mp3';
const DRAFT_ASK = 'asked for the secret draft';

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Media = { name: string; type: string; bytes: Uint8Array };
type Chat = { kind: string; ref: string };

const person = (id: string) => ({ signedIn: true, identifier: `uuid-${id}`, name: id });
const guest = { signedIn: false, name: 'Visitor' };
type Who = ReturnType<typeof person> | typeof guest;
const viewer = (who: Who, inTheChat: boolean, chat: Chat | null = NEARBY) => ({ person: who, inChat: inTheChat, ...(chat ? { chat } : {}) });

const SONG: Media = { name: 'song.mp3', type: 'audio/mpeg', bytes: Uint8Array.from({ length: 300 }, (_, index) => index % 251) };
const CLIP: Media = { name: DRAFT_CLIP, type: 'audio/mpeg', bytes: Uint8Array.from({ length: 200 }, (_, index) => (index * 3) % 251) };

async function call(handler: unknown, body: unknown, options: { id?: string; number?: string; token?: string | null; method?: string; media?: Media[] } = {}) {
  const token = options.token === undefined ? ADMIN_TOKEN : options.token;
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  let payload: BodyInit;
  if (options.media?.length) {
    const form = new FormData();
    form.append('request', JSON.stringify(body));
    for (const file of options.media) form.append('media', new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.type }), file.name);
    payload = form;
  } else {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const request = new NextRequest('http://localhost:3333/api/artifacts', { method: options.method ?? 'POST', headers, body: payload });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id: options.id ?? '', number: options.number ?? '' }) });
  return { status: response.status, body: await response.json() };
}
type Answer = Awaited<ReturnType<typeof call>>;

// ---- What everyone can be called -----------------------------------------------------------------------------------------------------

/** The artifacts, by how each was shared. Every one has a version 1 (the one anyone may see, marked PUBLIC) and a draft version 2. */
const STATES = ['justYou', 'chat', 'linkNew', 'linkPublished', 'linkLegacy', 'publicPublished', 'publicUnpublished', 'linkUnpublished', 'expired'] as const;
type State = (typeof STATES)[number];
const WORLD = {} as Record<State, string>;
const titleOf = (state: State) => `Page ${state}`;
const draftTitleOf = (state: State) => `${DRAFT_RENAME} ${state}`;
const stateOf = (id: string): State => STATES.find((state) => WORLD[state] === id) as State;

const page = (state: State, mark: string) => `<html><body><h1>${titleOf(state)}</h1><p>${mark}</p><audio src="song.mp3"></audio></body></html>`;

/** A map from every artifact to what an asker gets for it: a version number when it opened, or the plain answer when it did not. */
type Seen = number | 'not_found' | 'kept_private' | 'version_not_found' | 'owner_only' | 'sign_in_required' | 'change_not_allowed' | 'not_allowed';
type SeenMap = Record<State, Seen>;
const everywhere = (seen: Seen): SeenMap => Object.fromEntries(STATES.map((state) => [state, seen])) as SeenMap;
const outcome = (answer: Answer): Seen => (answer.status === 200 ? (answer.body.version?.number ?? answer.body.versions?.[0]?.number ?? 200) : (answer.body.error as Seen));

/**
 * The three kinds of asker, for opening: its owner (everything but what ran out, however it is asked); people in the chat it was made in
 * right now (the latest of everything but someone else's "Just you"); and everyone else, who see only what its owner PUBLISHED, and only
 * for a link: a page shared by link from now on is not there until it is published (Publish round 2), nor is Public with nothing published,
 * nor is anything unpublished again; an older page whose link "shows every change" shows its latest until its owner publishes.
 */
const LATEST: SeenMap = { ...everywhere(2), expired: 'not_found' };
const OWNER_SEES: SeenMap = LATEST;
const INSIDE_SEES: SeenMap = { ...LATEST, justYou: 'kept_private' };
const OUTSIDE_SEES: SeenMap = { ...everywhere('not_found'), linkPublished: 1, publicPublished: 1, linkLegacy: 2 };

type Asker = { label: string; who: Who; view: ReturnType<typeof viewer>; sees: SeenMap; account: boolean };
const ASKERS: Asker[] = [
  { label: 'the owner, in the chat', who: person('owner'), view: viewer(person('owner'), true), sees: OWNER_SEES, account: true },
  { label: 'the owner, on You in Orbit (no chat named)', who: person('owner'), view: viewer(person('owner'), false, null), sees: OWNER_SEES, account: true },
  { label: 'the owner, in another chat the game vouches for', who: person('owner'), view: viewer(person('owner'), true, ELSEWHERE), sees: OWNER_SEES, account: true },
  { label: 'a friend in the chat', who: person('friend'), view: viewer(person('friend'), true), sees: INSIDE_SEES, account: true },
  { label: 'a friend whose membership went stale (the game says they left)', who: person('friend'), view: viewer(person('friend'), false), sees: OUTSIDE_SEES, account: true },
  { label: 'a friend in another chat, as they hold a forwarded id', who: person('friend'), view: viewer(person('friend'), true, ELSEWHERE), sees: OUTSIDE_SEES, account: true },
  { label: 'a signed-in stranger', who: person('stranger'), view: viewer(person('stranger'), false), sees: OUTSIDE_SEES, account: true },
  { label: 'the owner of the Brick that made it (not the owner of the artifact)', who: person('brickowner'), view: viewer(person('brickowner'), false), sees: OUTSIDE_SEES, account: true },
  { label: "the owner of another person's Brick", who: person('otherbrick'), view: viewer(person('otherbrick'), false), sees: OUTSIDE_SEES, account: true },
  { label: 'a guest with no account', who: guest, view: viewer(guest, false), sees: OUTSIDE_SEES, account: false },
];

/** Everything that was the same for an id that is not there, so an answer tells nobody which of the reasons it was. */
async function nothingThere(handler: unknown, body: unknown, options: { number?: string; method?: string; token?: string } = {}) {
  return call(handler, body, { ...options, id: NOWHERE });
}

// ---- Building the world once -----------------------------------------------------------------------------------------------------------

const env = { bot: process.env.BOT_SERVICE_TOKEN, admin: process.env.ADMIN_API_TOKEN, orbit: process.env.NEXT_PUBLIC_API_URL, adminUrl: process.env.ADMIN_API_URL };
const restoreEnv = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

const owner = person('owner');
const asOwner = { botId: 'bot1', person: owner, chat: NEARBY };

async function makeIn(state: State, chat: Chat = NEARBY): Promise<string> {
  const res = await call(make, { botId: 'bot1', person: owner, chat, title: titleOf(state), kind: 'page', content: page(state, PUBLIC_MARK) }, { token: BOT_TOKEN, media: [SONG] });
  expect(res.status).toBe(200);
  return res.body.artifact.id as string;
}

/** The owner asks the Brick for the draft: a new version 2 under a new name, with a new file of its own beside it. */
async function draft(state: State) {
  const res = await call(
    change,
    { ...asOwner, title: draftTitleOf(state), content: page(state, DRAFT_MARK), summary: DRAFT_ASK },
    { id: WORLD[state], token: BOT_TOKEN, media: [CLIP] },
  );
  expect(res.status).toBe(200);
  expect(res.body.artifact.version).toBe(2);
}

const shareAs = async (id: string, openScope: string, who: Who = owner) => {
  const res = await call(share, { viewer: viewer(who, true), openScope }, { id, method: 'PUT' });
  expect(res.status).toBe(200);
};
const publishAs = async (id: string, version: number) => {
  const res = await call(publish, { viewer: viewer(owner, true), version }, { id });
  expect(res.status).toBe(200);
};

async function buildWorld() {
  // "Just you": changed first, then made private
  WORLD.justYou = await makeIn('justYou');
  await draft('justYou');
  await shareAs(WORLD.justYou, 'me');
  // Shared with the chat only (how everything is made)
  WORLD.chat = await makeIn('chat');
  await draft('chat');
  // Shared by link from now on, never published
  WORLD.linkNew = await makeIn('linkNew');
  await draft('linkNew');
  await shareAs(WORLD.linkNew, 'link');
  // Shared by link, version 1 published, then a draft
  WORLD.linkPublished = await makeIn('linkPublished');
  await shareAs(WORLD.linkPublished, 'link');
  await publishAs(WORLD.linkPublished, 1);
  await draft('linkPublished');
  // An older page whose link shows every change
  WORLD.linkLegacy = await makeIn('linkLegacy');
  await draft('linkLegacy');
  await shareAs(WORLD.linkLegacy, 'link');
  legacyLink(WORLD.linkLegacy);
  // Public, version 1 published, then a draft
  WORLD.publicPublished = await makeIn('publicPublished');
  await shareAs(WORLD.publicPublished, 'public');
  await publishAs(WORLD.publicPublished, 1);
  await draft('publicPublished');
  // Public, nothing published
  WORLD.publicUnpublished = await makeIn('publicUnpublished');
  await draft('publicUnpublished');
  await shareAs(WORLD.publicUnpublished, 'public');
  // Published, then taken back
  WORLD.linkUnpublished = await makeIn('linkUnpublished');
  await shareAs(WORLD.linkUnpublished, 'link');
  await publishAs(WORLD.linkUnpublished, 1);
  await draft('linkUnpublished');
  const taken = await call(unpublish, { viewer: viewer(owner, true) }, { id: WORLD.linkUnpublished });
  expect(taken.status).toBe(200);
  // Published, then its time ran out (a guest's day, or an expiry of any kind): gone for everyone, its owner too
  WORLD.expired = await makeIn('expired');
  await shareAs(WORLD.expired, 'link');
  await publishAs(WORLD.expired, 1);
  await draft('expired');
  const row = db.artifacts.find((artifact) => artifact.id === WORLD.expired)!;
  row.expiresAt = new Date(Date.now() - 60_000);
}

/** A copy of the whole stored world, to see that a refused call changed nothing. */
const stored = () => JSON.stringify({ artifacts: db.artifacts, versions: db.versions, files: [...db.files.keys()].sort(), passes: db.passes.length });

const answersFor = async (run: (state: State) => Promise<Answer>): Promise<SeenMap> => {
  const map = {} as SeenMap;
  for (const state of STATES) map[state] = outcome(await run(state));
  return map;
};

/** The words an answer must never hold for someone who is not shown the draft, whatever they asked for. */
function noDraft(answer: Answer) {
  const text = JSON.stringify(answer.body);
  for (const word of [DRAFT_MARK, DRAFT_RENAME, DRAFT_CLIP, DRAFT_ASK]) expect(text).not.toContain(word);
}

describe('the artifact access matrix', () => {
  beforeAll(async () => {
    process.env.BOT_SERVICE_TOKEN = BOT_TOKEN;
    process.env.ADMIN_API_TOKEN = ADMIN_TOKEN;
    process.env.NEXT_PUBLIC_API_URL = ORBIT;
    delete process.env.ADMIN_API_URL;
    db.reset();
    resetPruneClock();
    for (const id of ['owner', 'friend', 'stranger', 'brickowner', 'otherbrick']) addUser(id);
    addBot('bot1', 'Brick');
    addBot('bot2', 'Pixel');
    (checkBotAccess as jest.Mock).mockReset().mockResolvedValue({ allowed: true, code: 'allowed', reason: null });
    (loadBotPrivacy as jest.Mock).mockReset().mockResolvedValue({ universeHides: false, choice: 'follow', hidden: false });
    await buildWorld();
  });
  afterAll(() => {
    restoreEnv('BOT_SERVICE_TOKEN', env.bot);
    restoreEnv('ADMIN_API_TOKEN', env.admin);
    restoreEnv('NEXT_PUBLIC_API_URL', env.orbit);
    restoreEnv('ADMIN_API_URL', env.adminUrl);
  });
  beforeEach(() => {
    (checkBotAccess as jest.Mock).mockReset().mockResolvedValue({ allowed: true, code: 'allowed', reason: null });
    (loadBotPrivacy as jest.Mock).mockReset().mockResolvedValue({ universeHides: false, choice: 'follow', hidden: false });
  });

  it('is built the way the table says: every artifact exists, and the owner made each in its chat', () => {
    for (const state of STATES) {
      const row = db.artifacts.find((artifact) => artifact.id === WORLD[state]);
      expect(row).toBeDefined();
      expect(row!.chatRef).toBe(NEARBY.ref);
      expect(row!.latestVersion).toBe(2);
    }
    expect(db.artifacts.find((artifact) => artifact.id === WORLD.justYou)!.openScope).toBe('me');
    expect(db.artifacts.find((artifact) => artifact.id === WORLD.linkNew)!.followsLatest).toBe(false);
    expect(db.artifacts.find((artifact) => artifact.id === WORLD.linkLegacy)!.followsLatest).toBe(true);
  });

  // ---- The game opens it ---------------------------------------------------------------------------------------------------------

  describe('opening (the game): Oct #1, #18, #22, #33, #36', () => {
    it.each(ASKERS)('$label', async ({ view, sees }) => {
      expect(await answersFor((state) => call(open, { viewer: view }, { id: WORLD[state] }))).toEqual(sees);
    });

    it('tells nobody which of the reasons it was: every refusal for someone who may not open it is the one for an id that is not there', async () => {
      const gone = await nothingThere(open, { viewer: viewer(person('stranger'), false) });
      expect(gone.status).toBe(404);
      for (const asker of ASKERS.filter((one) => one.view.inChat === false || one.sees === OUTSIDE_SEES)) {
        for (const state of STATES) {
          if (OUTSIDE_SEES[state] !== 'not_found' || asker.sees !== OUTSIDE_SEES) continue;
          const answer = await call(open, { viewer: asker.view }, { id: WORLD[state] });
          expect(answer).toEqual(gone);
        }
      }
    });

    it('tells someone in the chat it was made in only that its owner keeps it private, and nobody else even that', async () => {
      const inside = await call(open, { viewer: viewer(person('friend'), true) }, { id: WORLD.justYou });
      expect(inside.status).toBe(404);
      expect(inside.body.error).toBe('kept_private');
      for (const asker of ASKERS.filter((one) => one.sees === OUTSIDE_SEES)) {
        const outside = await call(open, { viewer: asker.view }, { id: WORLD.justYou });
        expect(outside.body.error).toBe('not_found');
      }
    });

    it('shows an outsider what was published and nothing of the draft: not its text, its new name, its files, what was asked or its number', async () => {
      for (const state of ['linkPublished', 'publicPublished'] as const) {
        for (const asker of ASKERS.filter((one) => one.sees === OUTSIDE_SEES)) {
          const answer = await call(open, { viewer: asker.view }, { id: WORLD[state] });
          expect(answer.status).toBe(200);
          noDraft(answer);
          expect(answer.body.version.number).toBe(1);
          expect(answer.body.artifact.version).toBe(1);
          expect(answer.body.artifact.title).toBe(titleOf(state));
          expect(answer.body.version.title).toBe(titleOf(state));
          expect(answer.body.version.askedByName).toBeNull();
          expect(answer.body.version.summary).toBeNull();
          expect(answer.body.version.media.map((file: { name: string }) => file.name)).toEqual(['song.mp3']);
          // What a visitor may do is nothing but look and copy
          expect(answer.body.you.owner).toBe(false);
          expect(answer.body.you.manage).toBe(false);
          expect(answer.body.you.change).toBe(false);
        }
      }
    });

    it('shows its owner and the people in its chat the draft, as they always saw the latest (Oct #19)', async () => {
      for (const label of ['the owner, in the chat', 'a friend in the chat']) {
        const asker = ASKERS.find((one) => one.label === label)!;
        const answer = await call(open, { viewer: asker.view }, { id: WORLD.linkPublished });
        expect(answer.body.version.number).toBe(2);
        expect(answer.body.artifact.title).toBe(draftTitleOf('linkPublished'));
        expect(answer.body.version.media.map((file: { name: string }) => file.name).sort()).toEqual([DRAFT_CLIP, 'song.mp3'].sort());
      }
    });
  });

  // ---- Explicit versions ------------------------------------------------------------------------------------------------------------

  describe('a version asked for by number: Oct #18, #33, #35', () => {
    it.each(ASKERS)('opening version 1: $label', async ({ view, sees }) => {
      const expected = Object.fromEntries(STATES.map((state) => [state, typeof sees[state] === 'number' ? 1 : sees[state]])) as SeenMap;
      expect(await answersFor((state) => call(open, { viewer: view, version: 1 }, { id: WORLD[state] }))).toEqual(expected);
    });

    it.each(ASKERS)('opening version 2, the draft: $label', async ({ view, sees }) => {
      // Whoever sees the latest may name it; someone shown what was published is told there is no such version, never that it exists
      const expected = Object.fromEntries(STATES.map((state) => [state, sees[state] === 1 ? 'version_not_found' : sees[state]])) as SeenMap;
      expect(await answersFor((state) => call(open, { viewer: view, version: 2 }, { id: WORLD[state] }))).toEqual(expected);
    });

    it.each(ASKERS)('the list of versions: $label', async ({ view, sees }) => {
      const numbers = async (state: State) => {
        const answer = await call(versions, { viewer: view }, { id: WORLD[state] });
        noDraftUnlessShown(answer, sees[state]);
        return answer.status === 200 ? (answer.body.versions as { number: number }[]).map((one) => one.number) : (answer.body.error as Seen);
      };
      const got = {} as Record<State, number[] | Seen>;
      for (const state of STATES) got[state] = await numbers(state);
      const expected = Object.fromEntries(STATES.map((state) => [state, typeof sees[state] === 'number' ? (sees[state] === 1 ? [1] : [2, 1]) : sees[state]])) as Record<State, number[] | Seen>;
      expect(got).toEqual(expected);
    });

    it.each(ASKERS)('the code of version 2: $label', async ({ view, sees }) => {
      const got = await answersFor((state) => call(code, { viewer: view }, { id: WORLD[state], number: '2' }));
      const expected = Object.fromEntries(STATES.map((state) => [state, sees[state] === 1 ? 'version_not_found' : sees[state]])) as SeenMap;
      expect(got).toEqual(expected);
    });

    it.each(ASKERS)('the code of version 1: $label', async ({ view, sees }) => {
      const got = await answersFor((state) => call(code, { viewer: view }, { id: WORLD[state], number: '1' }));
      const expected = Object.fromEntries(STATES.map((state) => [state, typeof sees[state] === 'number' ? 1 : sees[state]])) as SeenMap;
      expect(got).toEqual(expected);
    });

    it('never answers with the draft to someone who is shown what was published, whatever they ask for', async () => {
      for (const asker of ASKERS.filter((one) => one.sees === OUTSIDE_SEES)) {
        for (const state of ['linkPublished', 'publicPublished'] as const) {
          for (const [handler, extra, number] of [
            [open, {}, ''],
            [open, { version: 2 }, ''],
            [versions, {}, ''],
            [code, {}, '1'],
            [code, {}, '2'],
          ] as const) {
            noDraft(await call(handler, { viewer: asker.view, ...extra }, { id: WORLD[state], number }));
          }
        }
      }
    });
  });

  /** A refusal or an answer for someone shown only what was published never holds the draft; others may. */
  function noDraftUnlessShown(answer: Answer, seen: Seen) {
    if (seen === 1 || typeof seen === 'string') noDraft(answer);
  }

  // ---- The picture on a chat card -----------------------------------------------------------------------------------------------------------

  describe('the picture of a version, for its chat card: who may open it, and nobody else', () => {
    let service: jest.SpyInstance;
    beforeEach(() => {
      process.env.ARTIFACT_PICTURES_URL = 'http://pictures:3000';
      // A completed job has stored a different still and clip for every version. No read starts a render.
      for (const row of db.versions) {
        const card = previewKey(row.fileKey, 'card');
        const clip = previewKey(row.fileKey, 'clip');
        row.pictures = { card, clip };
        db.files.set(card, Uint8Array.from([row.number]));
      }
      service = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(Uint8Array.from([9])));
    });
    afterEach(() => {
      delete process.env.ARTIFACT_PICTURES_URL;
      service.mockRestore();
    });

    it.each(ASKERS)('versions 1 and 2: $label', async ({ view, sees }) => {

      for (const number of [1, 2]) {
        const got = {} as Record<State, string>;
        for (const state of STATES) {
          const answer = await call(picture, { viewer: view }, { id: WORLD[state], number: String(number) });
          got[state] = answer.status !== 200 ? (answer.body.error as string) : answer.body.picture ? 'picture' : 'no picture';
          if (answer.status === 200) {
            const row = db.versions.find((v) => v.artifactId === WORLD[state] && v.number === number)!;
            expect(answer.body.pictures.card).toEqual(answer.body.picture);
            if (state === 'justYou') {
              expect(answer.body.picture).toEqual('data:image/webp;base64,' + Buffer.from([number]).toString('base64'));
              expect(answer.body.pictures.clip).toBeNull();
            } else {
              expect(answer.body.picture).toContain(previewKey(row.fileKey, 'card'));
              expect(answer.body.pictures.clip).toContain(previewKey(row.fileKey, 'clip'));
            }
          } else {
            expect(answer.body).not.toHaveProperty('pictures');
          }
        }
        const expected = Object.fromEntries(
          STATES.map((state) => {
            const seen = sees[state];
            if (number === 2 && seen === 1) return [state, 'version_not_found'];
            if (typeof seen === 'number') return [state, 'picture'];
            return [state, seen];
          }),
        ) as Record<State, string>;
        expect({ number, got }).toEqual({ number, got: expected });
      }
      expect(service).not.toHaveBeenCalled();
    });
  });

  // ---- The page anyone with the link opens, with no account -----------------------------------------------------------------------------

  describe('the link page, with no sign-in (/a/:id): Oct #12, #18, #22, #36', () => {
    it('shows only what a visitor is shown: the published version of a link, the latest of an older link, and nothing else', async () => {
      const got = {} as Record<State, number | string>;
      for (const state of STATES) {
        try {
          const found = await openByLink(WORLD[state]);
          got[state] = found.version;
        } catch (error) {
          got[state] = (error as { code?: string }).code ?? 'broke';
        }
      }
      expect(got).toEqual({ ...everywhere('not_found'), linkPublished: 1, publicPublished: 1, linkLegacy: 2 });
    });

    it('never holds the draft, its new name or its files for a published page, and gives an id that is not there the same answer as a private one', async () => {
      for (const state of ['linkPublished', 'publicPublished'] as const) {
        const found = await openByLink(WORLD[state]);
        expect(found.title).toBe(titleOf(state));
        expect(JSON.stringify(found)).not.toContain(DRAFT_RENAME);
        expect(JSON.stringify(found)).not.toContain(DRAFT_MARK);
      }
      const nowhere = await openByLink(NOWHERE).catch((error) => error);
      for (const state of ['justYou', 'chat', 'linkNew', 'publicUnpublished', 'linkUnpublished', 'expired'] as const) {
        const refused = await openByLink(WORLD[state]).catch((error) => error);
        expect({ code: refused.code, status: refused.status, message: refused.message }).toEqual({ code: nowhere.code, status: nowhere.status, message: nowhere.message });
      }
    });

    it('fails closed when the published version is gone: not available, never the latest in its place (Oct #36)', async () => {
      const keep = db.versions.filter((version) => version.artifactId === WORLD.publicPublished && version.number === 1);
      db.versions = db.versions.filter((version) => !keep.includes(version)) as typeof db.versions;
      try {
        await expect(openByLink(WORLD.publicPublished)).rejects.toMatchObject({ code: 'not_found' });
        // And the same for everything that asks as someone who is shown what was published
        const stranger = viewer(person('stranger'), false);
        expect((await call(open, { viewer: stranger }, { id: WORLD.publicPublished })).body.error).toBe('not_found');
        expect((await call(read, { botId: 'bot2', person: person('stranger'), chat: ELSEWHERE, referencedArtifactIds: [WORLD.publicPublished] }, { id: WORLD.publicPublished, token: BOT_TOKEN })).body.error).toBe('not_found');
        // Its owner is not locked out of what is still there
        expect((await call(open, { viewer: viewer(owner, true) }, { id: WORLD.publicPublished })).body.version.number).toBe(2);
      } finally {
        db.versions.push(...keep);
      }
    });
  });

  // ---- You in Orbit --------------------------------------------------------------------------------------------------------------------

  describe('your own artifacts on You in Orbit (/api/me/artifacts/:id)', () => {
    const openMine = async (userId: string | null, id: string) => {
      (getSessionUser as jest.Mock).mockResolvedValue(userId ? { id: userId, uuid: `uuid-${userId}`, email: `${userId}@example.com`, name: userId } : null);
      const response = await mineOne(new NextRequest(`http://localhost:3333/api/me/artifacts/${id}`), { params: Promise.resolve({ id }) });
      return { status: response.status, body: await response.json() };
    };

    it('opens every artifact of its owner but one that ran out, and nobody else opens any of them there, even one shared by link', async () => {
      for (const state of STATES) {
        const own = await openMine('owner', WORLD[state]);
        expect(own.status).toBe(state === 'expired' ? 404 : 200);
        for (const other of ['friend', 'stranger', 'brickowner', 'otherbrick']) {
          const answer = await openMine(other, WORLD[state]);
          expect({ state, status: answer.status }).toEqual({ state, status: 404 });
          expect(JSON.stringify(answer.body)).not.toContain(PUBLIC_MARK);
        }
        expect((await openMine(null, WORLD[state])).status).toBe(401);
      }
    });
  });

  // ---- Copy -----------------------------------------------------------------------------------------------------------------------------

  describe('make a copy: Oct #18, #34', () => {
    const copyAs = (view: ReturnType<typeof viewer>, state: State, version?: number) => call(copy, { viewer: view, ...(version ? { version } : {}) }, { id: WORLD[state] });
    /** A copy is its own artifact at version 1; what it was copied from is said by its summary. */
    const copied = (answer: Answer): Seen => (answer.status === 200 ? Number(/^Copy of version (\d+)$/.exec(answer.body.version.summary)![1]) : (answer.body.error as Seen));

    it.each(ASKERS.filter((one) => one.account))('copies what $label is shown, and nothing more', async ({ view, sees }) => {
      const before = db.artifacts.length;
      const got = {} as SeenMap;
      for (const state of STATES) got[state] = copied(await copyAs(view, state));
      expect(got).toEqual(sees);
      // One copy for each artifact it opened, none for the rest
      expect(db.artifacts.length - before).toBe(STATES.filter((state) => typeof sees[state] === 'number').length);
    });

    it.each(ASKERS.filter((one) => one.account && one.sees === OUTSIDE_SEES))('hands $label the published words, never the draft, and under the published name', async ({ view }) => {
      for (const state of ['linkPublished', 'publicPublished'] as const) {
        const answer = await copyAs(view, state);
        expect(answer.status).toBe(200);
        noDraft(answer);
        expect(answer.body.artifact.title).toBe(titleOf(state));
        expect(answer.body.version.summary).toBe('Copy of version 1');
        const stored = db.versions.find((version) => version.artifactId === answer.body.artifact.id);
        expect(String(db.files.get(stored!.fileKey))).toContain(PUBLIC_MARK);
        expect(String(db.files.get(stored!.fileKey))).not.toContain(DRAFT_MARK);
      }
    });

    it('tells a guest to sign in first, for an artifact that is there and for one that is not, so the answer says nothing about either', async () => {
      const ask = viewer(guest, false);
      const nowhere = await nothingThere(copy, { viewer: ask });
      expect(nowhere.status).toBe(403);
      expect(nowhere.body.error).toBe('sign_in_required');
      for (const state of STATES) expect(await copyAs(ask, state)).toEqual(nowhere);
    });

    it('refuses a draft version to someone shown what was published: no copy is made', async () => {
      const before = db.artifacts.length;
      for (const asker of ASKERS.filter((one) => one.account && one.sees === OUTSIDE_SEES)) {
        const answer = await copyAs(asker.view, 'publicPublished', 2);
        expect(answer.body.error).toBe('version_not_found');
      }
      expect(db.artifacts.length).toBe(before);
    });

    it('makes a copy of a "Just you" artifact "Just you", and a copy is never open to the chat or the link of what it came from (Oct #34)', async () => {
      const mine = await copyAs(viewer(owner, true), 'justYou');
      expect(mine.status).toBe(200);
      expect(db.artifacts.find((artifact) => artifact.id === mine.body.artifact.id)!.openScope).toBe('me');
      // A copy sits in no chat: its maker alone opens it until they share it, not the owner of the original, not the chat
      const theirs = await copyAs(viewer(person('stranger'), false), 'publicPublished');
      for (const asker of ASKERS.filter((one) => one.label !== 'a signed-in stranger')) {
        const answer = await call(open, { viewer: asker.view }, { id: theirs.body.artifact.id });
        expect({ asker: asker.label, status: answer.status }).toEqual({ asker: asker.label, status: 404 });
      }
      expect((await call(open, { viewer: viewer(person('stranger'), false) }, { id: theirs.body.artifact.id })).status).toBe(200);
    });
  });

  // ---- Lists ---------------------------------------------------------------------------------------------------------------------------

  describe("a chat's list of artifacts (the game): Oct #13, #27, #31", () => {
    const idsOf = (answer: Answer) => (answer.body.artifacts as { id: string }[]).map((one) => stateOf(one.id)).sort();
    const sorted = (states: State[]) => [...states].sort();
    const listFor = (view: ReturnType<typeof viewer>) => call(chatList, { viewer: view });

    it('lists for its owner everything it made there, "Just you" too, and nothing that ran out', async () => {
      const everything = STATES.filter((state) => state !== 'expired');
      expect(idsOf(await listFor(viewer(owner, true)))).toEqual(sorted([...everything]));
    });

    it('lists for the people in the chat everything but someone else\'s "Just you", and nothing that ran out', async () => {
      const shown = STATES.filter((state) => state !== 'expired' && state !== 'justYou');
      expect(idsOf(await listFor(viewer(person('friend'), true)))).toEqual(sorted([...shown]));
    });

    it.each(ASKERS.filter((one) => one.sees === OUTSIDE_SEES && one.view.chat === NEARBY))('lists for $label only what was published (or an older link that shows every change), under the published name', async ({ view }) => {
      const answer = await listFor(view);
      expect(idsOf(answer)).toEqual(sorted(['linkPublished', 'publicPublished', 'linkLegacy']));
      // An older link that shows every change shows its latest, as it always did; everything published is the published words only
      noDraft({ ...answer, body: { artifacts: (answer.body.artifacts as { id: string }[]).filter((one) => stateOf(one.id) !== 'linkLegacy') } });
      for (const one of answer.body.artifacts as { id: string; version: number; title: string }[]) {
        const state = stateOf(one.id);
        if (state === 'linkLegacy') continue;
        expect({ state, version: one.version, title: one.title }).toEqual({ state, version: 1, title: titleOf(state) });
      }
    });

    it('lists nothing of this chat for a chat that is not the one it was made in', async () => {
      for (const asker of ASKERS) {
        const answer = await listFor(viewer(asker.who, true, ELSEWHERE));
        expect({ asker: asker.label, ids: idsOf(answer) }).toEqual({ asker: asker.label, ids: [] });
      }
    });

    it('lists a deleted artifact for nobody, and stops opening it (Oct #27)', async () => {
      const id = await makeIn('linkPublished');
      await shareAs(id, 'link');
      await publishAs(id, 1);
      const everyone = [viewer(owner, true), viewer(person('friend'), true), viewer(person('stranger'), false), viewer(guest, false)];
      for (const view of everyone) expect((await listFor(view)).body.artifacts.map((one: { id: string }) => one.id)).toContain(id);
      expect((await call(remove, { viewer: viewer(owner, true) }, { id, method: 'DELETE' })).status).toBe(200);
      for (const view of everyone) {
        expect((await listFor(view)).body.artifacts.map((one: { id: string }) => one.id)).not.toContain(id);
        expect((await call(open, { viewer: view }, { id })).status).toBe(404);
      }
      expect((await openByLink(id).catch((error) => error)).code).toBe('not_found');
    });
  });

  // ---- The Brick, asking as the person ----------------------------------------------------------------------------------------------------

  describe('a Brick reading as the person who asked: Oct #34, and forwarded ids, tool output, direct address', () => {
    type BotAsker = { label: string; who: Who; bot: string; chat: Chat; refs: boolean; sees: SeenMap; everyone?: boolean };
    const readAs = (asker: BotAsker, state: State, extra: object = {}) =>
      call(
        read,
        { botId: asker.bot, person: asker.who, chat: asker.chat, ...(asker.refs ? { referencedArtifactIds: [WORLD[state]] } : {}), ...(asker.everyone ? { everyoneHere: true } : {}), ...extra },
        { id: WORLD[state], token: BOT_TOKEN },
      );

    // What the bot may reach: this chat's, and beyond it only what the person pointed at (a pasted link) or the owner's own from this Brick
    const BOTS: BotAsker[] = [
      { label: "the owner asking the Brick that made it, in the chat", who: owner, bot: 'bot1', chat: NEARBY, refs: false, sees: OWNER_SEES },
      { label: 'the owner asking the Brick that made it, in their direct chat, with no link pasted', who: owner, bot: 'bot1', chat: DM, refs: false, sees: OWNER_SEES },
      { label: "the owner asking another person's Brick in another chat, with no link pasted", who: owner, bot: 'bot2', chat: ELSEWHERE, refs: false, sees: everywhere('not_found') },
      { label: "the owner asking another Brick in another chat, with the link pasted", who: owner, bot: 'bot2', chat: ELSEWHERE, refs: true, sees: OWNER_SEES },
      { label: 'a friend in the chat', who: person('friend'), bot: 'bot1', chat: NEARBY, refs: false, sees: INSIDE_SEES },
      { label: "a friend in another chat, with no link pasted (an id a tool result mentioned is not a pasted link: the bot server never sends it)", who: person('friend'), bot: 'bot1', chat: ELSEWHERE, refs: false, sees: everywhere('not_found') },
      { label: 'a friend in another chat, with the link pasted (a forwarded id)', who: person('friend'), bot: 'bot2', chat: ELSEWHERE, refs: true, sees: OUTSIDE_SEES },
      { label: 'a friend in their own direct chat with the Brick that made it, with the link pasted', who: person('friend'), bot: 'bot1', chat: { kind: 'dm', ref: '!friend:chat.example' }, refs: true, sees: OUTSIDE_SEES },
      { label: 'the owner of the Brick that made it, asking it in another chat, with no link pasted', who: person('brickowner'), bot: 'bot1', chat: ELSEWHERE, refs: false, sees: everywhere('not_found') },
      { label: 'the owner of the Brick that made it, asking it in another chat, with the link pasted', who: person('brickowner'), bot: 'bot1', chat: ELSEWHERE, refs: true, sees: OUTSIDE_SEES },
      { label: "the owner of another person's Brick, with the link pasted", who: person('otherbrick'), bot: 'bot2', chat: ELSEWHERE, refs: true, sees: OUTSIDE_SEES },
      { label: 'a guest, with the link pasted', who: guest, bot: 'bot2', chat: ELSEWHERE, refs: true, sees: OUTSIDE_SEES },
    ];

    it.each(BOTS)('reads for $label', async (asker) => {
      const got = await answersFor((state) => readAs(asker, state));
      expect(got).toEqual(asker.sees);
    });

    it.each(BOTS.filter((one) => one.sees === OUTSIDE_SEES))('is given the published words only, never the draft, when it reads for $label', async (asker) => {
      for (const state of ['linkPublished', 'publicPublished'] as const) {
        const answer = await readAs(asker, state);
        expect(answer.status).toBe(200);
        noDraft(answer);
        expect(answer.body.content).toContain(PUBLIC_MARK);
        expect(answer.body.version.askedByName).toBeNull();
        // And the draft by number is no more there than for the person (Oct #34)
        const explicit = await readAs(asker, state, { version: 2 });
        expect(explicit.body.error).toBe('version_not_found');
        noDraft(explicit);
      }
    });

    it('never answers for "Just you" except to its owner, in front of other people or not, and never names the file', async () => {
      for (const asker of BOTS) {
        const answer = await readAs(asker, 'justYou');
        if (asker.sees.justYou === 2) continue;
        expect(JSON.stringify(answer.body)).not.toContain(PUBLIC_MARK);
        expect(JSON.stringify(answer.body)).not.toContain(BUCKET);
      }
    });

    it('reads, for a reply other people in the chat read too, as someone in the chat who owns nothing (the real audience of the reply)', async () => {
      const forEveryone = (who: Who, chat: Chat, refs: boolean): BotAsker => ({ label: '', who, bot: 'bot1', chat, refs, everyone: true, sees: everywhere('not_found') });
      // In the chat: the owner's "Just you" is not read out to others, and everything else is read as a person in the chat reads it
      const inTheChat = await answersFor((state) => readAs(forEveryone(owner, NEARBY, false), state));
      expect(inTheChat).toEqual(INSIDE_SEES);
      // From another chat, with the link pasted: only what any visitor is shown, even to the owner (what they own is not what the room may read)
      const fromElsewhere = await answersFor((state) => readAs(forEveryone(owner, ELSEWHERE, true), state));
      expect(fromElsewhere).toEqual(OUTSIDE_SEES);
      // Without a pasted link nothing outside the chat is read
      expect(await answersFor((state) => readAs(forEveryone(owner, ELSEWHERE, false), state))).toEqual(everywhere('not_found'));
    });

    it('lists, for a Brick in the chat, only what its person may open there, and in a direct chat only what this Brick made for them', async () => {
      const listed = async (who: Who, bot: string, chat: Chat, everyone = false) => {
        const answer = await call(inChat, { botId: bot, person: who, chat, ...(everyone ? { everyoneHere: true } : {}) }, { token: BOT_TOKEN });
        expect(answer.status).toBe(200);
        // A list names no content, no file and no address
        expect(JSON.stringify(answer.body)).not.toContain(PUBLIC_MARK);
        expect(JSON.stringify(answer.body)).not.toContain(BUCKET);
        return (answer.body.artifacts as { id: string }[]).map((one) => stateOf(one.id)).sort();
      };
      const notExpired = STATES.filter((state) => state !== 'expired');
      expect(await listed(owner, 'bot1', NEARBY)).toEqual([...notExpired].sort());
      expect(await listed(person('friend'), 'bot1', NEARBY)).toEqual(notExpired.filter((state) => state !== 'justYou').sort());
      expect(await listed(owner, 'bot1', NEARBY, true)).toEqual(notExpired.filter((state) => state !== 'justYou').sort());
      // In their direct chat with the Brick that made it, the owner finds what it made for them elsewhere; nobody else finds it there
      expect(await listed(owner, 'bot1', DM)).toEqual([...notExpired].sort());
      expect(await listed(person('friend'), 'bot1', DM)).toEqual([]);
      expect(await listed(owner, 'bot2', DM)).toEqual([]);
      expect(await listed(person('stranger'), 'bot1', ELSEWHERE)).toEqual([]);
      expect(await listed(guest, 'bot1', DM)).toEqual([]);
    });

    it('turns away a person the Brick may not talk to, before anything is read, with no part of the artifact in the answer', async () => {
      (checkBotAccess as jest.Mock).mockResolvedValue({ allowed: false, code: 'not_allowed', reason: 'Not for you.' });
      for (const state of STATES) {
        const answer = await readAs(BOTS[0], state);
        expect(answer.status).toBe(403);
        expect(JSON.stringify(answer.body)).not.toContain(PUBLIC_MARK);
        expect(JSON.stringify(answer.body)).not.toContain(titleOf(state));
      }
      (checkBotAccess as jest.Mock).mockResolvedValue(null);
      expect((await readAs(BOTS[0], 'chat')).status).toBe(404);
    });

    it('wants the Brick\'s own token: the game\'s token and no token read nothing', async () => {
      for (const token of [null, 'wrong']) {
        const answer = await call(read, { botId: 'bot1', person: owner, chat: NEARBY }, { id: WORLD.chat, token });
        expect(answer.status).toBe(401);
        expect(JSON.stringify(answer.body)).not.toContain(PUBLIC_MARK);
      }
    });
  });

  // ---- Who may change, and who may do anything to the sharing ----------------------------------------------------------------------------------

  describe('changing, sharing and taking away: only its owner; Oct #21', () => {
    const NOT_OWNER = ASKERS.filter((one) => one.label !== 'the owner, in the chat' && !one.label.startsWith('the owner'));

    /**
     * What a person who is not the owner is told for an artifact they could not open is the answer for an id that is not there, and
     * for one they can open that it is not theirs to do. Every call is made with a body of the same shape, so only the artifact differs.
     */
    const ops: { name: string; run: (view: ReturnType<typeof viewer>, id: string) => Promise<Answer>; nowhere: (view: ReturnType<typeof viewer>) => Promise<Answer> }[] = [
      { name: 'share it by link', run: (view, id) => call(share, { viewer: view, openScope: 'public' }, { id, method: 'PUT' }), nowhere: (view) => nothingThere(share, { viewer: view, openScope: 'public' }, { method: 'PUT' }) },
      { name: 'share it just with themselves', run: (view, id) => call(share, { viewer: view, openScope: 'me' }, { id, method: 'PUT' }), nowhere: (view) => nothingThere(share, { viewer: view, openScope: 'me' }, { method: 'PUT' }) },
      { name: 'publish it', run: (view, id) => call(publish, { viewer: view, version: 2 }, { id }), nowhere: (view) => nothingThere(publish, { viewer: view, version: 2 }) },
      { name: 'unpublish it', run: (view, id) => call(unpublish, { viewer: view }, { id }), nowhere: (view) => nothingThere(unpublish, { viewer: view }) },
      { name: 'restore an older version', run: (view, id) => call(restore, { viewer: view, number: 1 }, { id }), nowhere: (view) => nothingThere(restore, { viewer: view, number: 1 }) },
      { name: 'delete it', run: (view, id) => call(remove, { viewer: view }, { id, method: 'DELETE' }), nowhere: (view) => nothingThere(remove, { viewer: view }, { method: 'DELETE' }) },
    ];

    it.each(ops)('refuses everyone but its owner when they $name, and changes nothing', async ({ run }) => {
      const before = stored();
      for (const asker of NOT_OWNER) {
        const got = await answersFor((state) => run(asker.view, WORLD[state]));
        const expected = Object.fromEntries(
          STATES.map((state) => {
            if (typeof asker.sees[state] === 'number') return [state, 'owner_only'];
            if (asker.sees[state] === 'kept_private') return [state, 'kept_private'];
            return [state, 'not_found'];
          }),
        ) as SeenMap;
        expect({ asker: asker.label, got }).toEqual({ asker: asker.label, got: expected });
      }
      expect(stored()).toBe(before);
    });

    /**
     * Found writing this matrix (10 Dec) and fixed in the same change: Share, Restore, Delete and a Brick's change used to answer "only the owner can
     * do this" (403) to someone who held the id of an artifact shared by link that was never published, was unpublished, or is Public with nothing
     * published, where Open, Versions, Read, Publish and Unpublish said "no such artifact" (404). The id alone told a stranger it existed.
     */
    it.each(ops)('tells someone who cannot open it, when they $name, what it tells for an id that is not there', async ({ run, nowhere }) => {
      for (const asker of NOT_OWNER.filter((one) => one.sees === OUTSIDE_SEES)) {
        const gone = await nowhere(asker.view);
        for (const state of STATES.filter((one) => OUTSIDE_SEES[one] === 'not_found')) {
          expect({ asker: asker.label, state, answer: await run(asker.view, WORLD[state]) }).toEqual({ asker: asker.label, state, answer: gone });
        }
      }
    });

    it('refuses a Brick asked by someone who is not the owner to change it, unless its owner allowed everyone who can open it', async () => {
      const before = stored();
      const ask = async (who: Who, chat: Chat, state: State, refs = false) =>
        outcome(await call(change, { botId: 'bot1', person: who, chat, content: '<p>other</p>', ...(refs ? { referencedArtifactIds: [WORLD[state]] } : {}) }, { id: WORLD[state], token: BOT_TOKEN }));
      for (const state of STATES) {
        const friend = await ask(person('friend'), NEARBY, state);
        expect({ state, friend }).toEqual({ state, friend: state === 'justYou' ? 'kept_private' : state === 'expired' ? 'not_found' : 'change_not_allowed' });
        // From another chat, nothing outside it is even in a Brick's reach unless it was pasted, and then it is still not theirs to change
        expect({ state, elsewhere: await ask(person('friend'), ELSEWHERE, state) }).toEqual({ state, elsewhere: 'not_found' });
        const pasted = await ask(person('stranger'), ELSEWHERE, state, true);
        // What a stranger is shown by its link is not theirs to change; everything else is not there for them
        expect({ state, pasted }).toEqual({ state, pasted: ['linkPublished', 'linkLegacy', 'publicPublished'].includes(state) ? 'change_not_allowed' : 'not_found' });
      }
      expect(stored()).toBe(before);
    });

    it('tells a Brick asked by a stranger to change a page that was never published, or was unpublished, what it tells for an id that is not there', async () => {
      const ask = (id: string) => call(change, { botId: 'bot1', person: person('stranger'), chat: ELSEWHERE, content: '<p>other</p>', referencedArtifactIds: [id] }, { id, token: BOT_TOKEN });
      const gone = await ask(NOWHERE);
      for (const state of ['linkNew', 'linkUnpublished', 'publicUnpublished'] as const) expect(await ask(WORLD[state])).toEqual(gone);
    });

    it('lets a friend in the chat ask for a change only after the owner allowed it, and then never from another chat or on a "Just you"', async () => {
      const id = await makeIn('chat');
      const ask = (who: Who, chat: Chat, refs: boolean) =>
        call(change, { botId: 'bot1', person: who, chat, content: '<p>friend asked</p>', ...(refs ? { referencedArtifactIds: [id] } : {}) }, { id, token: BOT_TOKEN });
      expect((await ask(person('friend'), NEARBY, false)).body.error).toBe('change_not_allowed');
      expect((await call(share, { viewer: viewer(owner, true), changeScope: 'openers' }, { id, method: 'PUT' })).status).toBe(200);
      expect((await ask(person('friend'), ELSEWHERE, true)).status).not.toBe(200);
      expect((await ask(person('stranger'), NEARBY, false)).status).toBe(200);
      // "Just you" takes that back at once, whatever was allowed before
      expect((await call(share, { viewer: viewer(owner, true), openScope: 'me' }, { id, method: 'PUT' })).status).toBe(200);
      expect((await ask(person('friend'), NEARBY, false)).body.error).toBe('kept_private');
    });
  });

  // ---- Media -------------------------------------------------------------------------------------------------------------------------------

  describe('media (songs, images, videos beside the page): Oct #24, #25', () => {
    it('hands out the files of the version a person is shown and no other: an outsider never gets the draft\'s file or its address', async () => {
      const asker = ASKERS.find((one) => one.label === 'a signed-in stranger')!;
      const first = await call(open, { viewer: asker.view }, { id: WORLD.linkPublished });
      expect(first.body.version.url).toContain(`${WORLD.linkPublished}/`);
      noDraft(first);
      const list = await call(versions, { viewer: asker.view }, { id: WORLD.linkPublished });
      expect(list.body.versions).toHaveLength(1);
      noDraft(list);
      const draftFiles = db.versions.find((version) => version.artifactId === WORLD.linkPublished && version.number === 2)!;
      for (const answer of [first, list, await call(open, { viewer: asker.view, version: 2 }, { id: WORLD.linkPublished })]) {
        expect(JSON.stringify(answer.body)).not.toContain(draftFiles.fileKey);
      }
    });

    it('serves "Just you" from an address only its owner was given, and names the bucket to nobody', async () => {
      const mine = await call(open, { viewer: viewer(owner, true) }, { id: WORLD.justYou });
      expect(mine.status).toBe(200);
      expect(mine.body.version.url).toMatch(new RegExp(`^${ORBIT}/af/[A-Za-z0-9_-]{43}/2/index\\.html$`));
      expect(JSON.stringify(mine.body)).not.toContain(BUCKET);
      for (const asker of ASKERS.filter((one) => !one.label.startsWith('the owner'))) {
        for (const handler of [open, versions]) {
          const answer = await call(handler, { viewer: asker.view }, { id: WORLD.justYou });
          expect(answer.status).toBe(404);
          expect(JSON.stringify(answer.body)).not.toContain(BUCKET);
        }
      }
      // An address that was never handed to anyone opens nothing, and says the same as for anything else that is not there
      const guess = await privateFile(new NextRequest(`${ORBIT}/af/${'A'.repeat(43)}/1/index.html`, { headers: { 'sec-fetch-dest': 'iframe' } }), {
        params: Promise.resolve({ token: 'A'.repeat(43), number: '1', name: 'index.html' }),
      });
      expect(guess.status).toBe(404);
    });
  });

  // ---- Rows that wait for the pieces that bring them ---------------------------------------------------------------------------------------

  describe('rows for the Library and for Discover (todo: they run when their piece lands)', () => {
    it.todo('[brief 2] a team copy opens for the members of that team only, and for nobody else who holds its id');
    it.todo('[brief 2] two teams that share one maker: each team sees its own copy, never the other team\'s');
    it.todo('[brief 2] offboarding in the middle of a session: the removed member\'s next request is refused, and the id they held stops opening it');
    it.todo('[brief 2] the maker leaves: the team keeps its copy, and what was only the maker\'s personal edit stays private');
    it.todo('[brief 2] restricted copy and export: a member who may open it but not copy it is refused, with the same answer for an id that is not there');
    it.todo('[brief 2] switched off: nothing of the Library is reachable, and what was already shared outside it keeps working');
    it.todo('[brief 3] a version on Discover is shown to a visitor by its listing; a newer published version leaves Discover at once and is not shown until it is checked (D13)');
    it.todo('[brief 3] an old public original stays at its own published version for a visitor who holds its address after a new one is published');
    it.todo('[brief 3] a withdrawn submission is gone from every shelf and every list at once, and its link stops opening for visitors (Oct #20, #26, #37, #41)');
    it.todo('[brief 3] Discover switched off: nothing is listed, and every artifact opens exactly as in the table above (Oct #42)');
    it.todo('[brief 3] stale cached pictures: a cover made before a withdrawal or a new version is never shown after it');
    it.todo('[brief 4] unsupported media waits and never passes quietly, and a held or restricted case is reachable by the named responder only');
    it.todo('[later] the live bubble with two players (Hermes case 7): the game and the Brick agree on who is in the room; only the game can show it');
  });
});
