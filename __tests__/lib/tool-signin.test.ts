/**
 * A tool's lost sign-in (game #1819): what the bot server reports is kept on the connection, one card per person and bot goes to
 * whoever connected it (the bot's maker for old connections), it is told once per outage, and reconnecting clears it.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { canManageBotMcpServers, preloadBotRules } from '@/lib/bot-permissions';
import { describeToolSignIn, toolSignInHref, type ToolSignInNoticeData } from '@/lib/tool-signin-words';
import { dropOrphanedToolSignInNotices, markToolReconnected, noteToolWorked, reportToolSignIn, syncToolSignInNotices } from '@/lib/tool-signin';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
// Who still manages a bot's tools is the tools page's own rule; here it is a switch
jest.mock('@/lib/bot-permissions', () => ({ canManageBotMcpServers: jest.fn(), preloadBotRules: jest.fn() }));
// The notices are worked out inside one transaction that first takes a lock on the bot: the transaction hands the same
// mocks to its callback, and `$executeRaw` is the lock.
jest.mock('@/lib/db', () => {
  const prisma: Record<string, unknown> = {
    bot: { findUnique: jest.fn(), findMany: jest.fn() },
    user: { findUnique: jest.fn() },
    botMcpServer: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    userNotice: { findMany: jest.fn(), update: jest.fn(), createMany: jest.fn(), updateMany: jest.fn() },
    $executeRaw: jest.fn(),
  };
  prisma.$transaction = jest.fn((work: (tx: unknown) => unknown) => work(prisma));
  return { prisma };
});

const db = prisma as unknown as {
  bot: { findUnique: jest.Mock; findMany: jest.Mock };
  user: { findUnique: jest.Mock };
  botMcpServer: Record<'findFirst' | 'findUnique' | 'findMany' | 'updateMany' | 'update', jest.Mock>;
  userNotice: Record<'findMany' | 'update' | 'createMany' | 'updateMany', jest.Mock>;
  $executeRaw: jest.Mock;
  $transaction: jest.Mock;
};
const addNotice = db.userNotice.createMany;
const mayManage = canManageBotMcpServers as jest.Mock;
const created = (index = 0) => addNotice.mock.calls[index][0].data[0];
const dismissed = () => db.userNotice.updateMany.mock.calls.map(([call]) => call.where.id);

const BOT = { id: 'bot-1', name: 'Tavily Researcher', createdById: 'maker', roomId: 'room-1', mcpServers: [{ connectedById: 'yousef' }, { connectedById: 'sara' }], room: { world: { universe: { name: 'autonode-labs' } } } };
const T1 = new Date('2026-11-05T09:54:00.000Z');
const T2 = new Date('2026-11-05T09:58:00.000Z');
const tavily = { id: 's1', name: 'Tavily', authType: 'oauth', signInLostAt: T1, connectedById: 'yousef' };
const attio = { id: 's2', name: 'Attio', authType: 'oauth', signInLostAt: T2, connectedById: 'yousef' };

beforeEach(() => {
  jest.resetAllMocks();
  db.bot.findUnique.mockResolvedValue(BOT);
  db.userNotice.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation((work: (tx: unknown) => unknown) => work(prisma));
  db.userNotice.createMany.mockResolvedValue({ count: 1 });
  db.botMcpServer.update.mockResolvedValue({});
  db.user.findUnique.mockResolvedValue({ email: 'someone@example.test' });
  mayManage.mockResolvedValue(true);
});

const data = (servers: ToolSignInNoticeData['servers']): ToolSignInNoticeData => ({ botId: 'bot-1', bot: 'Tavily Researcher', universe: 'autonode-labs', servers });
const at = (iso: string) => ({ id: 'x', name: 'x', kind: 'oauth' as const, at: iso });

/** A failure counts only when it is newer than the last reconnect and the last call that worked */
// What an "ok" clears is never what belongs to a key saved after it
const ofThisKey = (when: Date) => ({ AND: [{ OR: [{ reconnectedAt: null }, { reconnectedAt: { lte: when } }] }] });
const newerThan = (when: Date) => ({ AND: [{ OR: [{ reconnectedAt: null }, { reconnectedAt: { lt: when } }] }, { OR: [{ lastWorkedAt: null }, { lastWorkedAt: { lt: when } }] }] });

// A refusal or silence met when the app was opened is also old news once its list has opened since; one met on a real call never is
const newerThanOpening = (when: Date) => ({ AND: [...newerThan(when).AND, { OR: [{ listOpenedAt: null }, { listOpenedAt: { lt: when } }] }] });

