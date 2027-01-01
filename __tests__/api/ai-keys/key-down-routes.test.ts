/**
 * A key that is down (#374, part 7): what the bot server is served, how it reports replies, and the owner's Check now
 * and "If this is down" controls.
 */
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { GET as credentials } from '@/app/api/bots/[id]/ai-credentials/route';
import { POST as report } from '@/app/api/bots/[id]/ai-health/route';
import { POST as checkNow } from '@/app/api/me/ai-keys/[id]/check/route';
import { PATCH as setIfDown } from '@/app/api/me/ai-keys/[id]/route';
import { checkKeyForBot } from '@/lib/ai-key-pay';
import { checkAndRecord, recordReply, recheckIfDue, RESTING_LINE } from '@/lib/ai-key-health';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { requireServiceToken } from '@/lib/service-tokens';

jest.mock('@/lib/db', () => ({
  prisma: { bot: { findUnique: jest.fn(), updateMany: jest.fn() }, botsAiProvider: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() }, aiKeyLend: { findUnique: jest.fn(async () => null) }, brickMember: { findFirst: jest.fn(async () => null) }, $transaction: jest.fn(async (run: unknown) => Promise.all(run as unknown[])) },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/ai-key-pay', () => ({ ...jest.requireActual('@/lib/ai-key-pay'), checkKeyForBot: jest.fn() }));
jest.mock('@/lib/notices', () => ({ addNotice: jest.fn() }));
jest.mock('@/lib/universe-ai', () => ({ ...jest.requireActual('@/lib/universe-ai'), resolveUniverseAiProvider: jest.fn() }));
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), allowKeyAttempt: jest.fn(() => true) }));
jest.mock('@/lib/ai-key-health', () => ({
  ...jest.requireActual('@/lib/ai-key-health'),
  recheckIfDue: jest.fn(async (key: unknown) => key),
  checkAndRecord: jest.fn(),
  recordReply: jest.fn(),
}));

const db = prisma as unknown as {
  bot: Record<'findUnique' | 'updateMany', jest.Mock>;
  botsAiProvider: Record<'findUnique' | 'findFirst' | 'updateMany', jest.Mock>;
};
const alice = { id: 'maker', uuid: 'uuid-a', email: 'a@example.com', name: 'A', tags: [], isSuperAdmin: false };

const deepseek = {
  providerId: 'deepseek-flash', name: 'DeepSeek V4 Flash', type: 'openai', enabled: true, endpoint: 'https://api.deepseek.com',
  apiKeyEncrypted: 'enc:sk-secret', model: 'deepseek-v4-flash', temperature: 0.7, maxTokens: 500, supportsStreaming: true,
  supportsVision: null, visionModel: null, defaultVision: false, settings: {}, ownerId: null, isDefault: true,
};
const ownKey = {
  ...deepseek, providerId: 'key-1', name: 'My LM Studio', type: 'lmstudio', endpoint: 'https://lm.example.com', apiKeyEncrypted: null,
  ownerId: 'maker', settings: { kind: 'lmstudio' }, isDefault: false, downSince: null, ifDown: 'universe-ai', healthCheckedAt: null,
};
const down = (over: object = {}) => ({ ...ownKey, downSince: new Date('2026-10-19T12:00:00Z'), ...over });

