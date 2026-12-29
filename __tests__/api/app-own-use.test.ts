import { NextRequest } from 'next/server';

jest.mock('@/lib/db', () => ({
  prisma: {
    botMcpServer: { findFirst: jest.fn() },
    user: { findFirst: jest.fn() },
    bot: { findUnique: jest.fn() },
    appLend: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/app-use-accounting', () => ({ reserveOwnAppUse: jest.fn(), finishOwnAppUse: jest.fn() }));
jest.mock('@/lib/app-share', () => ({ SETTLE_OUTCOMES: ['done', 'failed', 'unknown'], isAppShareable: jest.fn(), checkSharedUse: jest.fn(), settleSharedUse: jest.fn() }));
jest.mock('@/lib/ai-key-lend', () => ({ lendAccess: jest.fn(async () => 'owner') }));
jest.mock('@/lib/capability-pause', () => ({ appCallIsPaused: jest.fn(async () => false) }));
jest.mock('@/lib/app-selection', () => ({ selectionForBrick: jest.fn(async () => ({ routes: [{ serverId: 'server', selected: true }] })) }));
jest.mock('@/lib/cors', () => ({ corsHeaders: () => ({}) }));
jest.mock('@/lib/bot-actions', () => ({ BotActionError: class extends Error {} }));
jest.mock('@/lib/app-actions/catalog', () => ({}));
jest.mock('@/lib/tool-signin', () => ({}));
jest.mock('@/lib/mcp/oauth-refresh', () => ({}));
jest.mock('@/lib/mcp/revoke', () => ({}));
jest.mock('@/lib/app-adapter/confirm', () => ({}));
jest.mock('@/lib/app-adapter/settings', () => ({}));
jest.mock('@/lib/github/connection', () => ({}));
jest.mock('@/lib/notices', () => ({}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { prisma } from '@/lib/db';
import { checkSharedUse, isAppShareable, settleSharedUse } from '@/lib/app-share';
import { finishOwnAppUse, reserveOwnAppUse } from '@/lib/app-use-accounting';
import { POST as checkUse } from '@/app/api/bots/[id]/mcp-servers/[serverId]/use/route';
import { POST as settle } from '@/app/api/bots/[id]/mcp-servers/[serverId]/use/settle/route';

const original = process.env.BOT_SERVICE_TOKEN;
const token = 'example-service-for-tests';
const call = { forOwner: true, tool: 'lookup', callId: 'attempt-1' };
const link = { id: 'connection', kind: 'mcp', source: 'link', ownerId: 'maker', connectedById: 'maker', universeId: null };
const brick = { roomId: null, ownerId: 'maker', deletedAt: null };
const room = { roomId: 'room', ownerId: null, deletedAt: null };
const grant = { id: 'server', bot: brick, enabled: true, connectionId: 'connection', connection: link };
const legacy = { ...grant, connectionId: null, connection: null, connectedById: null };
const row = (value: object | null) => (prisma.botMcpServer.findFirst as unknown as jest.Mock).mockResolvedValue(value);
const reserve = jest.mocked(reserveOwnAppUse);
const finish = jest.mocked(finishOwnAppUse);

function request(body: object, auth = token) {
  return new NextRequest('https://orbit.example/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + auth },
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ id: 'bot', serverId: 'server' }) };
const check = async (body: object = call) => (await checkUse(request(body), params)).json();

beforeEach(() => {
  process.env.BOT_SERVICE_TOKEN = token;
  jest.clearAllMocks();
  row(grant);
  reserve.mockResolvedValue(true);
  finish.mockResolvedValue(true);
  jest.mocked(isAppShareable).mockReturnValue(false);
  (prisma.user.findFirst as unknown as jest.Mock).mockResolvedValue({ id: 'maker', isGuest: false });
  (prisma.bot.findUnique as unknown as jest.Mock).mockResolvedValue({ name: 'Helper', room: { world: { universeId: 'team' } } });
});

afterAll(() => {
  if (original === undefined) delete process.env.BOT_SERVICE_TOKEN;
  else process.env.BOT_SERVICE_TOKEN = original;
});

describe('own MCP tool calls', () => {
  it.each(['link', 'listed'])('reserves the authorized %s execution without sending credentials or input names to the meter', async (source) => {
    row({ ...grant, connection: { ...link, source, serverUrl: 'https://app.example', authConfig: 'example-only' } });
    const answer = await check({ tool: 'lookup', callId: 'attempt-1', requesterKey: 'person', argumentNames: ['query'] });
    expect(answer).toEqual({ allowed: true, viaConnection: true, ownUse: true });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledWith({
      botId: 'bot', serverId: 'server', callId: 'attempt-1', tool: 'lookup', brick: true,
      connectionId: 'connection', credentialOwnerId: 'maker', payerPersonId: 'maker', payerUniverseId: null,
    }, undefined);
  });

  it('keeps listing separate and refuses missing, revoked or unauthorized calls before recording', async () => {
    expect(await check({ forOwner: true })).toEqual({ allowed: true, viaConnection: true });
    expect(await check({ forOwner: true, tool: 'lookup' })).toMatchObject({ allowed: false, reason: 'incomplete' });
    expect(await check({ tool: 'lookup', callId: 'another' })).toMatchObject({ allowed: false, reason: 'not_owner' });
    row({ ...grant, enabled: false });
    expect(await check()).toMatchObject({ allowed: false, reason: 'off' });
    row(null);
    expect((await checkUse(request(call), params)).status).toBe(404);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('never runs after a duplicate or an accounting error', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await check()).toMatchObject({ ownUse: true });
      reserve.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('database unavailable for private-example'));
      expect(await check()).toEqual({ allowed: false, viaConnection: true, reason: 'already_asked' });
      expect(log).not.toHaveBeenCalled();
      expect(await check({ ...call, callId: 'another' })).toEqual({ allowed: false, viaConnection: true, reason: 'busy' });
      expect(log.mock.calls).toEqual([['[AppConnection] Could not reserve the App call. Execution refused.']]);
    } finally {
      log.mockRestore();
    }
  });

  it('reserves legacy rows for the Brick owner or the room universe and keeps an unknown credential owner unknown', async () => {
    row(legacy);
    expect(await check()).toEqual({ allowed: true, viaConnection: false, ownUse: true });
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ connectionId: null, credentialOwnerId: null, payerPersonId: 'maker', payerUniverseId: null, brick: true }), undefined);
    row({ ...legacy, bot: room, connectedById: 'manager' });
    expect(await check({ ...call, callId: 'room-call' })).toMatchObject({ allowed: true, ownUse: true });
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ connectionId: null, credentialOwnerId: 'manager', payerPersonId: null, payerUniverseId: 'team', brick: false }), undefined);
    row({ ...legacy, bot: { ...brick, deletedAt: new Date() } });
    expect(await check()).toMatchObject({ allowed: false });
    expect(reserve).toHaveBeenCalledTimes(2);
  });

  it.each(['direct', 'github', 'ready_made'])('leaves %s accounting with its own executor', async (source) => {
    row({ ...grant, connection: { ...link, source, kind: source === 'direct' ? 'direct' : 'mcp' } });
    const answer = await check();
    expect(answer.allowed).toBe(true);
    expect(answer).not.toHaveProperty('ownUse');
    expect(reserve).not.toHaveBeenCalled();
  });

  it('uses only shared job accounting for a visitor', async () => {
    jest.mocked(isAppShareable).mockReturnValue(true);
    jest.mocked(checkSharedUse).mockResolvedValueOnce({ allowed: true, ownerId: 'maker', returns: ['title'] });
    expect(await check({ tool: 'lookup', argumentNames: ['query'], callId: 'shared' })).toEqual({
      allowed: true, viaConnection: true, shared: { returns: ['title'] }, paidBy: { kind: 'person', personId: 'maker' },
    });
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([true, false])('reserves in the daily-count transaction and rejects repeats for a room, lent=%s', async (lent) => {
    const tx = {
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(async () => [{ id: 'server', enabled: true }]),
      appUse: { findUnique: jest.fn(), count: jest.fn(async () => 0), create: jest.fn() },
    };
    const commit = jest.fn();
    (prisma.$transaction as unknown as jest.Mock).mockImplementation(async (work: (db: typeof tx) => Promise<unknown>) => {
      const outcome = await work(tx);
      commit();
      return outcome;
    });
    row({ ...grant, bot: room, connection: lent ? link : { ...link, ownerId: null, universeId: 'team', connectedById: 'manager' } });
    (prisma.appLend.findUnique as unknown as jest.Mock).mockResolvedValue({ lentById: 'maker', usesPerDay: 3, things: ['lookUp'] });
    const run = { ...call, heading: 'lookUp' };
    if (lent) {
      expect(await check({ ...call, heading: 'make' })).toMatchObject({ allowed: false, reason: 'not_lent' });
      expect(reserve).not.toHaveBeenCalled();
    }
    reserve.mockResolvedValueOnce(false);
    expect(await check(run)).toMatchObject({ allowed: false, reason: 'already_asked' });
    expect(commit).not.toHaveBeenCalled();
    expect(await check({ ...run, callId: 'room-run' })).toMatchObject({ allowed: true, ownUse: true });
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({
      brick: false, credentialOwnerId: lent ? 'maker' : 'manager', payerPersonId: lent ? 'maker' : null, payerUniverseId: lent ? null : 'team',
    }), tx);
    expect(commit).toHaveBeenCalledTimes(1);
    tx.appUse.findUnique.mockResolvedValueOnce({ id: 'prior' });
    expect(await check({ ...run, callId: 'room-run' })).toMatchObject({ allowed: false, reason: 'already_asked' });
    expect(reserve).toHaveBeenCalledTimes(2);
  });
});