describe('a real call', () => {
  it('that was refused is marked as one, also on a mark made when the app was opened', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    await reportToolSignIn('bot-1', 's1', { state: 'expired', at: T1, status: 401, onCall: true });
    expect(db.botMcpServer.updateMany.mock.calls[0][0].data.signInLostOnCall).toBe(true);
    expect(db.botMcpServer.updateMany.mock.calls[1][0]).toEqual({
      where: { id: 's1', botId: 'bot-1', signInLostAt: { not: null }, ...newerThan(db.botMcpServer.updateMany.mock.calls[0][0].data.signInLostAt) },
      data: { signInLostOnCall: true },
    });
  });

  it('that worked is kept, and marks nothing as connected again on an app that was never down', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ connectionId: null, signInLostAt: null, noAnswerAt: null, connection: null });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 1 });
    expect(await noteToolWorked('bot-1', 's1', T2)).toEqual({ changed: false });
    // A call from before a new key or sign-in writes nothing: the time of the last reconnect is part of the rule
    const where = { id: 's1', botId: 'bot-1', AND: [{ OR: [{ lastWorkedAt: null }, { lastWorkedAt: { lt: T2 } }] }, { OR: [{ reconnectedAt: null }, { reconnectedAt: { lte: T2 } }] }] };
    expect(db.botMcpServer.updateMany.mock.calls).toEqual([[{ where, data: { lastWorkedAt: T2 } }]]);
  });

  it('compares the reconnect with the earlier time, when the report says how long ago', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ connectionId: null, signInLostAt: null, noAnswerAt: null, connection: null });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    const keyAt = new Date(T2.getTime() - 1000);
    await noteToolWorked('bot-1', 's1', T2, keyAt);
    expect(db.botMcpServer.updateMany.mock.calls[0][0].where.AND[1]).toEqual({ OR: [{ reconnectedAt: null }, { reconnectedAt: { lte: keyAt } }] });
  });

  it('finishes cards an earlier report left unfinished, though there is nothing left to clear', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ connectionId: null, signInLostAt: null, noAnswerAt: null, connection: null });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    db.botMcpServer.findUnique.mockResolvedValue({ botId: 'bot-1', signInLostAt: null, noticesPendingAt: null });
    await noteToolWorked('bot-1', 's1', T2);
    expect(db.botMcpServer.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 's1' } }));
  });

  it('clears a refusal saved between its first look and its own write', async () => {
    const up = { connectionId: null, signInLostAt: null, noAnswerAt: null, connection: null };
    db.botMcpServer.findFirst.mockResolvedValueOnce(up).mockResolvedValueOnce({ ...up, signInLostAt: T1 }).mockResolvedValue({ id: 's1', connectionId: null });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 1 });
    expect(await noteToolWorked('bot-1', 's1', T2)).toEqual({ changed: true });
    expect(db.botMcpServer.updateMany.mock.calls.some(([args]) => args.data.signInLostAt === null)).toBe(true);
  });

  it('is a 404 for a bot with no such server', async () => {
    db.botMcpServer.findFirst.mockResolvedValue(null);
    expect(await noteToolWorked('bot-1', 'nope')).toBeNull();
  });
});

describe('the words of the card', () => {
  it('names one tool, says what the bot does meanwhile and writes the time with the clock it is given', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily' }]), () => '12:54 PM');
    expect(words).toEqual({
      title: 'Tavily Researcher can’t use Tavily',
      badge: 'Sign-in expired',
      body: 'In autonode-labs. Tavily stopped accepting this Brick’s sign-in at 12:54 PM. Until it’s reconnected, this Brick answers without its apps and tells people who ask for them.',
    });
  });

  it('names two together with both times, and leaves the times out without a clock', () => {
    const servers = [{ ...at(T1.toISOString()), name: 'Tavily' }, { ...at(T2.toISOString()), id: 'y', name: 'Attio' }];
    expect(describeToolSignIn(data(servers), (iso) => (iso === T1.toISOString() ? '12:54 PM' : '12:58 PM'))).toMatchObject({
      title: 'Tavily Researcher can’t use Tavily and Attio',
      body: expect.stringContaining('Both stopped accepting this Brick’s sign-in (12:54 PM and 12:58 PM). Until they’re reconnected'),
    });
    expect(describeToolSignIn(data(servers)).body).toContain('Both stopped accepting this Brick’s sign-in. Until');
  });

  it('calls a refused key a key, and says a tap replaces it', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key' }]), () => '12:54 PM');
    expect(words).toEqual({ title: 'Tavily Researcher can’t use Tavily', badge: 'Key refused', body: 'In autonode-labs. Tavily refused this Brick’s key at 12:54 PM. Tap to replace it.' });
  });

  it('writes the refused key in Arabic for a reader whose language is Arabic', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key' }]), () => '12:54', true);
    expect(words.badge).toBe('المفتاح مرفوض');
    expect(words.body).toContain('رفض Tavily مفتاح');
  });

  it('counts two refused keys together', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key' }, { ...at(T2.toISOString()), id: 'y', name: 'Attio', kind: 'key' }]));
    expect(words.body).toBe('In autonode-labs. Both refused this Brick’s key. Tap to replace them.');
  });

  it('sends the key of an app lent to the Brick to the game’s Apps, where it is replaced', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key', shared: true }]));
    expect(words.body).toBe('In autonode-labs. Tavily refused this Brick’s key. In the game, open Chat, then Bricks, then Apps, and tap Replace key.');
    expect(toolSignInHref(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key', shared: true }]))).toBeNull();
  });
});

