/**
 * Usage rows say where a reply was given and who it was for (Orbit #491, game #1159 step 6). A signed-in person is
 * matched to their Orbit account; a guest is only counted; a bot server from before it leaves all three empty.
 */
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { POST as trackUsage } from '@/app/api/bots/ai-usage/route';
import { readUsageChannel } from '@/lib/usage-person';
import { recordModelCall } from '@/lib/meter';

jest.mock('@/lib/db', () => ({
  prisma: {
    botsAiProvider: { findUnique: jest.fn(), findFirst: jest.fn() },
    botsAiUsage: { create: jest.fn(async () => ({})), findUnique: jest.fn(async () => null) },
    user: { findUnique: jest.fn() },
    bot: { findUnique: jest.fn() },
    brickItemRun: { findFirst: jest.fn() },
    // A reply row is written under the voice reservation lock, in a transaction (the stand-in hands this same object over as the transaction)
    $executeRaw: jest.fn(async () => 0),
    $transaction: jest.fn(async (run: unknown) => (typeof run === 'function' ? run(jest.requireMock('@/lib/db').prisma) : Promise.all(run as unknown[]))),
  },
}));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/meter', () => ({ recordModelCall: jest.fn(async () => null) }));

const provider = prisma.botsAiProvider as unknown as Record<'findUnique', jest.Mock>;
const usage = prisma.botsAiUsage as unknown as Record<'create' | 'findUnique', jest.Mock>;
const users = prisma.user as unknown as Record<'findUnique', jest.Mock>;
const bots = prisma.bot as unknown as Record<'findUnique', jest.Mock>;
const runs = prisma.brickItemRun as unknown as Record<'findFirst', jest.Mock>;

const track = (body: object) =>
  trackUsage(new NextRequest('http://localhost:3333/api/bots/ai-usage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId: 'b1', providerId: 'deepseek-flash', tokensUsed: 900, ...body }) }));
const saved = () => usage.create.mock.calls[0][0].data;

beforeEach(() => {
  usage.create.mockReset().mockResolvedValue({});
  users.findUnique.mockReset().mockResolvedValue(null);
  bots.findUnique.mockReset().mockResolvedValue({ ownerId: 'user-owner' });
  runs.findFirst.mockReset().mockResolvedValue(null);
  provider.findUnique.mockResolvedValue({ providerId: 'deepseek-flash', ownerId: null });
});

describe('where a reply was given', () => {
  it('keeps direct messages and nearby chat apart', async () => {
    await track({ channel: 'dm' });
    await track({ channel: 'nearby' });
    expect(usage.create.mock.calls.map((call) => call[0].data.channel)).toEqual(['dm', 'nearby']);
  });

  it("reads the bot server's own word for nearby chat", () => {
    expect(readUsageChannel('world')).toBe('nearby');
  });

  it('saves anything else as not split', async () => {
    await track({ channel: 'carrier-pigeon' });
    expect(saved().channel).toBeNull();
  });
});

describe('a model call a goal or task made', () => {
  // The row is written after the owner is looked up, in the chain that answers the bot server at once
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('is the usage of the Brick’s owner even when the bot server names nobody, or names a guest', async () => {
    await track({ channel: 'task', runId: 'run-1' });
    await track({ channel: 'task', userId: 'wa-guest', isGuest: true });
    await settle();
    expect(usage.create.mock.calls.map((call) => call[0].data)).toEqual([
      expect.objectContaining({ channel: 'task', talkedPersonId: 'user-owner', talkedGuest: false, brickRunId: 'run-1' }),
      expect.objectContaining({ channel: 'task', talkedPersonId: 'user-owner', talkedGuest: false }),
    ]);
  });

  it('stays with whoever’s goal or task it was when the Brick has been handed on since it began', async () => {
    runs.findFirst.mockResolvedValue({ item: { ownerId: 'user-before' } });
    await track({ channel: 'task', runId: 'run-1' });
    await settle();
    expect(runs.findFirst).toHaveBeenCalledWith({ where: { id: 'run-1', item: { botId: 'b1' } }, select: { countedAt: true, attempts: true, item: { select: { ownerId: true } } } });
    expect(saved()).toMatchObject({ talkedPersonId: 'user-before' });
  });

  it('is still written when the owner cannot be looked up: logged, with the person the bot server named, never dropped', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      bots.findUnique.mockRejectedValue(new Error('connection lost'));
      users.findUnique.mockResolvedValue({ id: 'user-sara', isGuest: false });
      const answer = await track({ channel: 'task', userId: 'wa-uuid-sara', isGuest: false });
      expect(await answer.json()).toEqual({ status: 'tracked' });
      await settle();
      expect(usage.create).toHaveBeenCalledTimes(1);
      expect(saved()).toMatchObject({ channel: 'task', talkedPersonId: 'user-sara' });
      expect(log).toHaveBeenCalledWith('Error looking up whose Brick made a task call:', expect.any(Error));
    } finally {
      log.mockRestore();
    }
  });

  it('answers at once, before the owner is looked up', async () => {
    let release: (value: { ownerId: string }) => void = () => undefined;
    bots.findUnique.mockReturnValue(new Promise((resolve) => (release = resolve)));
    const answer = await track({ channel: 'task' });
    expect(await answer.json()).toEqual({ status: 'tracked' });
    expect(usage.create).not.toHaveBeenCalled();
    release({ ownerId: 'user-owner' });
    await settle();
    expect(saved()).toMatchObject({ talkedPersonId: 'user-owner' });
  });

  it('leaves a call of chat as the bot server told it', async () => {
    await track({ channel: 'dm' });
    expect(saved().talkedPersonId).toBeNull();
    expect(bots.findUnique).not.toHaveBeenCalled();
  });
});

