/**
 * A universe's own emojis against a real database. The bucket is in memory; pictures are made and read with sharp.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest --runInBand __tests__/api/emoji-db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import sharp from 'sharp';

import { prisma } from '@/lib/db';
import { ensureBuiltInRoles } from '@/lib/roles';
import { joinUniverse } from '@/lib/universe-members';
import { DEFAULT_EMOJI_LIMITS } from '@/lib/emoji';
import { addEmoji, emojiRights, getEmojiLimits, listEmojis, memberUniverses, removeEmoji, setEmojiLimits } from '@/lib/emoji-service';
import { POST as listRoute } from '@/app/api/emojis/list/route';
import { POST as addRoute } from '@/app/api/emojis/route';
import { DELETE as removeRoute } from '@/app/api/emojis/[id]/route';
import { PUT as limitsRoute } from '@/app/api/admin/emoji-limits/route';
import { fakeFiles, db as store } from '../helpers/artifacts-db';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
const mockedSession: { current: { id: string; email: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockedSession.current) }));
// The routes use the real bucket object: stand the in-memory one in its place
jest.mock('@/lib/artifact-storage', () => ({
  artifactFiles: {
    put: async (key: string, body: Uint8Array) => void jest.requireActual('../helpers/artifacts-db').db.files.set(key, body),
    urlFor: (key: string) => `https://files.example.test/${key}`,
    remove: async () => undefined,
  },
}));

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const people: Record<string, { id: string; email: string }> = {};

async function makeUser(who: string, extra: { isGuest?: boolean } = {}) {
  const user = await prisma.user.create({ data: { uuid: `${who}-${tag}`, email: `${who}-${tag}@example.test`, name: who, ...extra } });
  people[who] = { id: user.id, email: user.email as string };
}

async function makeUniverse(key: string) {
  const universe = await prisma.universe.create({ data: { slug: `emoji-${key}-${tag}`, name: `Team ${key}`, ownerId: people.owner.id, isPublic: false } });
  await ensureBuiltInRoles(prisma, universe.id);
  return universe.id;
}

async function join(universeId: string, who: string, role?: 'admin') {
  const found = role ? await prisma.role.findFirstOrThrow({ where: { universeId, key: role } }) : null;
  await joinUniverse(prisma, { universeId, userId: people[who].id, worlds: { allWorlds: true, worldIds: [] }, roles: found ? [{ roleId: found.id, scope: { allWorlds: true, worldIds: [] } }] : [] });
}

const png = (width = 300, height = 200) => sharp({ create: { width, height, channels: 4, background: { r: 200, g: 120, b: 40, alpha: 1 } } }).png().toBuffer();

/** Two frames, red then blue. */
async function movingGif() {
  const frame = (r: number, b: number) => Buffer.from(Array.from({ length: 16 * 16 }, () => [r, 0, b]).flat());
  return sharp(Buffer.concat([frame(255, 0), frame(0, 255)]), { raw: { width: 16, height: 32, channels: 3, pageHeight: 16 } }).gif({ delay: [100, 100] }).toBuffer();
}

const add = (universeId: string, who: string, name: string, picture: Buffer) => addEmoji({ universeId, userId: people[who].id, name, picture }, fakeFiles);

const bytesAt = (url: string) => Buffer.from(store.files.get(url.slice(url.indexOf('emoji/'))) as Uint8Array);