describe('the words for someone told about an App that is not theirs to fix', () => {
  const lent = (id: string, name: string, extra: object) => ({ id, name, kind: 'oauth' as const, at: T1.toISOString(), shared: true, borrowed: true, ...extra });

  it('asks them to ask whoever shared it, for a sign-in and for a key, in both languages', () => {
    const words = describeToolSignIn(data([lent('s1', 'Tavily', {})]));
    expect(words.body).toContain('Tavily needs to be reconnected. Ask the person who shared it with you to reconnect it in Apps.');
    const key = describeToolSignIn(data([lent('s1', 'Tavily', { kind: 'key' })]));
    expect(key.body).toContain('refused this Brick’s key. Tavily needs to be reconnected.');
    expect(key.body).not.toContain('Replace key');
    expect(describeToolSignIn(data([lent('s1', 'Tavily', { kind: 'key' })]), undefined, true).body).toContain('اطلب ممّن شاركه معك إعادة ربطه');
  });

  it('asks them to ask the owner about a refused header, without telling them to disconnect or edit', () => {
    const words = describeToolSignIn(data([lent('s1', 'Stitch', { kind: 'open', header: true })]));
    expect(words.badge).toBe('Extra header rejected');
    expect(words.body).toContain('Stitch rejected an extra header. Ask the owner to update the server settings.');
    expect(words.body).not.toMatch(/disconnect|Edit server/);
  });

  it('keeps the way to fix their own beside it', () => {
    const words = describeToolSignIn(data([{ id: 's1', name: 'Attio', kind: 'key', at: T1.toISOString() }, lent('s2', 'Tavily', { kind: 'key' })]));
    expect(words.body).toContain('Tap to replace the key of Attio.');
    expect(words.body).toContain('Tavily needs to be reconnected.');
  });
});

describe('the words for a refused extra header', () => {
  it('does not ask for a sign-in: it says where the header is changed', () => {
    const words = describeToolSignIn(data([{ id: 's1', name: 'Stitch', kind: 'open', at: T1.toISOString(), header: true }]));
    expect(words.badge).toBe('Extra header rejected');
    expect(words.body).toContain('Stitch refused what its extra header sends. In the game, open this App and tap Edit server to change it.');
    expect(words.body).not.toContain('asks for a sign-in');
  });

  it('sends a lent App, which is not edited from a Brick, to be connected again', () => {
    const words = describeToolSignIn(data([{ id: 's1', name: 'Stitch', kind: 'open', at: T1.toISOString(), shared: true }]));
    expect(words.body).toContain('Stitch now asks for a sign-in. In the game, open Chat, then Bricks, then Apps, disconnect it and connect it again.');
    expect(words.body).not.toContain('Edit server');
  });

  it('says which App each way is for when one is the Brick’s own and one is lent', () => {
    const words = describeToolSignIn(data([{ id: 's1', name: 'Stitch', kind: 'open', at: T1.toISOString() }, { id: 's2', name: 'Attio', kind: 'open', at: T1.toISOString(), shared: true }]));
    expect(words.body).toContain('For Stitch: in the game, open this App and tap Edit server to add it. For Attio: in the game, open Chat');
  });
});

describe('the words when a key app is mixed with the bot’s own connections', () => {
  it('tells a key app to be replaced in Apps, and the key connection as before, without calling the key app this bot’s', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key' }, { ...at(T2.toISOString()), id: 'y', name: 'Stripe', kind: 'direct' }]), () => '12:54 PM');
    expect(words.body).toBe('In autonode-labs. Tavily stopped accepting this Brick’s key at 12:54 PM. Tap to replace the key of Tavily. Stripe stopped accepting your key: in the game, open Chat, then Bricks, then Apps, and tap Replace key.');
    expect(words.body).not.toMatch(/Stripe stopped accepting this (bot|Brick)/);
  });

  it('keeps the sign-in words for the ones to reconnect and sends the key app to Apps', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Attio' }, { ...at(T2.toISOString()), id: 'y', name: 'Stripe', kind: 'direct' }, { ...at(T2.toISOString()), id: 'z', name: 'Exa', kind: 'direct' }]));
    expect(words.badge).toBe('Sign-in expired');
    expect(words.body).toContain('Attio stopped accepting this Brick’s sign-in. Until it’s reconnected');
    expect(words.body).toContain('Stripe and Exa stopped accepting your keys: in the game, open Chat, then Bricks, then Apps, and tap Replace key.');
  });
});

