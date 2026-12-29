/**
 * The Brick for guests (game #1997) against a real database: what only the database can show. Its allowance and its pool
 * never pass however many replies come at once, they are apart from a guest's replies from a host's bots, a failed reply
 * is given back, a guest's chat goes to one account once and makes no second Brick, and what nobody picked up expires.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/guest-brick-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));

import { prisma } from '@/lib/db';
import { adoptGuestChat, adoptGuestChatKeepingIt, GuestChatNotKeptError, finishKeptGuestChats, claimGuestBrickReply, finishGuestBrickReply, guestBrickFor, guestChatHandedTo, takeCarriedGuestChat } from '@/lib/guest-brick';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { checkReplyAllowance } from '@/lib/reply-limits';
import { saveServerLimits } from '@/lib/bot-limits';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const universes: string[] = [];
const guests: string[] = [];
let ownerId = '';
let providerId = '';
let hostBotId = '';
let settingBefore: { value: unknown } | null = null;

const guest = () => {
  const id = randomUUID();
  guests.push(id);
  return id;
};
const turn = () => `turn-${randomUUID()}`;

async function person(name: string): Promise<{ id: string; uuid: string }> {
  const user = await prisma.user.create({ data: { uuid: `${name}-${tag}`, email: `${name}-${tag}@example.test`, name } });
  people.push(user.id);
  return { id: user.id, uuid: user.uuid };
}

async function universe(slug: string): Promise<{ id: string; roomUrl: string }> {
  const made = await prisma.universe.create({ data: { slug: `${slug}-${tag}`, name: `Universe ${slug}`, description: 'A place to meet', ownerId } });
  universes.push(made.id);
  const world = await prisma.world.create({ data: { universeId: made.id, slug: 'hq', name: 'HQ' } });
  await prisma.room.create({ data: { worldId: world.id, slug: 'lobby', name: 'Lobby', description: 'The coffee corner is on the second row' } });
  return { id: made.id, roomUrl: `https://play.example.test/@/${made.slug}/hq/lobby` };
}

const claim = (guestId: string, roomUrl: string, turnId = turn()) => claimGuestBrickReply({ guestId, turnId, roomUrl });
const bricksOf = (id: string) => prisma.bot.count({ where: { ownerId: id } });
const talk = (guestId: string, roomUrl: string) => claim(guestId, roomUrl);

run('the Brick for guests, in a real database', () => {
  beforeAll(async () => {
    ownerId = (await person('owner')).id;
    settingBefore = await prisma.appSetting.findUnique({ where: { key: 'bot-limits' }, select: { value: true } });
    // Small numbers, so each case can fill them: 3 for a guest, 5 for a universe
    await saveServerLimits({ bricks: { guestReplies: 3, universePool: 5 } }, ownerId);
  });

  afterAll(async () => {
    if (settingBefore) await prisma.appSetting.update({ where: { key: 'bot-limits' }, data: { value: settingBefore.value as never } });
    else await prisma.appSetting.deleteMany({ where: { key: 'bot-limits' } });
    await prisma.guestBrickReply.deleteMany({ where: { guestKey: { in: guests } } });
    await prisma.guestBrickHandover.deleteMany({ where: { guestKey: { in: guests } } });
    await prisma.guestBrickPendingHandover.deleteMany({ where: { guestKey: { in: guests } } });
    await prisma.replyWindow.deleteMany({ where: { OR: [{ key: { startsWith: 'gb:' }, ...{} }, { key: { in: guests.map((id) => `ua:guest:${id}`) } }] } });
    if (universes.length) await prisma.universe.deleteMany({ where: { id: { in: universes } } });
    if (providerId) await prisma.botsAiProvider.deleteMany({ where: { providerId } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('gives a guest their own allowance and then says so, with the time it carries on, and counts nothing it refused', async () => {
    const a = await universe('own');
    const sara = guest();
    for (let n = 0; n < 3; n += 1) expect(await claim(sara, a.roomUrl)).toMatchObject({ allowed: true, counted: true });
    const refused = await claim(sara, a.roomUrl);
    expect(refused).toMatchObject({ allowed: false, limit: 'guest' });
    expect(new Date((refused as { resetsAt: string }).resetsAt).getTime()).toBeGreaterThan(Date.now());
    expect(await prisma.guestBrickReply.count({ where: { guestKey: sara } })).toBe(3);
  });

  it('never passes the allowance when many replies are asked for at the same moment, from two tabs or two devices', async () => {
    const a = await universe('burst');
    const omar = guest();
    const answers = await Promise.all(Array.from({ length: 12 }, () => claim(omar, a.roomUrl)));
    expect(answers.filter((answer) => answer.allowed)).toHaveLength(3);
    expect(answers.filter((answer) => !answer.allowed && answer.limit === 'guest')).toHaveLength(9);
    expect(await prisma.guestBrickReply.count({ where: { guestKey: omar, failed: false } })).toBe(3);
  });

  it('shares one pool among the guests of a universe, never passes it under load, and leaves another universe alone', async () => {
    const a = await universe('pool-a');
    const b = await universe('pool-b');
    const fresh = Array.from({ length: 8 }, () => guest());
    const answers = await Promise.all(fresh.map((id) => claim(id, a.roomUrl)));
    expect(answers.filter((answer) => answer.allowed)).toHaveLength(5);
    expect(answers.filter((answer) => !answer.allowed && answer.limit === 'universe')).toHaveLength(3);
    expect(await prisma.guestBrickReply.count({ where: { universeKey: a.id, failed: false } })).toBe(5);
    // Another universe has its own pool
    expect(await claim(guest(), b.roomUrl)).toMatchObject({ allowed: true });
  });

  it('counts a guest’s own allowance across universes, with one count', async () => {
    const a = await universe('move-a');
    const b = await universe('move-b');
    const lina = guest();
    await claim(lina, a.roomUrl);
    await claim(lina, b.roomUrl);
    await claim(lina, a.roomUrl);
    expect(await claim(lina, b.roomUrl)).toMatchObject({ allowed: false, limit: 'guest' });
  });

  it('counts a turn once however often it is asked, and gives back a reply that failed', async () => {
    const a = await universe('turns');
    const noor = guest();
    const first = turn();
    expect(await claim(noor, a.roomUrl, first)).toMatchObject({ allowed: true, counted: true });
    expect(await claim(noor, a.roomUrl, first)).toMatchObject({ allowed: true, counted: false });
    expect(await prisma.guestBrickReply.count({ where: { guestKey: noor } })).toBe(1);

    const second = turn();
    await claim(noor, a.roomUrl, second);
    await claim(noor, a.roomUrl);
    expect(await claim(noor, a.roomUrl)).toMatchObject({ allowed: false, limit: 'guest' });
    // The second reply never arrived: it is given back, and what was used is kept as totals
    expect(await finishGuestBrickReply(second, { failed: true })).toEqual({ turnId: second, failed: true });
    expect(await claim(noor, a.roomUrl)).toMatchObject({ allowed: true });
    expect(await finishGuestBrickReply(first, { tokensUsed: 120, costMicros: 480 })).toEqual({ turnId: first, failed: false });
    expect(await prisma.guestBrickReply.findUnique({ where: { turnId: first } })).toMatchObject({ tokensUsed: 120, costMicros: 480, failed: false });
  });

  it('refuses a turn id that is another guest’s', async () => {
    const a = await universe('mine');
    const taken = turn();
    await claim(guest(), a.roomUrl, taken);
    await expect(claim(guest(), a.roomUrl, taken)).rejects.toMatchObject({ status: 409 });
  });

  it('is apart from a host’s bots: a guest who used all of the Brick still gets their replies from a host bot, and the other way round', async () => {
    const a = await universe('apart');
    providerId = `p-${tag}`;
    await prisma.botsAiProvider.create({ data: { providerId, name: `Server ${tag}`, type: 'openai', enabled: true } });
    const world = await prisma.world.findFirstOrThrow({ where: { universeId: a.id } });
    const room = await prisma.room.findFirstOrThrow({ where: { worldId: world.id } });
    const hostBot = await prisma.bot.create({ data: { roomId: room.id, name: 'Nora', createdById: ownerId, aiProviderRef: UNIVERSE_AI_REF, behaviorConfig: {} } });
    hostBotId = hostBot.id;

    const maha = guest();
    const asked = { userId: maha, isGuest: true, source: 'universe-ai' };
    // The guest uses up all of the Brick for guests, and the pool of this universe goes with it for others
    for (let n = 0; n < 3; n += 1) await claim(maha, a.roomUrl);
    expect(await claim(maha, a.roomUrl)).toMatchObject({ allowed: false, limit: 'guest' });
    // A host's bot is exactly as it was: their ten replies on Universe AI, and the bot's pool, untouched
    expect(await checkReplyAllowance(hostBotId, asked)).toEqual({ allowed: true });
    expect(await prisma.botsAiUsage.count({ where: { botId: hostBotId } })).toBe(0);

    // And a guest whose host-bot replies are all used can still talk to the Brick for guests
    const huda = guest();
    // Their window with the host's bot opens at the first reply asked for
    expect(await checkReplyAllowance(hostBotId, { userId: huda, isGuest: true, source: 'universe-ai' })).toEqual({ allowed: true });
    await prisma.botsAiUsage.createMany({ data: Array.from({ length: 10 }, () => ({ botId: hostBotId, providerId, talkedUserId: huda, talkedGuest: true, keyOwnerId: null })) });
    expect(await checkReplyAllowance(hostBotId, { userId: huda, isGuest: true, source: 'universe-ai' })).toMatchObject({ allowed: false, limit: 'guest' });
    expect(await claim(huda, a.roomUrl)).toMatchObject({ allowed: true });
    // The Brick's replies never became replies of the host's bot
    expect(await prisma.botsAiUsage.count({ where: { botId: hostBotId, talkedUserId: huda } })).toBe(10);
    expect(await prisma.botsAiUsage.count({ where: { botId: hostBotId, talkedUserId: maha } })).toBe(0);
    await prisma.botsAiUsage.deleteMany({ where: { botId: hostBotId } });
    await prisma.botReplyLimitHit.deleteMany({ where: { botId: hostBotId } });
  });

  it('is the same in every universe and has no bot of its own: it makes nothing for a guest and reads only what the guest already sees', async () => {
    const a = await universe('place');
    const bots = await prisma.bot.count();
    const before = await prisma.user.count();
    providerId ||= `p-${tag}`;
    if (!(await prisma.botsAiProvider.findUnique({ where: { providerId } }))) await prisma.botsAiProvider.create({ data: { providerId, name: `Server ${tag}`, type: 'openai', enabled: true } });
    // Universe AI is the default server provider: the one that was created here is not marked Default, but it is enabled
    const served = await guestBrickFor(a.roomUrl);
    expect(served.brick.name).toBe('Brick');
    expect(served.brick.chatInstructions).toContain('Universe: Universe place (A place to meet)');
    expect(served.brick.chatInstructions).toContain('Room: Lobby (The coffee corner is on the second row)');
    expect(served.brick.chatInstructions).not.toMatch(/free/i);
    expect(served.brick.chatInstructions).toContain('I can only remember things once I\'m yours');
    expect(served.credentials.source).toBe('universe-ai');
    expect(served.credentials.providerId).toBeTruthy();
    // A room outside any universe still has it, and nothing about it
    const outside = await guestBrickFor('https://play.example.test/somewhere/else');
    expect(outside.place.universeKey).toBe('outside');
    expect(outside.brick.chatInstructions).not.toContain('This place:');
    expect(await prisma.bot.count()).toBe(bots);
    expect(await prisma.user.count()).toBe(before);
  });

  it('names, and counts in, only what a guest could walk into, whatever address it is given', async () => {
    const made = await universe('shut');
    const where = async () => {
      const served = await guestBrickFor(made.roomUrl);
      return { key: served.place.universeKey, told: served.brick.chatInstructions.split('This place:\n')[1] ?? '' };
    };
    const world = await prisma.world.findFirstOrThrow({ where: { universeId: made.id } });

    await prisma.room.updateMany({ where: { worldId: world.id }, data: { isPublic: false } });
    expect(await where()).toEqual({ key: made.id, told: 'Universe: Universe shut (A place to meet)\nWorld: HQ' });
    await prisma.room.updateMany({ where: { worldId: world.id }, data: { isPublic: true } });
    await prisma.world.update({ where: { id: world.id }, data: { isPublic: false } });
    expect(await where()).toEqual({ key: made.id, told: 'Universe: Universe shut (A place to meet)' });
    await prisma.world.update({ where: { id: world.id }, data: { isPublic: true } });
    await prisma.universe.update({ where: { id: made.id }, data: { isPublic: false } });
    expect(await where()).toEqual({ key: 'outside', told: '' });
  });

  describe('when the guest signs in', () => {
    it('hands the chat to the account once, makes the one Brick the account would have had, and makes no second', async () => {
      const a = await universe('signin');
      const sara = await person('sara-in');
      const guestId = guest();
      await claim(guestId, a.roomUrl);

      expect(await adoptGuestChat(guestId, sara.id)).toEqual({ adopted: true });
      expect(await bricksOf(sara.id)).toBe(1);
      // The account's own call finds that same Brick
      const own = await ensureDefaultBrick(sara.id);
      expect(own).toMatchObject({ made: false, deleted: false });
      expect(await bricksOf(sara.id)).toBe(1);
      // The same sign-in sent twice, or from a second tab, hands over nothing more
      expect(await adoptGuestChat(guestId, sara.id)).toEqual({ adopted: false });
      expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId } })).toBe(1);
    });

    it('keeps a hand-over that failed, and finishes it the next time the person gets in, once and no more', async () => {
      const a = await universe('kept');
      const sara = await person('sara-kept');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      const failing = jest.spyOn(prisma.guestBrickHandover, 'findUnique').mockRejectedValueOnce(new Error('db hiccup'));
      await expect(adoptGuestChatKeepingIt(guestId, sara.id)).rejects.toThrow('db hiccup');
      failing.mockRestore();
      expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId } })).toBe(0);
      expect(await prisma.guestBrickPendingHandover.count({ where: { guestKey: guestId, userId: sara.id } })).toBe(1);
      // The next visit finishes it, and the row is gone
      expect(await finishKeptGuestChats(sara.id)).toBe(1);
      expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId, userId: sara.id } })).toBe(1);
      expect(await prisma.guestBrickPendingHandover.count({ where: { guestKey: guestId } })).toBe(0);
      expect(await finishKeptGuestChats(sara.id)).toBe(0);
    });

    it('keeps a failed kept hand-over for the time after, and drops one whose window passed', async () => {
      const a = await universe('kept-2');
      const sara = await person('sara-kept-2');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      await prisma.guestBrickPendingHandover.create({ data: { guestKey: guestId, userId: sara.id } });
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const failing = jest.spyOn(prisma.guestBrickReply, 'count').mockRejectedValueOnce(new Error('db hiccup'));
      expect(await finishKeptGuestChats(sara.id)).toBe(0);
      failing.mockRestore();
      expect(await prisma.guestBrickPendingHandover.count({ where: { guestKey: guestId } })).toBe(1);
      // Older than the window: dropped, never handed over
      await prisma.guestBrickPendingHandover.update({ where: { guestKey: guestId }, data: { keptAt: new Date(Date.now() - 400 * 24 * 3600 * 1000) } });
      expect(await finishKeptGuestChats(sara.id)).toBe(0);
      expect(await prisma.guestBrickPendingHandover.count({ where: { guestKey: guestId } })).toBe(0);
      expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId } })).toBe(0);
    });

    it('says so when the hand-over failed and the id could not be written down either: nothing holds it, and the visit is asked again with it', async () => {
      const a = await universe('kept-3');
      const sara = await person('sara-kept-3');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const failing = jest.spyOn(prisma.guestBrickHandover, 'findUnique').mockRejectedValueOnce(new Error('db hiccup'));
      const noWrite = jest.spyOn(prisma, '$executeRaw').mockRejectedValueOnce(new Error('db still away'));
      try {
        await expect(adoptGuestChatKeepingIt(guestId, sara.id)).rejects.toBeInstanceOf(GuestChatNotKeptError);
      } finally {
        failing.mockRestore();
        noWrite.mockRestore();
      }
      expect(await prisma.guestBrickPendingHandover.count({ where: { guestKey: guestId } })).toBe(0);
      // The visit asked again with the id (the game's retry) hands it over
      expect(await adoptGuestChatKeepingIt(guestId, sara.id)).toEqual({ adopted: true });
    });

    it('never drops a kept guest id as too old on the recommended days when the saved limits could not be read', async () => {
      const a = await universe('kept-4');
      const sara = await person('sara-kept-4');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      // Kept two days ago: inside the saved window, older than the recommended one days when those are shorter
      await prisma.guestBrickPendingHandover.create({ data: { guestKey: guestId, userId: sara.id, keptAt: new Date(Date.now() - 2 * 24 * 3600 * 1000) } });
      await saveServerLimits({ files: { guestDays: 30 } } as never, ownerId);
      try {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const failing = jest.spyOn(prisma.appSetting, 'findUnique').mockRejectedValue(new Error('db hiccup'));
        try {
          await expect(finishKeptGuestChats(sara.id)).rejects.toThrow('db hiccup');
        } finally {
          failing.mockRestore();
        }
        expect(await prisma.guestBrickPendingHandover.count({ where: { guestKey: guestId } })).toBe(1);
        expect(await finishKeptGuestChats(sara.id)).toBe(1);
        expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId, userId: sara.id } })).toBe(1);
      } finally {
        // The days other tests of this file rely on
        await saveServerLimits({ files: { guestDays: 1 } } as never, ownerId);
      }
    });

    it('goes to one account only, even when two accounts sign in at the same moment with the same guest id', async () => {
      const a = await universe('two');
      const first = await person('first');
      const second = await person('second');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      const answers = await Promise.all([adoptGuestChat(guestId, first.id), adoptGuestChat(guestId, second.id)]);
      expect(answers.filter((answer) => answer.adopted)).toHaveLength(1);
      const row = await prisma.guestBrickHandover.findUniqueOrThrow({ where: { guestKey: guestId } });
      expect([first.id, second.id]).toContain(row.userId);
      // A third account, later, takes nothing
      const third = await person('third');
      expect(await adoptGuestChat(guestId, third.id)).toEqual({ adopted: false });
      expect(await bricksOf(third.id)).toBe(0);
    });

    it('lets only the device that was the guest pick the chat up, once: another device that asks first takes nothing', async () => {
      const a = await universe('carry');
      const noor = await person('noor-in');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      await adoptGuestChat(guestId, noor.id);
      // Another signed-in device or tab asks first: with no id, a wrong id, or someone else's
      expect(await takeCarriedGuestChat(noor.id, undefined)).toEqual({ carried: false });
      expect(await takeCarriedGuestChat(noor.id, '')).toEqual({ carried: false });
      expect(await takeCarriedGuestChat(noor.id, randomUUID())).toEqual({ carried: false });
      const other = await person('other-device');
      expect(await takeCarriedGuestChat(other.id, guestId)).toEqual({ carried: false });
      // The right device still gets it, and only once, however many of its tabs ask at the same moment
      const asks = await Promise.all(Array.from({ length: 6 }, () => takeCarriedGuestChat(noor.id, guestId)));
      expect(asks.filter((answer) => answer.carried)).toHaveLength(1);
      expect(await takeCarriedGuestChat(noor.id, guestId)).toEqual({ carried: false });
    });

    it("says a guest's chat was handed to the account that signed in as them, and to nobody else (their uploads go with it)", async () => {
      const a = await universe('handed');
      const rana = await person('rana-in');
      const other = await person('rana-other');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      expect(await guestChatHandedTo(guestId, rana.uuid)).toEqual({ handed: false });
      await adoptGuestChat(guestId, rana.id);
      expect(await guestChatHandedTo(guestId, rana.uuid)).toEqual({ handed: true });
      // Still true after the device picked it up, so a carry that was cut off can finish
      await takeCarriedGuestChat(rana.id, guestId);
      expect(await guestChatHandedTo(guestId, rana.uuid)).toEqual({ handed: true });
      expect(await guestChatHandedTo(guestId, other.uuid)).toEqual({ handed: false });
      expect(await guestChatHandedTo(randomUUID(), rana.uuid)).toEqual({ handed: false });
      expect(await guestChatHandedTo(guestId, 'nobody')).toEqual({ handed: false });
      expect(await guestChatHandedTo(undefined, rana.uuid)).toEqual({ handed: false });
    });

    it('reads the windows only once it holds the locks: a claim that waited while another opened a new window counts in the new one', async () => {
      const a = await universe('lockwin');
      const guestId = guest();
      const key = `gb:guest:${guestId}`;
      const longAgo = new Date(Date.now() - 4 * 3_600_000);
      // Two replies from the old window, which is still running when the claim begins
      for (const n of [1, 2]) await prisma.guestBrickReply.create({ data: { turnId: `old-${randomUUID()}-${n}`, guestKey: guestId, universeKey: a.id, createdAt: longAgo } });
      await prisma.replyWindow.create({ data: { key, startedAt: new Date(Date.now() - 4.9 * 3_600_000) } });
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked: () => void = () => undefined;
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      // Another claim holds the guest's lock and, before it lets go, has moved the window on and counted one reply in the new one
      const other = prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`gb:pool:${a.id}`}))`;
        locked();
        await held;
        await tx.replyWindow.update({ where: { key }, data: { startedAt: new Date() } });
        await tx.guestBrickReply.create({ data: { turnId: `new-${randomUUID()}`, guestKey: guestId, universeKey: a.id, createdAt: new Date() } });
      });
      await lockTaken;
      const claiming = claim(guestId, a.roomUrl);
      // The claim has reached the database and is waiting on the lock the other one holds
      await waitUntilBlockedOnLock();
      release();
      await other;
      expect(await claiming).toMatchObject({ allowed: true, counted: true });
    });

    it('a failed turn tried again from another universe is counted in that universe', async () => {
      const a = await universe('retry-a');
      const b = await universe('retry-b');
      const guestId = guest();
      const again = turn();
      await claim(guestId, a.roomUrl, again);
      await finishGuestBrickReply(again, { failed: true });
      expect(await claim(guestId, b.roomUrl, again)).toMatchObject({ allowed: true, counted: true });
      expect((await prisma.guestBrickReply.findUniqueOrThrow({ where: { turnId: again } })).universeKey).toBe(b.id);
    });

    it('does nothing when the guest never talked to the Brick, or only had a reply that failed', async () => {
      const a = await universe('quiet');
      const lina = await person('lina-in');
      expect(await adoptGuestChat(guest(), lina.id)).toEqual({ adopted: false });
      const failedOnly = guest();
      const failed = turn();
      await claim(failedOnly, a.roomUrl, failed);
      await finishGuestBrickReply(failed, { failed: true });
      expect(await adoptGuestChat(failedOnly, lina.id)).toEqual({ adopted: false });
      expect(await bricksOf(lina.id)).toBe(0);
      expect(await prisma.guestBrickHandover.count({ where: { userId: lina.id } })).toBe(0);
    });

    it('makes no Brick and hands over nothing to a person who deleted theirs on purpose', async () => {
      const a = await universe('deleted');
      const maha = await person('maha-in');
      const { brick } = await ensureDefaultBrick(maha.id);
      await prisma.bot.delete({ where: { id: brick!.id } });
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      expect(await adoptGuestChat(guestId, maha.id)).toEqual({ adopted: false });
      expect(await bricksOf(maha.id)).toBe(0);
      expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId } })).toBe(0);
    });

    it('lets a chat expire: one older than a guest’s files stay is not handed over, and one nobody picked up is not given out', async () => {
      const a = await universe('expire');
      const sara = await person('sara-old');
      const old = guest();
      const stale = turn();
      await claim(old, a.roomUrl, stale);
      await prisma.guestBrickReply.update({ where: { turnId: stale }, data: { createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } });
      expect(await adoptGuestChat(old, sara.id)).toEqual({ adopted: false });

      const waiting = guest();
      await claim(waiting, a.roomUrl);
      expect(await adoptGuestChat(waiting, sara.id)).toEqual({ adopted: true });
      await prisma.guestBrickHandover.update({ where: { guestKey: waiting }, data: { claimedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } });
      expect(await takeCarriedGuestChat(sara.id, waiting)).toEqual({ carried: false });
    });

    it('never hands over an id that is a signed-in account’s own', async () => {
      const a = await universe('account');
      const real = await person('real');
      const other = await person('other-in');
      await prisma.guestBrickReply.create({ data: { turnId: turn(), guestKey: real.uuid, universeKey: a.id } });
      expect(await adoptGuestChat(real.uuid, other.id)).toEqual({ adopted: false });
      await prisma.guestBrickReply.deleteMany({ where: { guestKey: real.uuid } });
    });

    it('goes with the account: leaving removes what was handed to it', async () => {
      const a = await universe('leaving');
      const leaving = await person('leaving');
      const guestId = guest();
      await claim(guestId, a.roomUrl);
      await adoptGuestChat(guestId, leaving.id);
      await prisma.user.delete({ where: { id: leaving.id } });
      expect(await prisma.guestBrickHandover.count({ where: { guestKey: guestId } })).toBe(0);
    });
  });

  it('keeps no words: a counted reply is a guest id, a universe, a time and what it took, and nothing else', async () => {
    const a = await universe('totals');
    const id = guest();
    const t = turn();
    await talk(id, a.roomUrl);
    await claim(id, a.roomUrl, t);
    const row = await prisma.guestBrickReply.findUniqueOrThrow({ where: { turnId: t } });
    expect(Object.keys(row).sort()).toEqual(['costMicros', 'createdAt', 'failed', 'guestKey', 'id', 'tokensUsed', 'turnId', 'universeKey']);
  });
});