const botOn = (ref: string) => ({
  id: 'b1', name: 'Sam', aiProviderRef: ref, createdById: 'maker', roomId: 'room-1', deletedAt: null,
  room: { world: { universe: { id: 'uni-1', name: 'BAWES Universe', ownerId: 'universe-owner' } } },
});
const ask = () => credentials(new NextRequest('http://localhost:3333/api/bots/b1/ai-credentials'), { params: Promise.resolve({ id: 'b1' }) });
const json = (method: string, url: string, body: unknown) => new NextRequest(`http://localhost:3333${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
  (requireServiceToken as jest.Mock).mockImplementation(() => undefined);
  (getSessionUser as jest.Mock).mockResolvedValue(alice);
  (checkKeyForBot as jest.Mock).mockResolvedValue({ ok: true });
  (resolveUniverseAiProvider as jest.Mock).mockResolvedValue(deepseek);
  (recheckIfDue as jest.Mock).mockImplementation(async (key: unknown) => key);
  db.bot.findUnique.mockResolvedValue(botOn('key-1'));
});

describe('GET /api/bots/:id/ai-credentials with a key that may be down', () => {
  it('serves a Working key as before', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue(ownKey);
    const body = await (await ask()).json();
    expect(body).toMatchObject({ source: 'own-key', providerId: 'key-1', keyOwnerId: 'maker' });
    expect(body.restingLine).toBeUndefined();
  });

  it('serves Universe AI while the key is down and the owner chose Use Universe AI, and says which key it stands in for', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue(down());
    const body = await (await ask()).json();
    expect(body).toMatchObject({ source: 'universe-ai', providerId: 'deepseek-flash', standingInFor: 'key-1' });
    // The bot stays pointed at its key, so it goes back by itself
    expect(db.bot.updateMany).not.toHaveBeenCalled();
  });

  it('serves no provider at all while the key is down and the owner chose Stop replying: only the resting line', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue(down({ ifDown: 'stop' }));
    const body = await (await ask()).json();
    expect(body).toEqual({ source: 'resting', keyOwnerId: 'maker', restingLine: RESTING_LINE });
    expect(resolveUniverseAiProvider).not.toHaveBeenCalled();
  });

  it('rechecks a down key before deciding, and serves it again if the check brought it back', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue(down({ ifDown: 'stop' }));
    (recheckIfDue as jest.Mock).mockResolvedValue({ ...down({ ifDown: 'stop' }), downSince: null });
    const body = await (await ask()).json();
    expect(recheckIfDue).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ source: 'own-key', providerId: 'key-1' });
  });

  it('serves the key as the recheck left it, so a check model it just moved to is the one the bot gets (#575)', async () => {
    db.botsAiProvider.findUnique
      .mockResolvedValueOnce(down({ ifDown: 'stop', model: 'qwen3-8b' }))
      .mockResolvedValueOnce({ ...ownKey, ifDown: 'stop', model: 'llama-3.1-8b', supportsVision: true, settings: { kind: 'lmstudio', caps: { vision: true } } });
    (recheckIfDue as jest.Mock).mockResolvedValue({ ...down({ ifDown: 'stop' }), downSince: null, model: 'llama-3.1-8b' });
    // The Brick as loaded (number 3) and as it is once the recheck moved the check model it follows (number 4): the number served goes with the model
    db.bot.findUnique.mockResolvedValueOnce({ ...botOn('key-1'), aiAssignmentRev: 3 }).mockResolvedValueOnce({ aiProviderRef: 'key-1', aiModel: null, aiAssignmentRev: 4 });
    const body = await (await ask()).json();
    expect(body).toMatchObject({ source: 'own-key', providerId: 'key-1', model: 'llama-3.1-8b', supportsVision: true, assignment: 4 });
  });

  it('does not ask about a key that may not run the bot: that bot moves to Universe AI as before', async () => {
    db.botsAiProvider.findUnique.mockResolvedValue(down());
    (checkKeyForBot as jest.Mock).mockResolvedValue({ ok: false, reason: 'not-lent' });
    db.bot.updateMany.mockResolvedValue({ count: 1 });
    const body = await (await ask()).json();
    expect(recheckIfDue).not.toHaveBeenCalled();
    expect(body).toMatchObject({ source: 'universe-ai', movedFromKey: 'key-1' });
  });

  it('never makes a server provider look down', async () => {
    db.bot.findUnique.mockResolvedValue(botOn('deepseek-flash'));
    db.botsAiProvider.findUnique.mockResolvedValue(deepseek);
    expect(await (await ask()).json()).toMatchObject({ source: 'provider', providerId: 'deepseek-flash' });
    expect(recheckIfDue).not.toHaveBeenCalled();
  });
});

describe('POST /api/bots/:id/ai-health', () => {
  const post = (body: unknown) => report(json('POST', '/api/bots/b1/ai-health', body), idParams('b1'));

  it('needs the service token', async () => {
    (requireServiceToken as jest.Mock).mockImplementation(() => {
      throw new Error('Unauthorized: Invalid service token');
    });
    expect((await post({ ok: true })).status).toBe(401);
    expect(recordReply).not.toHaveBeenCalled();
  });

  it('counts a failed reply against the key the bot runs on, with the bot\'s id so a missing model moves only that bot (#575)', async () => {
    const response = await post({ ok: false });
    expect(response.status).toBe(204);
    expect(recordReply).toHaveBeenCalledWith('key-1', { ok: false, rejected: false, status: undefined }, 'b1', undefined, undefined, {});
  });

  it('drops a report for a key the bot has since left: it counts for nothing, and never for the key it is on now', async () => {
    const response = await post({ ok: false, providerId: 'the-key-it-left', model: 'm-1' });
    expect(response.status).toBe(204);
    expect(recordReply).not.toHaveBeenCalled();
  });

  it('refuses a malformed report instead of counting it unchecked: a key id or model that is not short text', async () => {
    for (const bad of [{ providerId: 12 }, { providerId: '' }, { providerId: 'x'.repeat(101) }, { providerId: 'key-1', model: 7 }, { providerId: 'key-1', model: '' }, { providerId: 'key-1', model: 'm'.repeat(256) }, { model: { a: 1 } }]) {
      const response = await post({ ok: false, ...bad });
      expect(response.status).toBe(400);
    }
    expect(recordReply).not.toHaveBeenCalled();
  });

  it('passes the model the reply was sent on, for the key the bot is still on', async () => {
    await post({ ok: false, providerId: 'key-1', model: 'm-1' });
    await post({ ok: true, providerId: 'key-1', model: 'm-2' });
    expect((recordReply as jest.Mock).mock.calls.map((call) => call[3])).toEqual(['m-1', 'm-2']);
  });

  it('a model with no key named places nothing: it counts for the key\'s health only, never as the model of the key the Brick is on now', async () => {
    await post({ ok: false, model: 'm-1', assignment: 4 });
    expect(recordReply).toHaveBeenCalledWith('key-1', { ok: false, rejected: false, status: undefined }, 'b1', undefined, undefined, {});
  });

  it('passes the number of the Brick\'s choice the reply went out on, only with the key and model it names', async () => {
    await post({ ok: false, providerId: 'key-1', model: 'm-1', assignment: 4 });
    expect(recordReply).toHaveBeenLastCalledWith('key-1', { ok: false, rejected: false, status: undefined }, 'b1', 'm-1', 4, {});
    // A number alone (no model to place) is not passed
    await post({ ok: true, providerId: 'key-1', assignment: 5 });
    expect(recordReply).toHaveBeenLastCalledWith('key-1', { ok: true }, 'b1', undefined, undefined, {});
  });

  it('passes the model a reply was sent on even when it was served to a visitor, only with the key it names', async () => {
    await post({ ok: false, providerId: 'key-1', sentModel: 'm-9' });
    expect(recordReply).toHaveBeenLastCalledWith('key-1', { ok: false, rejected: false, status: undefined }, 'b1', undefined, undefined, { sentModel: 'm-9' });
    await post({ ok: false, sentModel: 'm-9' });
    expect(recordReply).toHaveBeenLastCalledWith('key-1', { ok: false, rejected: false, status: undefined }, 'b1', undefined, undefined, {});
    await post({ ok: false, providerId: 'key-1', keyVersion: 'v1' });
    expect(recordReply).toHaveBeenLastCalledWith('key-1', { ok: false, rejected: false, status: undefined }, 'b1', undefined, undefined, { keyVersion: 'v1' });
    expect((await post({ ok: false, providerId: 'key-1', keyVersion: 3 })).status).toBe(400);
    for (const sentModel of [7, '', 'm'.repeat(256)]) expect((await post({ ok: false, providerId: 'key-1', sentModel })).status).toBe(400);
  });

  it('refuses a number that is not a whole number', async () => {
    for (const assignment of ['4', -1, 1.5, 3_000_000_000, null, {}]) {
      expect((await post({ ok: false, providerId: 'key-1', model: 'm-1', assignment })).status).toBe(400);
    }
    expect(recordReply).not.toHaveBeenCalled();
  });

  it('passes a rejection and a good reply through', async () => {
    await post({ ok: false, rejected: true });
    await post({ ok: true });
    expect((recordReply as jest.Mock).mock.calls).toEqual([['key-1', { ok: false, rejected: true, status: undefined }, 'b1', undefined, undefined, {}], ['key-1', { ok: true }, 'b1', undefined, undefined, {}]]);
  });

  it('passes the provider’s HTTP status along when it is a real one, and drops anything else', async () => {
    await post({ ok: false, status: 429 });
    await post({ ok: false, status: 'boom' });
    await post({ ok: false, status: 99999 });
    await post({ ok: false, status: 4.5 });
    expect((recordReply as jest.Mock).mock.calls.map((call) => call[1].status)).toEqual([429, undefined, undefined, undefined]);
  });

  it('answers at once, without waiting for the report to be recorded, and a failure there is only logged', async () => {
    let finish: (() => void) | undefined;
    (recordReply as jest.Mock).mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    expect((await post({ ok: false, status: 404 })).status).toBe(204);
    finish?.();
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    (recordReply as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    expect((await post({ ok: false })).status).toBe(204);
    await new Promise((resolve) => setImmediate(resolve));
    expect(log).toHaveBeenCalledWith('[BotAi] Health report failed:', 'db down');
    log.mockRestore();
  });

  it('refuses a body without ok', async () => {
    expect((await post({ rejected: true })).status).toBe(400);
    expect(recordReply).not.toHaveBeenCalled();
  });

  it('answers 204 and does nothing for a bot with no provider or no bot', async () => {
    db.bot.findUnique.mockResolvedValue({ aiProviderRef: null });
    expect((await post({ ok: false })).status).toBe(204);
    db.bot.findUnique.mockResolvedValue(null);
    expect((await post({ ok: false })).status).toBe(204);
    expect(recordReply).not.toHaveBeenCalled();
  });
});

describe('POST /api/me/ai-keys/:id/check (Check now)', () => {
  const run = (id = 'key-1') => checkNow(json('POST', `/api/me/ai-keys/${id}/check`, {}), idParams(id));

  it('needs a signed-in user', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await run()).status).toBe(401);
  });

  it('says not found for a key that is not the caller’s, and checks nothing', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(null);
    expect((await run('key-9')).status).toBe(404);
    expect(db.botsAiProvider.findFirst.mock.calls[0][0].where).toEqual({ providerId: 'key-9', ownerId: 'maker' });
    expect(checkAndRecord).not.toHaveBeenCalled();
  });

  it('says working when the check passes', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(ownKey);
    (checkAndRecord as jest.Mock).mockResolvedValue({ ok: true });
    expect(await (await run()).json()).toEqual({ status: 'working' });
  });

  it('says down when the key went down while a passing check ran', async () => {
    db.botsAiProvider.findFirst.mockResolvedValueOnce(ownKey).mockResolvedValueOnce(down());
    (checkAndRecord as jest.Mock).mockResolvedValue({ ok: true });
    expect(await (await run()).json()).toEqual({ status: 'down', message: 'My LM Studio went down while it was being checked. Check it again.' });
  });

  it('says not found when the key was removed while a passing check ran', async () => {
    db.botsAiProvider.findFirst.mockResolvedValueOnce(ownKey).mockResolvedValueOnce(null);
    (checkAndRecord as jest.Mock).mockResolvedValue({ ok: true });
    expect((await run()).status).toBe(404);
  });

  it('says down, with the reason in plain words, when it fails', async () => {
    db.botsAiProvider.findFirst.mockResolvedValue(ownKey);
    (checkAndRecord as jest.Mock).mockResolvedValue({ ok: false, reason: 'stopped', message: 'It didn’t answer. Is the server running and the tunnel up?' });
    expect(await (await run()).json()).toEqual({ status: 'down', message: 'It didn’t answer. Is the server running and the tunnel up?' });
  });
});

describe('PATCH /api/me/ai-keys/:id (If this is down)', () => {
  const patch = (body: unknown, id = 'key-1') => setIfDown(json('PATCH', `/api/me/ai-keys/${id}`, body), idParams(id));

  it('saves either choice for the owner', async () => {
    db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
    expect(await (await patch({ ifDown: 'stop' })).json()).toEqual({ status: 'saved', ifDown: 'stop' });
    expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith({ where: { providerId: 'key-1', ownerId: 'maker' }, data: { ifDown: 'stop' } });
    expect((await patch({ ifDown: 'universe-ai' })).status).toBe(200);
  });

  it('refuses anything else, and changes nothing', async () => {
    for (const body of [{}, { ifDown: 'other' }, { ifDown: 1 }, { ifDown: 'stop', name: 7 }]) expect((await patch(body)).status).toBe(400);
    expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
  });

  it('says not found for someone else’s key or a server provider', async () => {
    db.botsAiProvider.updateMany.mockResolvedValue({ count: 0 });
    expect((await patch({ ifDown: 'stop' }, 'deepseek-flash')).status).toBe(404);
  });

  describe('renaming (#633)', () => {
    it('saves a trimmed name for the owner and changes only the name', async () => {
      db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
      const response = await patch({ name: '  OpenRouter · work  ' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'saved', name: 'OpenRouter · work' });
      expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith({ where: { providerId: 'key-1', ownerId: 'maker' }, data: { name: 'OpenRouter · work' } });
    });

    it('takes a name together with the If this is down choice', async () => {
      db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
      expect(await (await patch({ name: 'Work', ifDown: 'stop' })).json()).toEqual({ status: 'saved', ifDown: 'stop', name: 'Work' });
      expect(db.botsAiProvider.updateMany).toHaveBeenCalledWith({ where: { providerId: 'key-1', ownerId: 'maker' }, data: { ifDown: 'stop', name: 'Work' } });
    });

    it('refuses an empty name and one over 60 characters, with a plain sentence, and saves nothing', async () => {
      const empty = await patch({ name: '   ' });
      expect(empty.status).toBe(400);
      expect((await empty.json()).error).toBe('Give the key a name.');
      const long = await patch({ name: 'x'.repeat(61) });
      expect(long.status).toBe(400);
      expect((await long.json()).error).toBe('Keep the name under 60 characters.');
      expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
      // Exactly 60 is fine
      db.botsAiProvider.updateMany.mockResolvedValue({ count: 1 });
      expect((await patch({ name: 'x'.repeat(60) })).status).toBe(200);
    });

    it('says not found for someone else’s key or a server provider, so it can’t be probed', async () => {
      db.botsAiProvider.updateMany.mockResolvedValue({ count: 0 });
      expect((await patch({ name: 'Mine now' }, 'deepseek-flash')).status).toBe(404);
    });

    it('needs a signed-in user', async () => {
      (getSessionUser as jest.Mock).mockResolvedValue(null);
      expect((await patch({ name: 'Work' })).status).toBe(401);
      expect(db.botsAiProvider.updateMany).not.toHaveBeenCalled();
    });
  });

  it('needs a signed-in user', async () => {
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await patch({ ifDown: 'stop' })).status).toBe(401);
  });
});