describe('the words for a server with no sign-in at all', () => {
  it('is not called a key, and the hint is where a sign-in is added', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Open', kind: 'open' }]), () => '12:54 PM');
    expect(words.badge).toBe('Sign-in needed');
    expect(words.body).not.toMatch(/API key/);
    expect(words.body).toContain('tap Edit server to add it.');
  });

  it('says which key to replace when the card is mixed', () => {
    const words = describeToolSignIn(data([{ ...at(T1.toISOString()), name: 'Tavily', kind: 'key' }, { ...at(T2.toISOString()), id: 'y', name: 'Attio', kind: 'oauth' }]), () => '12:54 PM');
    expect(words.body).toContain('stopped accepting this Brick’s sign-in or key');
    expect(words.body).toContain('Tap to replace the key of Tavily.');
  });
});

describe('the bot server’s report', () => {
  it('is a 404 for a bot with no such server', async () => {
    db.botMcpServer.findFirst.mockResolvedValue(null);
    expect(await reportToolSignIn('bot-1', 'nope', { state: 'expired' })).toBeNull();
  });

  it('keeps the first time as "since": only a connection that is not already expired changes', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    // The first report's write is the first call; the cards' marker is cleared after it, and the second report finds the connection already expired
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    db.botMcpServer.updateMany.mockResolvedValueOnce({ count: 1 });
    db.botMcpServer.findUnique.mockResolvedValueOnce({ botId: 'bot-1', signInLostAt: T1, noticesPendingAt: new Date() });
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    expect(await reportToolSignIn('bot-1', 's1', { state: 'expired', at: T1, status: 401 })).toEqual({ changed: true });
    expect(await reportToolSignIn('bot-1', 's1', { state: 'expired', at: T2, status: 401 })).toEqual({ changed: false });
    expect(db.botMcpServer.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 's1', botId: 'bot-1', signInLostAt: null, ...newerThanOpening(T1) },
      data: { signInLostAt: T1, signInLostStatus: 401, signInLostOnCall: false, noAnswerAt: null, noticesPendingAt: expect.any(Date) },
    });
    expect(addNotice).toHaveBeenCalledTimes(1);
  });

  it('ignores a failure seen before the tool was connected again: the stored state and the cards stay as they are', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    // The database finds no row: its reconnectedAt is later than the failure
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    expect(await reportToolSignIn('bot-1', 's1', { state: 'expired', at: T1, status: 401 })).toEqual({ changed: false });
    expect(db.botMcpServer.updateMany.mock.calls[0][0].where.AND).toEqual(newerThanOpening(T1).AND);
    expect(addNotice).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('takes a time from the future as now', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    const before = Date.now();
    await reportToolSignIn('bot-1', 's1', { state: 'expired', at: new Date(Date.now() + 3_600_000) });
    const saved = db.botMcpServer.updateMany.mock.calls[0][0].data.signInLostAt as Date;
    expect(saved.getTime()).toBeGreaterThanOrEqual(before);
    expect(saved.getTime()).toBeLessThan(before + 5_000);
  });

  it('keeps "didn’t answer" apart: it never replaces an expired sign-in and tells nobody', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 1 });
    expect(await reportToolSignIn('bot-1', 's1', { state: 'no-answer', at: T1 })).toEqual({ changed: true });
    expect(db.botMcpServer.updateMany.mock.calls[0][0].where).toEqual({
      id: 's1',
      botId: 'bot-1',
      signInLostAt: null,
      noAnswerAt: null,
      ...newerThanOpening(T1),
    });
    // The time of the last reconnect stays: a late "expired" from before it must still be turned away
    expect(db.botMcpServer.updateMany.mock.calls[0][0].data).toEqual({ noAnswerAt: T1 });
    expect(addNotice).not.toHaveBeenCalled();
  });

  it('"ok" clears what went down before it and takes the card down; a repeat changes nothing', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    // Each report keeps the time first, then clears (the second one finds nothing down, for either kind)
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    db.botMcpServer.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 });
    db.botMcpServer.findMany.mockResolvedValue([]);
    db.botMcpServer.findUnique.mockResolvedValueOnce({ botId: 'bot-1', signInLostAt: null, noticesPendingAt: new Date() });
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    expect(await reportToolSignIn('bot-1', 's1', { state: 'ok' })).toEqual({ changed: true });
    expect(await reportToolSignIn('bot-1', 's1', { state: 'ok' })).toEqual({ changed: false });
    expect(db.botMcpServer.updateMany.mock.calls[2][0].data).toEqual({ signInLostAt: null, signInLostStatus: null, noAnswerAt: null, noticesPendingAt: expect.any(Date) });
    expect(dismissed()).toEqual(['n1']);
  });

  it('"ok" leaves a failure seen after it alone: only what went down at or before its own time is cleared', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    expect(await reportToolSignIn('bot-1', 's1', { state: 'ok', at: T1 })).toEqual({ changed: false });
    const [, list, lost, unanswered] = db.botMcpServer.updateMany.mock.calls.map(([call]) => call);
    expect(list.data).toEqual({ listOpenedAt: T1 });
    // A list alone never clears a key turned away on a real call
    expect(lost.where).toEqual({ id: 's1', botId: 'bot-1', signInLostAt: { lte: T1 }, ...ofThisKey(T1), NOT: { signInLostOnCall: true, authType: { not: 'oauth' } } });
    expect(unanswered.where).toEqual({ id: 's1', botId: 'bot-1', noAnswerAt: { lte: T1 }, ...ofThisKey(T1) });
    expect(unanswered.data).toEqual({ noAnswerAt: null });
    expect(addNotice).not.toHaveBeenCalled();
    expect(dismissed()).toEqual([]);
  });

  it('"ok" from a call that worked clears a refusal met on a call too', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    await reportToolSignIn('bot-1', 's1', { state: 'ok', at: T1, proven: true });
    expect(db.botMcpServer.updateMany.mock.calls[1][0].where).toEqual({ id: 's1', botId: 'bot-1', signInLostAt: { lte: T1 }, ...ofThisKey(T1) });
  });

  it('"ok" also clears a "didn’t answer" from before it, and tells nobody', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    expect(await reportToolSignIn('bot-1', 's1', { state: 'ok', at: T2 })).toEqual({ changed: true });
    expect(db.userNotice.updateMany).not.toHaveBeenCalled();
  });

  it('"ok" keeps the time it saw the tool working, so an older failure that reports after it is turned away', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    // Nothing was down: the clear changes nothing, but the time is still kept, and kept before the clear
    expect(await reportToolSignIn('bot-1', 's1', { state: 'ok', at: T2 })).toEqual({ changed: false });
    const stamp = db.botMcpServer.updateMany.mock.calls[0][0];
    expect(db.botMcpServer.updateMany.mock.calls[1][0].data).toEqual({ listOpenedAt: T2 });
    expect(db.botMcpServer.updateMany.mock.calls[2][0].data).toEqual({ signInLostAt: null, signInLostStatus: null, noAnswerAt: null, noticesPendingAt: expect.any(Date) });
    // Without a real call behind it, only a sign-in is proved by its list: a key App's moment is left alone
    expect(stamp).toEqual({
      where: { id: 's1', botId: 'bot-1', OR: [{ reconnectedAt: null }, { reconnectedAt: { lt: T2 } }], authType: 'oauth' },
      data: { reconnectedAt: T2 },
    });
    // The failure from before it (T1) is refused by the same rule that guards a reconnect
    await reportToolSignIn('bot-1', 's1', { state: 'expired', at: T1 });
    expect(db.botMcpServer.updateMany.mock.calls[4][0].where.AND).toEqual(newerThanOpening(T1).AND);
  });
});