describe('who it was for', () => {
  it('names a signed-in person by their Orbit account', async () => {
    users.findUnique.mockResolvedValue({ id: 'user-sara', isGuest: false });
    await track({ userId: 'wa-uuid-sara', isGuest: false, channel: 'dm' });
    expect(users.findUnique).toHaveBeenCalledWith({ where: { uuid: 'wa-uuid-sara' }, select: { id: true, isGuest: true } });
    expect(saved()).toMatchObject({ talkedUserId: 'wa-uuid-sara', talkedPersonId: 'user-sara', talkedGuest: false });
  });

  it('finds someone who signed in with an email by that email', async () => {
    users.findUnique.mockResolvedValue({ id: 'user-omar', isGuest: false });
    await track({ userId: 'omar@example.com', isGuest: false });
    expect(users.findUnique).toHaveBeenCalledWith({ where: { email: 'omar@example.com' }, select: { id: true, isGuest: true } });
    expect(saved()).toMatchObject({ talkedPersonId: 'user-omar', talkedGuest: false });
  });

  it('counts a guest without looking them up or naming them', async () => {
    await track({ userId: 'wa-uuid-guest', isGuest: true, channel: 'nearby' });
    expect(users.findUnique).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ talkedUserId: 'wa-uuid-guest', talkedPersonId: null, talkedGuest: true });
  });

  it('counts someone Orbit does not know as a guest', async () => {
    await track({ userId: 'wa-uuid-unknown', isGuest: false });
    expect(saved()).toMatchObject({ talkedPersonId: null, talkedGuest: true });
  });

  it('counts an Orbit guest account as a guest', async () => {
    users.findUnique.mockResolvedValue({ id: 'user-guest', isGuest: true });
    await track({ userId: 'wa-uuid-guest-account', isGuest: false });
    expect(saved()).toMatchObject({ talkedPersonId: null, talkedGuest: true });
  });

  it('still saves the reply when the lookup fails', async () => {
    users.findUnique.mockRejectedValue(new Error('db down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const response = await track({ userId: 'wa-uuid-sara', isGuest: false });
    spy.mockRestore();
    expect(response.status).toBe(200);
    expect(saved()).toMatchObject({ botId: 'b1', talkedPersonId: null, talkedGuest: false });
  });

  it('keeps what the bot server said about the speaker when the lookup fails, and says nothing when it told nothing', async () => {
    users.findUnique.mockRejectedValue(new Error('db down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await track({ userId: 'wa-uuid-sara' });
    spy.mockRestore();
    expect(saved()).toMatchObject({ talkedPersonId: null, talkedGuest: null });
  });

  it('never takes a person id from the request', async () => {
    await track({ talkedPersonId: 'user-someone-else', userId: 'wa-uuid-guest', isGuest: true });
    expect(saved().talkedPersonId).toBeNull();
  });
});

describe('a bot server from before this', () => {
  it('leaves where and who empty, as on older rows', async () => {
    await track({});
    expect(users.findUnique).not.toHaveBeenCalled();
    expect(saved()).toMatchObject({ channel: null, talkedUserId: null, talkedPersonId: null, talkedGuest: null });
  });

  it('keeps whose key paid from the provider row', async () => {
    provider.findUnique.mockResolvedValue({ providerId: 'key-1', ownerId: 'maker-1' });
    await track({ providerId: 'key-1', keyOwnerId: 'someone-else' });
    expect(saved().keyOwnerId).toBe('maker-1');
  });
});

describe('the meter’s books (game #1998)', () => {
  const books = recordModelCall as unknown as jest.Mock;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const row = (over: object = {}) => ({
    id: 41,
    keyOwnerId: null,
    talkedUserId: 'wa-uuid-sara',
    talkedPersonId: 'user-sara',
    talkedGuest: false,
    channel: 'dm',
    tokensUsed: 900,
    apiCalls: 1,
    error: false,
    greeting: false,
    costBasis: 'priced',
    costMicros: 1200,
    inputTokens: 700,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 200,
    reasoningTokens: 0,
    timestamp: new Date('2026-11-11T10:00:00Z'),
    ...over,
  });

  beforeEach(() => books.mockClear());

  it('copies the call from the row that was just counted, with the same ids and the same figures', async () => {
    usage.create.mockResolvedValue(row());
    await track({ userId: 'wa-uuid-sara', providerId: 'deepseek-flash', channel: 'dm' });
    await flush();
    expect(books).toHaveBeenCalledTimes(1);
    expect(books.mock.calls[0][0]).toMatchObject({
      usageRowId: 41,
      botId: 'b1',
      clientEventId: null,
      providerId: 'deepseek-flash',
      keyOwnerId: null,
      talkedPersonId: 'user-sara',
      costBasis: 'priced',
      costMicros: 1200,
      occurredAt: new Date('2026-11-11T10:00:00Z'),
    });
  });

  it('passes on the bot server’s own id for the call, so a report sent twice is one event in the books', async () => {
    usage.create.mockResolvedValue(row());
    await track({ eventId: 'turn-9' });
    await flush();
    expect(books.mock.calls[0][0].clientEventId).toBe('turn-9');
  });

  it('answers the report even when the books are down', async () => {
    usage.create.mockResolvedValue(row());
    books.mockRejectedValueOnce(new Error('books down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const response = await track({});
    await flush();
    spy.mockRestore();
    expect(response.status).toBe(200);
  });
});

describe('a reply row written under the voice lock', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('is not written a second time when the transaction failed after the row was committed (the answer to the commit was lost): the second write meets the report key, exactly', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      usage.create.mockReset().mockResolvedValue({ id: 77, botId: 'b1' });
      usage.findUnique.mockReset();
      // The first write went through and its commit answer was lost: the transaction rejects, and the plain write meets the key already there
      (prisma.$transaction as jest.Mock).mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
        await work({ $executeRaw: jest.fn(async () => 1), botsAiUsage: { create: usage.create } });
        throw new Error('Connection terminated before the commit was acknowledged');
      });
      usage.create.mockResolvedValueOnce({ id: 77, botId: 'b1' }).mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed on report_key'), { code: 'P2002' }));
      usage.findUnique.mockResolvedValueOnce({ id: 77, botId: 'b1' });
      const answer = await track({ channel: 'dm', userId: 'wa-guest', isGuest: true, eventId: 'turn-1' });
      expect(await answer.json()).toEqual({ status: 'tracked' });
      await settle();
      // Both writes carried the same key, and the second one answered with the row that was there instead of making another
      expect(usage.create).toHaveBeenCalledTimes(2);
      const first = usage.create.mock.calls[0][0].data.reportKey;
      expect(first).toEqual(expect.any(String));
      expect(usage.create.mock.calls[1][0].data.reportKey).toBe(first);
      expect(usage.findUnique).toHaveBeenCalledWith({ where: { reportKey: first } });
    } finally {
      usage.create.mockReset().mockResolvedValue({});
      usage.findUnique.mockReset().mockResolvedValue(null);
      log.mockRestore();
    }
  });

  it('gives every report its own key, made by Orbit and never taken from the request', async () => {
    usage.create.mockReset().mockResolvedValue({ id: 77, botId: 'b1' });
    await track({ reportKey: 'from-the-request', eventId: 'turn-9' });
    await track({ reportKey: 'from-the-request', eventId: 'turn-9' });
    await settle();
    const [one, two] = usage.create.mock.calls.map((call) => call[0].data.reportKey);
    expect(one).not.toBe('from-the-request');
    expect(two).not.toBe('from-the-request');
    expect(one).not.toBe(two);
  });

  it('a different database error on the second write is not taken for a row already written', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      usage.create.mockReset().mockRejectedValue(Object.assign(new Error('boom'), { code: 'P1001' }));
      usage.findUnique.mockReset().mockResolvedValue(null);
      await track({ channel: 'dm', userId: 'wa-guest', isGuest: true });
      await settle();
      expect(usage.findUnique).not.toHaveBeenCalled();
    } finally {
      usage.create.mockReset().mockResolvedValue({});
      usage.findUnique.mockReset().mockResolvedValue(null);
      log.mockRestore();
    }
  });

  it('is still written, without the lock, when the transaction cannot be had: logged, never lost from the counts and the books', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error('Timed out fetching a new connection'));
      const answer = await track({ channel: 'dm', userId: 'wa-guest', isGuest: true });
      expect(await answer.json()).toEqual({ status: 'tracked' });
      await settle();
      expect(usage.create).toHaveBeenCalledTimes(1);
      expect(saved()).toMatchObject({ botId: 'b1', channel: 'dm', talkedUserId: 'wa-guest' });
      expect(log).toHaveBeenCalledWith(expect.stringContaining('without'), expect.any(Error));
    } finally {
      log.mockRestore();
    }
  });
});

describe('a look Universe AI’s vision took at an image (the describe call)', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('is stored as a look at an image and not as a greeting, outside the voice lock, and the books are told so', async () => {
    (prisma.$transaction as jest.Mock).mockClear();
    (recordModelCall as jest.Mock).mockClear();
    usage.create.mockReset().mockResolvedValue({ id: 5, imageRead: true, greeting: false });
    // The bot server marks it a greeting too, so an Orbit from before this keeps it out of the reply counts
    await track({ imageRead: true, greeting: true, channel: 'dm' });
    await settle();
    expect(saved()).toMatchObject({ imageRead: true, greeting: false, error: false });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect((recordModelCall as jest.Mock).mock.calls[0][0]).toMatchObject({ imageRead: true, greeting: false });
  });

  it('is never set by a bot server from before it, nor by anything but a plain yes', async () => {
    usage.create.mockReset().mockResolvedValue({});
    await track({});
    await track({ greeting: true });
    await track({ imageRead: 'yes' });
    await settle();
    expect(usage.create.mock.calls.map((call) => [call[0].data.imageRead, call[0].data.greeting])).toEqual([
      [false, false],
      [false, true],
      [false, false],
    ]);
  });
});