run('universe emojis', () => {
  let universe: string;

  beforeAll(async () => {
    for (const who of ['owner', 'amy', 'ben', 'ada', 'outsider', 'banned']) await makeUser(who);
    await makeUser('guest', { isGuest: true });
    universe = await makeUniverse('main');
    await join(universe, 'amy');
    await join(universe, 'ben');
    await join(universe, 'ada', 'admin');
    await join(universe, 'banned');
    await prisma.ban.create({ data: { userId: people.banned.id, universeId: universe, isActive: true, reason: 'test' } });
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'emoji_limits' } });
    await prisma.$disconnect();
  });

  it('lets members, admins and the owner add, and nobody else', async () => {
    expect(await emojiRights(universe, people.amy.id)).toEqual({ add: true, manage: false });
    expect(await emojiRights(universe, people.ada.id)).toEqual({ add: true, manage: true });
    expect(await emojiRights(universe, people.owner.id)).toEqual({ add: true, manage: true });
    for (const who of ['outsider', 'banned', 'guest']) {
      expect(await emojiRights(universe, people[who].id)).toEqual({ add: false, manage: false });
      await expect(add(universe, who, 'nope', await png())).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    }
  });

  it('names only the universes a person is a member of now', async () => {
    const ids = async (who: string) => (await memberUniverses(people[who].id)).map((entry) => entry.id);
    expect(await ids('amy')).toContain(universe);
    expect(await ids('owner')).toContain(universe);
    expect(await ids('outsider')).toEqual([]);
    expect(await ids('banned')).not.toContain(universe);
    const everywhere = await prisma.ban.create({ data: { userId: people.ben.id, isActive: true, reason: 'test' } });
    expect(await ids('ben')).toEqual([]);
    await prisma.ban.delete({ where: { id: everywhere.id } });
    expect(await ids('ben')).toContain(universe);
    expect(await memberUniverses(null)).toEqual([]);
    expect(await memberUniverses(people.amy.id)).toContainEqual({ id: universe, name: 'Team main' });
  });

  it('stops a member whose role lost Add emojis', async () => {
    const other = await makeUniverse('closed');
    await join(other, 'amy');
    await prisma.role.updateMany({ where: { universeId: other, key: 'member' }, data: { permissions: 0 } });
    await expect(add(other, 'amy', 'karak', await png())).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('stores a resized WebP, never the upload', async () => {
    const emoji = await add(universe, 'amy', ':Karak:', await png(600, 300));
    expect(emoji).toMatchObject({ name: 'karak', animated: false, addedByName: 'amy', canRemove: true });
    const stored = await sharp(bytesAt(emoji.url)).metadata();
    expect(stored).toMatchObject({ format: 'webp', width: 128, height: 64 });
    expect(await prisma.libraryPendingFile.count({ where: { key: { startsWith: `emoji/${universe}/` } } })).toBe(0);
  });

  it('keeps a moving picture moving', async () => {
    const emoji = await add(universe, 'amy', 'party', await movingGif());
    expect(emoji.animated).toBe(true);
    expect((await sharp(bytesAt(emoji.url), { animated: true }).metadata()).pages).toBe(2);
  });

  it('refuses what is not a picture, standard names, bad names and taken names', async () => {
    await expect(add(universe, 'amy', 'text', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'))).rejects.toMatchObject({ code: 'not_a_picture' });
    await expect(add(universe, 'amy', 'text', Buffer.from('hello'))).rejects.toMatchObject({ code: 'not_a_picture' });
    for (const name of ['poop', 'hankey', 'a', 'no spaces', 'x'.repeat(33)]) {
      await expect(add(universe, 'amy', name, await png())).rejects.toMatchObject({ code: 'bad_name' });
    }
    await expect(add(universe, 'ben', 'karak', await png())).rejects.toMatchObject({ code: 'name_taken', status: 409 });
  });

  it('counts still and moving apart, up to the limits', async () => {
    const other = await makeUniverse('small');
    await setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxStill: 1, maxAnimated: 1 }, people.owner.id);
    await add(other, 'owner', 'tea_one', await png());
    await expect(add(other, 'owner', 'tea_two', await png())).rejects.toMatchObject({ code: 'full' });
    await add(other, 'owner', 'tea_moves', await movingGif());
    await expect(add(other, 'owner', 'tea_moves_too', await movingGif())).rejects.toMatchObject({ code: 'full' });
    await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
    expect(await getEmojiLimits()).toEqual(DEFAULT_EMOJI_LIMITS);
  });

  it('lets two adds at once take only the last place', async () => {
    const other = await makeUniverse('race');
    await setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxStill: 1 }, people.owner.id);
    const picture = await png();
    const results = await Promise.allSettled([add(other, 'owner', 'first', picture), add(other, 'owner', 'second', picture)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await prisma.universeEmoji.count({ where: { universeId: other } })).toBe(1);
    await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
  });

  it('lets only the person who added one, or an admin, remove it, and lists its file for removal', async () => {
    const mine = await add(universe, 'ben', 'mine', await png());
    const theirs = await add(universe, 'ben', 'theirs', await png());
    await expect(removeEmoji({ universeId: universe, emojiId: mine.id, userId: people.amy.id })).rejects.toMatchObject({ code: 'forbidden' });
    const seenByAmy = await listEmojis(universe, people.amy.id, fakeFiles);
    expect(seenByAmy.emojis.find((emoji) => emoji.id === mine.id)?.canRemove).toBe(false);
    await removeEmoji({ universeId: universe, emojiId: mine.id, userId: people.ben.id });
    await removeEmoji({ universeId: universe, emojiId: theirs.id, userId: people.ada.id });
    const keys = [mine, theirs].map((emoji) => emoji.url.slice(emoji.url.indexOf('emoji/')));
    expect(await prisma.artifactRetiredFile.count({ where: { key: { in: keys } } })).toBe(2);
    await expect(removeEmoji({ universeId: universe, emojiId: mine.id, userId: people.ben.id })).rejects.toMatchObject({ status: 404 });
  });

  it('lets a super admin take any one out, from Orbit’s own screen', async () => {
    const theirs = await add(universe, 'ben', 'rude_one', await png());
    const seen = await listEmojis(universe, people.outsider.id, fakeFiles, { superAdmin: true });
    expect(seen.emojis.find((emoji) => emoji.id === theirs.id)?.canRemove).toBe(true);
    await removeEmoji({ universeId: universe, emojiId: theirs.id, userId: people.outsider.id, superAdmin: true });
    expect(await prisma.universeEmoji.count({ where: { id: theirs.id } })).toBe(0);
  });

  it('tells whoever added one when someone else removes it, and nobody when they remove their own', async () => {
    const theirs = await add(universe, 'ben', 'told_one', await png());
    const own = await add(universe, 'ben', 'own_one', await png());
    await removeEmoji({ universeId: universe, emojiId: theirs.id, userId: people.ada.id });
    await removeEmoji({ universeId: universe, emojiId: own.id, userId: people.ben.id });
    const notices = await prisma.userNotice.findMany({ where: { userId: people.ben.id, kind: 'emoji-removed', dedupeKey: { in: [`emoji-removed:${theirs.id}`, `emoji-removed:${own.id}`] } } });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: ':told_one: was removed', body: 'ada removed your emoji from Team main.', href: `/admin/universes/${universe}/emoji` });
  });

  it('asks a member with nothing of their own there to see an admin when it is full', async () => {
    const full = await makeUniverse('ask-admin');
    await join(full, 'amy');
    await setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxStill: 1 }, people.owner.id);
    await add(full, 'owner', 'tea_one', await png());
    await expect(add(full, 'amy', 'tea_two', await png())).rejects.toThrow('This universe has all the still emojis it can hold. Ask an admin to make room.');
    await expect(add(full, 'owner', 'tea_two', await png())).rejects.toThrow('This universe has all the still emojis it can hold. Remove one to make room.');
    await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
  });

  it('says full without reading the picture when there is no room for either kind', async () => {
    const other = await makeUniverse('both-full');
    await setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxStill: 1, maxAnimated: 1 }, people.owner.id);
    await add(other, 'owner', 'tea_one', await png());
    await add(other, 'owner', 'tea_moves', await movingGif());
    await expect(add(other, 'owner', 'tea_more', Buffer.from('not a picture'))).rejects.toMatchObject({ code: 'full', status: 409 });
    await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
  });

  it('tells a member who added one to remove theirs or ask an admin', async () => {
    const own = await makeUniverse('own-full');
    await join(own, 'amy');
    await setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxStill: 1, maxAnimated: 1 }, people.owner.id);
    await prisma.universeEmoji.create({
      data: { universeId: own, name: 'amys', fileKey: 'emoji/amys', sizeBytes: 1, animated: false, addedById: people.amy.id },
    });
    await add(own, 'owner', 'tea_moves', await movingGif());
    await expect(add(own, 'amy', 'tea_more', await png())).rejects.toThrow('This universe has all the emojis it can hold. Remove one of yours, or ask an admin to make room.');
    await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
  });

  it('says a picture with too many pixels is too large', async () => {
    await expect(add(universe, 'amy', 'huge', await png(8000, 7000))).rejects.toMatchObject({ code: 'too_big' });
  });

  describe('when something changes while the picture is being stored', () => {
    /** The bucket, doing one thing in the middle of an upload. */
    const during = (change: () => Promise<unknown>) => ({
      ...fakeFiles,
      put: async (...args: Parameters<typeof fakeFiles.put>) => {
        await fakeFiles.put(...args);
        await change();
      },
    });
    const addDuring = async (universeId: string, who: string, name: string, change: () => Promise<unknown>) =>
      addEmoji({ universeId, userId: people[who].id, name, picture: await png() }, during(change));
    const left = async (universeId: string) => ({
      emojis: await prisma.universeEmoji.count({ where: { universeId } }),
      pendingFiles: await prisma.libraryPendingFile.count({ where: { key: { startsWith: `emoji/${universeId}/` } } }),
    });

    it.each([
      ['left the universe', (universeId: string) => prisma.universeMember.deleteMany({ where: { universeId, userId: people.amy.id } })],
      ['was banned', (universeId: string) => prisma.ban.create({ data: { userId: people.amy.id, universeId, isActive: true, reason: 'test' } })],
      ['lost the permission', (universeId: string) => prisma.role.updateMany({ where: { universeId, key: 'member' }, data: { permissions: 0 } })],
    ])('refuses someone who %s, and leaves the file to the sweep', async (what, change) => {
      const other = await makeUniverse(`during-${what.replace(/ /g, '-')}`);
      await join(other, 'amy');
      await expect(addDuring(other, 'amy', 'karak', () => change(other))).rejects.toMatchObject({ code: 'forbidden', status: 403 });
      expect(await left(other)).toEqual({ emojis: 0, pendingFiles: 1 });
    });

    it('lists the file again when the sweep was done with it before the upload landed', async () => {
      const other = await makeUniverse('swept');
      const swept = () => prisma.libraryPendingFile.deleteMany({ where: { key: { startsWith: `emoji/${other}/` } } });
      await expect(addDuring(other, 'owner', 'tea_late', swept)).rejects.toMatchObject({ code: 'too_slow' });
      expect(await left(other)).toEqual({ emojis: 0, pendingFiles: 1 });
    });

    it('keeps to limits lowered in the meantime', async () => {
      const other = await makeUniverse('lowered');
      await add(other, 'owner', 'tea_one', await png());
      await expect(
        addDuring(other, 'owner', 'tea_two', () => setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxStill: 1 }, people.owner.id)),
      ).rejects.toMatchObject({ code: 'full' });
      await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
      await expect(
        addDuring(other, 'owner', 'tea_two', () => setEmojiLimits({ ...DEFAULT_EMOJI_LIMITS, maxDimension: 64 }, people.owner.id)),
      ).rejects.toMatchObject({ code: 'too_big', status: 409 });
      expect((await left(other)).emojis).toBe(1);
      await setEmojiLimits(DEFAULT_EMOJI_LIMITS, people.owner.id);
    });
  });

  it('turns away an upload that took nearly as long as its file is left alone', async () => {
    const other = await makeUniverse('slow');
    const startedAgo = async (minutes: number, name: string) =>
      addEmoji({ universeId: other, userId: people.owner.id, name, picture: await png() }, fakeFiles, new Date(Date.now() - minutes * 60_000));

    await expect(startedAgo(56, 'tea_slow')).rejects.toMatchObject({ code: 'too_slow', status: 503 });
    expect(await prisma.universeEmoji.count({ where: { universeId: other } })).toBe(0);
    // Its file is still listed, so the sweep takes it out
    expect(await prisma.libraryPendingFile.count({ where: { key: { startsWith: `emoji/${other}/` } } })).toBe(1);

    await expect(startedAgo(50, 'tea_in_time')).resolves.toMatchObject({ name: 'tea_in_time' });
  });

  it('lists the files of a deleted universe for removal', async () => {
    const other = await makeUniverse('gone');
    const emoji = await add(other, 'owner', 'bye', await png());
    await prisma.universe.delete({ where: { id: other } });
    expect(await prisma.artifactRetiredFile.count({ where: { key: emoji.url.slice(emoji.url.indexOf('emoji/')) } })).toBe(1);
  });

  describe('the routes', () => {
    const token = process.env.ADMIN_API_TOKEN;
    beforeAll(() => {
      process.env.ADMIN_API_TOKEN = 'game-token';
    });
    afterAll(() => {
      process.env.ADMIN_API_TOKEN = token;
    });

    const roomIn = (slug: string) => `https://play.example.test/@/${slug}/office/lobby`;
    let here = '';
    beforeAll(async () => {
      here = roomIn((await prisma.universe.findUniqueOrThrow({ where: { id: universe }, select: { slug: true } })).slug);
    });
    const personOf = (who: string) => ({ signedIn: true, identifier: people[who].email, name: who });
    const json = (body: unknown, method = 'POST', auth = 'Bearer game-token') =>
      new NextRequest('https://orbit.example.test/api', { method, headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it('need the game’s token', async () => {
      const response = await listRoute(json({ roomUrl: here, person: { signedIn: false } }, 'POST', 'Bearer wrong'));
      expect(response.status).toBe(401);
    });

    it('show guests the list, without rights', async () => {
      const response = await listRoute(json({ roomUrl: here, person: { signedIn: false } }));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.canAdd).toBe(false);
      expect(body.emojis.map((emoji: { name: string }) => emoji.name)).toEqual(['karak', 'party']);
      expect(body.emojis.every((emoji: { canRemove: boolean }) => !emoji.canRemove)).toBe(true);
    });

    it('know the universe by the room’s address, and nothing else', async () => {
      const listed = await listRoute(json({ roomUrl: here, person: { signedIn: false } }));
      expect(await listed.json()).toMatchObject({ universeId: universe, universeName: expect.stringMatching(/^Team /), memberOf: expect.any(Array) });
      for (const roomUrl of [roomIn('no-such-universe'), 'https://play.example.test/_/global/map.json', 'not an address']) {
        expect((await listRoute(json({ roomUrl, person: { signedIn: false } }))).status).toBe(404);
      }
      // A universe id is not taken from the game
      expect((await listRoute(json({ universeId: universe, person: { signedIn: false } }))).status).toBe(400);
    });

    it('add from a form and remove', async () => {
      const form = new FormData();
      form.set('request', JSON.stringify({ roomUrl: here, person: personOf('amy'), name: 'by_form' }));
      form.set('picture', new File([new Uint8Array(await png())], 'a.png', { type: 'image/png' }));
      const made = await addRoute(new NextRequest('https://orbit.example.test/api/emojis', { method: 'POST', headers: { authorization: 'Bearer game-token' }, body: form }));
      expect(made.status).toBe(201);
      const emoji = await made.json();
      const removed = await removeRoute(json({ roomUrl: here, person: personOf('amy') }, 'DELETE'), { params: Promise.resolve({ id: emoji.id }) });
      expect(removed.status).toBe(200);
    });

    it('stop reading an upload that runs past the limit, whatever length it says', async () => {
      let sent = 0;
      let cancelled = false;
      const chunk = new Uint8Array(1024 * 1024);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          if (sent > 50) return controller.close();
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const request = new NextRequest('https://orbit.example.test/api/emojis', {
        method: 'POST',
        headers: { authorization: 'Bearer game-token', 'content-type': 'multipart/form-data; boundary=x' },
        body,
        duplex: 'half',
      } as ConstructorParameters<typeof NextRequest>[1]);
      const response = await addRoute(request);
      expect(response.status).toBe(413);
      expect(cancelled).toBe(true);
      expect(sent).toBeLessThan(10);
    });

    it('let only super admins change the limits', async () => {
      const before = process.env.SUPER_ADMINS;
      process.env.SUPER_ADMINS = people.owner.email;
      mockedSession.current = people.amy;
      expect((await limitsRoute(json(DEFAULT_EMOJI_LIMITS, 'PUT'))).status).toBe(403);
      mockedSession.current = people.owner;
      expect((await limitsRoute(json({ ...DEFAULT_EMOJI_LIMITS, maxStill: 75 }, 'PUT'))).status).toBe(200);
      expect((await getEmojiLimits()).maxStill).toBe(75);
      expect((await limitsRoute(json({ ...DEFAULT_EMOJI_LIMITS, maxStill: 0 }, 'PUT'))).status).toBe(400);
      process.env.SUPER_ADMINS = before;
    });
  });
});