describe('a success that says how long ago', () => {
  it('is kept with the allowance, so a failure seen 0.6 seconds later is not taken for one from before it', async () => {
    db.botMcpServer.findFirst.mockResolvedValue({ id: 's1' });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    const keyAt = new Date(T2.getTime() - 1000);
    await reportToolSignIn('bot-1', 's1', { state: 'ok', at: T2, keyAt });
    expect(db.botMcpServer.updateMany.mock.calls[0][0].data).toEqual({ reconnectedAt: keyAt });
    const later = new Date(T2.getTime() + 600);
    expect(new Date(later.getTime() - 1000) > keyAt).toBe(true);
  });
});

describe('the card on Orbit home', () => {
  it('goes to whoever connected it, once, with the connection to reconnect', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(addNotice).toHaveBeenCalledTimes(1);
    expect(created()).toEqual(
      expect.objectContaining({
        userId: 'yousef',
        kind: 'tool-signin',
        dedupeKey: `tool-signin:bot-1:${T1.toISOString()}`,
        title: 'Tavily Researcher can’t use Tavily',
        badge: 'Sign-in expired',
        href: null,
        data: { botId: 'bot-1', bot: 'Tavily Researcher', universe: 'autonode-labs', servers: [{ id: 's1', name: 'Tavily', kind: 'oauth', at: T1.toISOString() }] },
      }),
    );
  });

  it('goes to the bot’s maker when the connection has no one recorded', async () => {
    db.botMcpServer.findMany.mockResolvedValue([{ ...tavily, connectedById: null }]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created().userId).toBe('maker');
  });

  it('marks a lent App as not theirs to fix when the person told does not own it', async () => {
    const lent = (ownerId: string) => ({ ...tavily, connectionId: 'c1', connection: { name: 'Tavily', authType: 'oauth', kind: 'link', signInLostAt: T1, connectedById: 'yousef', ownerId, universeId: null } });
    db.botMcpServer.findMany.mockResolvedValue([lent('sara')]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created().data.servers[0]).toMatchObject({ shared: true, borrowed: true });
    addNotice.mockClear();
    db.botMcpServer.findMany.mockResolvedValue([lent('yousef')]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created().data.servers[0]).not.toHaveProperty('borrowed');
  });

  describe('a key app (the key belongs to the person who gave it)', () => {
    const keyApp = { id: 's9', name: 'Example', authType: 'none', signInLostAt: T1, connectedById: 'maker', connectionId: 'c1', connection: { name: 'Example', authType: 'none', kind: 'direct', signInLostAt: T1, connectedById: 'maker', ownerId: 'yousef' } };

    it('goes to the one who gave the key', async () => {
      db.botMcpServer.findMany.mockResolvedValue([keyApp]);
      await syncToolSignInNotices('bot-1', { serverId: 's9', at: T1 });
      expect(created().userId).toBe('yousef');
      expect(created().badge).toBe('Key stopped working');
    });

    it('never goes to the maker, who could not replace it: when the key owner can no longer manage the Brick there is no card', async () => {
      mayManage.mockImplementation(async (userId: string) => userId !== 'yousef');
      db.botMcpServer.findMany.mockResolvedValue([keyApp]);
      await syncToolSignInNotices('bot-1', { serverId: 's9', at: T1 });
      expect(addNotice).not.toHaveBeenCalled();
    });
  });

  it('is one card for two connections of one bot, updated in place and not made again', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily, attio]);
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    await syncToolSignInNotices('bot-1', { serverId: 's2', at: T2 });
    expect(addNotice).not.toHaveBeenCalled();
    expect(db.userNotice.update).toHaveBeenCalledTimes(1);
    expect(db.userNotice.update.mock.calls[0][0].data).toMatchObject({ title: 'Tavily Researcher can’t use Tavily and Attio' });
    expect(db.userNotice.update.mock.calls[0][0].data.data.servers).toHaveLength(2);
  });

  it('stays dismissed: a connection that was already down makes no new card', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    await syncToolSignInNotices('bot-1');
    expect(addNotice).not.toHaveBeenCalled();
  });

  it('leads to the bot’s page when a key has to be pasted', async () => {
    db.botMcpServer.findMany.mockResolvedValue([{ ...tavily, authType: 'bearer' }]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created()).toEqual(expect.objectContaining({ badge: 'Key refused', href: '/admin/bots/bot-1/mcp-servers?replace=s1' }));
  });

  it('names the extra header, not the key, when one is sent in the key’s place', async () => {
    db.botMcpServer.findMany.mockResolvedValue([{ ...tavily, authType: 'bearer', headers: { authorization: 'mine' } }]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created()).toEqual(expect.objectContaining({ href: '/admin/bots/bot-1/mcp-servers' }));
    expect((created() as { data: ToolSignInNoticeData }).data.servers).toEqual([expect.objectContaining({ kind: 'open', header: true })]);
  });

  it('keeps the card for the one still down when the other comes back', async () => {
    db.botMcpServer.findMany.mockResolvedValue([attio]);
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    await syncToolSignInNotices('bot-1');
    expect(dismissed()).toEqual([]);
    expect(db.userNotice.update.mock.calls[0][0].data.title).toBe('Tavily Researcher can’t use Attio');
  });
});