describe('settling the right use', () => {
  it('authenticates both routes before touching the books', async () => {
    expect((await checkUse(request(call, 'wrong'), params)).status).toBe(401);
    expect((await settle(request({ callId: 'a', ownUse: true, outcome: 'ok' }, 'wrong'), params)).status).toBe(401);
    expect(reserve).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it.each(['ok', 'failed', 'unknown'])('scopes the %s outcome to the bot, server and call', async (outcome) => {
    const body = { callId: 'a', ownUse: true, outcome };
    expect((await settle(request(body), params)).status).toBe(200);
    expect(finish).toHaveBeenCalledWith({ botId: 'bot', serverId: 'server', callId: 'a', outcome });
    finish.mockResolvedValueOnce(false);
    expect((await settle(request(body), params)).status).toBe(409);
    expect(settleSharedUse).not.toHaveBeenCalled();
  });

  it('does not mix own and shared outcomes or accept extra fields', async () => {
    expect((await settle(request({ callId: 'a', ownUse: true, outcome: 'done' }), params)).status).toBe(400);
    expect((await settle(request({ callId: 'a', outcome: 'ok' }), params)).status).toBe(400);
    expect((await settle(request({ callId: 'a', ownUse: true, outcome: 'ok', payer: 'someone' }), params)).status).toBe(400);
    jest.mocked(settleSharedUse).mockResolvedValueOnce({ status: 'settled', now: 'done' });
    expect((await settle(request({ callId: 'a', outcome: 'done' }), params)).status).toBe(200);
    expect(settleSharedUse).toHaveBeenCalledWith('bot', 'server', 'a', 'done');
    expect(finish).not.toHaveBeenCalled();
  });
});