describe('the card on Orbit home, when things happen together', () => {
  it('works on one bot at a time: the lock is taken first, in the same transaction as the reads and writes', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    // Who may be told is read first, outside the lock; the bot's own reads inside the transaction come after the lock
    const reads = db.bot.findUnique.mock.invocationCallOrder;
    expect(reads).toHaveLength(2);
    expect(reads[0]).toBeLessThan(db.$transaction.mock.invocationCallOrder[0]);
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(reads[1]);
    expect(db.$executeRaw.mock.calls[0].slice(1)).toEqual(['tool-signin:bot-1']);
  });

  it('takes the card down when the bot or the connection is gone', async () => {
    db.bot.findUnique.mockResolvedValue(null);
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    await syncToolSignInNotices('bot-1');
    expect(dismissed()).toEqual(['n1']);
    expect(addNotice).not.toHaveBeenCalled();
    db.userNotice.updateMany.mockClear();
    db.bot.findUnique.mockResolvedValue(BOT);
    db.botMcpServer.findMany.mockResolvedValue([]);
    await syncToolSignInNotices('bot-1');
    expect(dismissed()).toEqual(['n1']);
  });

  it('treats a card made twice for the same instant, or one the person already dismissed for it, as already told: it is skipped inside the step, never an error', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    db.userNotice.createMany.mockResolvedValue({ count: 0 });
    await expect(syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 })).resolves.toBe(true);
    expect(addNotice.mock.calls[0][0].skipDuplicates).toBe(true);
    expect(created().dedupeKey).toBe(`tool-signin:bot-1:${T1.toISOString()}`);
  });
});

describe('who is told', () => {
  it('skips someone who can no longer manage this bot’s tools, and goes to the maker instead', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    mayManage.mockImplementation(async (userId: string) => userId !== 'yousef');
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created().userId).toBe('maker');
  });

  it('works out who may be told for every connector of the bot, not only those down now: a sync that started before another connection expired must not take its card down', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    const select = db.bot.findUnique.mock.calls[0][0].select.mcpServers;
    expect(select.where).toBeUndefined();
    expect(mayManage.mock.calls.map(([userId]) => userId).sort()).toEqual(['maker', 'sara', 'yousef']);
  });

  it('makes no card, and takes an open one down, when nobody who can manage it is left', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    mayManage.mockResolvedValue(false);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(addNotice).not.toHaveBeenCalled();
    expect(dismissed()).toEqual(['n1']);
  });

  it('asks the tools page’s own rule, with the bot’s room', async () => {
    db.botMcpServer.findMany.mockResolvedValue([tavily]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(mayManage).toHaveBeenCalledWith('yousef', 'someone@example.test', expect.objectContaining({ id: 'bot-1', createdById: 'maker', roomId: 'room-1' }));
  });

  it('links to the tools page for a server with no sign-in, but not for a sign-in alone', async () => {
    db.botMcpServer.findMany.mockResolvedValue([{ ...tavily, authType: 'none' }]);
    await syncToolSignInNotices('bot-1', { serverId: 's1', at: T1 });
    expect(created().href).toBe('/admin/bots/bot-1/mcp-servers');
    expect(created().data.servers[0].kind).toBe('open');
  });
});

describe('reconnecting', () => {
  beforeEach(() => db.botMcpServer.updateMany.mockResolvedValue({ count: 1 }));

  it('remembers who did it, clears what was down with the time, and takes the card down', async () => {
    db.botMcpServer.findUnique.mockResolvedValue({ botId: 'bot-1', signInLostAt: T1, noAnswerAt: null, noticesPendingAt: new Date() });
    db.botMcpServer.findMany.mockResolvedValue([]);
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    await markToolReconnected('s1', 'sara');
    // The clear comes first and on its own, then who did it
    const clear = db.botMcpServer.updateMany.mock.calls[0][0].data;
    expect(clear).toMatchObject({ signInLostAt: null, signInLostStatus: null, noAnswerAt: null });
    expect(clear).not.toHaveProperty('connectedById');
    expect(clear.reconnectedAt).toBeInstanceOf(Date);
    expect(db.botMcpServer.updateMany.mock.calls[1][0].data).toEqual({ connectedById: 'sara' });
    expect(dismissed()).toEqual(['n1']);
  });

  it('clears the lost sign-in even when who did it cannot be saved (that account may be gone)', async () => {
    db.botMcpServer.findUnique.mockResolvedValue({ botId: 'bot-1', signInLostAt: T1, noAnswerAt: null, noticesPendingAt: new Date() });
    db.botMcpServer.findMany.mockResolvedValue([]);
    db.userNotice.findMany.mockResolvedValue([{ id: 'n1', userId: 'yousef' }]);
    db.botMcpServer.updateMany.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('foreign key'));
    await markToolReconnected('s1', 'gone');
    expect(db.botMcpServer.updateMany.mock.calls[0][0].data.signInLostAt).toBeNull();
    expect(dismissed()).toEqual(['n1']);
  });

  it('when nothing was down, keeps the time and the person, and clears nothing: a failure seen before it cannot start an outage', async () => {
    db.botMcpServer.findUnique.mockResolvedValue({ botId: 'bot-1', signInLostAt: null, noAnswerAt: null });
    await markToolReconnected('s1', 'sara');
    const stamp = db.botMcpServer.updateMany.mock.calls[0][0].data;
    // A new key is not known to work until it is used
    expect(Object.keys(stamp)).toEqual(['reconnectedAt']);
    // Not over a save that came in since
    expect(db.botMcpServer.updateMany.mock.calls[0][0].where).toEqual({ id: 's1', OR: [{ reconnectedAt: null }, { reconnectedAt: { lte: stamp.reconnectedAt } }] });
    expect(stamp.reconnectedAt).toBeInstanceOf(Date);
    expect(db.botMcpServer.updateMany.mock.calls[1][0].data).toEqual({ connectedById: 'sara' });
    expect(db.userNotice.findMany).not.toHaveBeenCalled();
  });

  it('does nothing more when a newer save has come in', async () => {
    db.botMcpServer.findUnique.mockResolvedValue({ botId: 'bot-1', signInLostAt: T1, noAnswerAt: null });
    db.botMcpServer.updateMany.mockResolvedValue({ count: 0 });
    await markToolReconnected('s1', 'sara', T2);
    expect(db.botMcpServer.updateMany).toHaveBeenCalledTimes(1);
    expect(db.userNotice.findMany).not.toHaveBeenCalled();
  });

  it('never throws: the sign-in has already gone through', async () => {
    db.botMcpServer.findUnique.mockRejectedValue(new Error('db down'));
    await expect(markToolReconnected('s1', 'sara')).resolves.toBeUndefined();
  });
});

describe('cards about bots that were removed, or that the person can no longer manage', () => {
  const card = (id: string, bot: string) => ({ id, dedupeKey: `tool-signin:${bot}:2026-11-05T09:54:00.000Z` });
  const bot = (id: string) => ({ id, createdById: 'sara', roomId: 'room-1' });

  it('takes down only the ones whose bot is gone', async () => {
    db.userNotice.findMany.mockResolvedValue([card('n1', 'bot-1'), card('n2', 'bot-gone')]);
    db.bot.findMany.mockResolvedValue([bot('bot-1')]);
    db.user.findUnique.mockResolvedValue({ email: 'yousef@example.com' });
    mayManage.mockResolvedValue(true);
    await dropOrphanedToolSignInNotices('yousef');
    expect(db.userNotice.findMany.mock.calls[0][0].where).toEqual({ userId: 'yousef', kind: 'tool-signin', dismissedAt: null });
    expect(db.userNotice.updateMany).toHaveBeenCalledTimes(1);
    expect(db.userNotice.updateMany.mock.calls[0][0].where).toEqual({ userId: 'yousef', id: { in: ['n2'] }, dismissedAt: null });
  });

  it('takes down a card about a bot whose tools the person can no longer manage, and keeps the others', async () => {
    db.userNotice.findMany.mockResolvedValue([card('n1', 'bot-1'), card('n2', 'bot-2')]);
    db.bot.findMany.mockResolvedValue([bot('bot-1'), bot('bot-2')]);
    db.user.findUnique.mockResolvedValue({ email: 'yousef@example.com' });
    mayManage.mockImplementation(async (_user: string, _email: string | null, managed: { id: string }) => managed.id === 'bot-1');
    await dropOrphanedToolSignInNotices('yousef');
    expect(preloadBotRules).toHaveBeenCalledWith(expect.any(Map), ['bot-1', 'bot-2']);
    expect(mayManage).toHaveBeenCalledWith('yousef', 'yousef@example.com', bot('bot-2'), expect.any(Map));
    expect(db.userNotice.updateMany).toHaveBeenCalledTimes(1);
    expect(db.userNotice.updateMany.mock.calls[0][0].where).toEqual({ userId: 'yousef', id: { in: ['n2'] }, dismissedAt: null });
  });

  it('asks nothing more when there are no such cards, and changes nothing when the person manages every bot', async () => {
    db.userNotice.findMany.mockResolvedValue([]);
    await dropOrphanedToolSignInNotices('yousef');
    expect(db.bot.findMany).not.toHaveBeenCalled();
    db.userNotice.findMany.mockResolvedValue([card('n1', 'bot-1')]);
    db.bot.findMany.mockResolvedValue([bot('bot-1')]);
    db.user.findUnique.mockResolvedValue({ email: 'yousef@example.com' });
    mayManage.mockResolvedValue(true);
    await dropOrphanedToolSignInNotices('yousef');
    expect(db.userNotice.updateMany).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    db.userNotice.findMany.mockRejectedValue(new Error('db down'));
    await expect(dropOrphanedToolSignInNotices('yousef')).resolves.toBeUndefined();
  });
});
