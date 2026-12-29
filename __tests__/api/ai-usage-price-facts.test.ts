/**
 * Bot usage rows with price facts (game #1173). The bot server sends what a reply cost and how that was worked out; a bot
 * server from before sends only the old cost, and its rows must be saved exactly as before.
 */
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { POST as trackUsage } from '@/app/api/bots/ai-usage/route';
import { GET as usageReport } from '@/app/api/admin/ai-providers/usage/route';

// The meter's books copy each report (game #1998); these tests are about the report, not the books
jest.mock('@/lib/meter', () => ({ recordModelCall: jest.fn(async () => null) }));
jest.mock('@/lib/db', () => ({
  prisma: {
    botsAiProvider: { findUnique: jest.fn(), findFirst: jest.fn() },
    botsAiUsage: { create: jest.fn(async () => ({})), findMany: jest.fn() },
    bot: { findMany: jest.fn(async () => []) },
    // A reply row is written under the voice reservation lock, in a transaction (the stand-in hands this same object over as the transaction)
    $executeRaw: jest.fn(async () => 0),
    $transaction: jest.fn(async (run: unknown) => (typeof run === 'function' ? run(jest.requireMock('@/lib/db').prisma) : Promise.all(run as unknown[]))),
  },
}));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'admin-1', email: 'admin@bawes.net' })) }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: jest.fn(() => true) }));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));

const provider = prisma.botsAiProvider as unknown as Record<'findUnique' | 'findFirst', jest.Mock>;
const usage = prisma.botsAiUsage as unknown as Record<'create' | 'findMany', jest.Mock>;

const track = (body: object) =>
  trackUsage(new NextRequest('http://localhost:3333/api/bots/ai-usage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId: 'b1', providerId: 'deepseek-flash', tokensUsed: 5200, ...body }) }));

beforeEach(() => {
  usage.create.mockReset().mockResolvedValue({});
  usage.findMany.mockReset();
  provider.findUnique.mockResolvedValue({ providerId: 'deepseek-flash', ownerId: null });
});

describe('saving a reply with price facts', () => {
  it('keeps the tokens, the cost in millionths of a dollar and where the prices came from', async () => {
    await track({ costBasis: 'priced', costMicros: 20, inputTokens: 1200, cachedTokens: 4000, cacheWriteTokens: 0, outputTokens: 100, reasoningTokens: 0, priceSource: 'models.dev', priceVersion: '2026-10-25+deepseek-peak' });
    expect(usage.create.mock.calls[0][0].data).toMatchObject({
      costMicros: 20, costBasis: 'priced', inputTokens: 1200, cachedTokens: 4000, outputTokens: 100, priceSource: 'models.dev', priceVersion: '2026-10-25+deepseek-peak', cost: null,
    });
  });

  it('saves a call with no known price as unknown, with no number', async () => {
    await track({ costBasis: 'unknown', priceSource: 'models.dev' });
    expect(usage.create.mock.calls[0][0].data).toMatchObject({ costBasis: 'unknown', costMicros: null, cost: null });
  });

  it('saves a real zero for an own computer', async () => {
    await track({ costBasis: 'own_computer', costMicros: 0 });
    expect(usage.create.mock.calls[0][0].data).toMatchObject({ costBasis: 'own_computer', costMicros: 0 });
  });

  it('saves a reply from a bot server that sends only the old cost exactly as before', async () => {
    await track({ cost: 0.0123 });
    const data = usage.create.mock.calls[0][0].data;
    expect(data.cost).toBe(0.0123);
    expect(data).not.toHaveProperty('costMicros');
    expect(data).not.toHaveProperty('costBasis');
  });
});

describe('the usage report', () => {
  const row = (extra: object) => ({ botId: 'b1', providerId: 'deepseek-flash', tokensUsed: 10, apiCalls: 1, durationSeconds: null, cost: null, costMicros: null, costBasis: null, error: false, provider: { providerId: 'deepseek-flash', name: 'DeepSeek', type: 'openai' }, ...extra });

  it('shows real prices, old estimates and calls with no price apart', async () => {
    usage.findMany.mockResolvedValue([
      row({ costMicros: 20, costBasis: 'priced' }),
      row({ costMicros: 5, costBasis: 'priced' }),
      row({ cost: '0.0300' }),
      row({ costBasis: 'unknown', apiCalls: 2 }),
      row({ costMicros: 250, costBasis: 'estimated' }),
    ]);
    const response = await usageReport(new NextRequest('http://localhost:3333/api/admin/ai-providers/usage'));
    const { stats } = await response.json();
    expect(stats).toMatchObject({ totalCost: 0.000025, estimateCost: 0.00025, oldEstimateCost: 0.03, unknownCalls: 2, totalCalls: 6 });
    expect(stats.byProvider['deepseek-flash']).toMatchObject({ cost: 0.000025, estimateCost: 0.00025, oldEstimateCost: 0.03, unknownCalls: 2 });
    expect(stats.byBot.b1).toMatchObject({ cost: 0.000025, estimateCost: 0.00025, oldEstimateCost: 0.03, unknownCalls: 2 });
  });
});

describe('why a failed reply failed', () => {
  const saved = async (body: object) => {
    await track(body);
    return usage.create.mock.calls[usage.create.mock.calls.length - 1][0].data;
  };

  it('keeps the cause and the model of a failed call', async () => {
    expect(await saved({ error: true, errorReason: 'model_not_found', model: 'deepseek-chat' })).toMatchObject({ errorReason: 'model_not_found', model: 'deepseek-chat' });
  });

  it('keeps the cause on a counted reply whose follow-up call failed, and leaves it counted', async () => {
    expect(await saved({ error: false, errorReason: 'busy', model: 'deepseek-chat' })).toMatchObject({ error: false, errorReason: 'busy', model: 'deepseek-chat' });
  });

  it('keeps neither on a call that worked, and neither from a bot server that does not say', async () => {
    expect(await saved({ model: 'deepseek-chat' })).toMatchObject({ errorReason: null, model: null });
    expect(await saved({ error: true })).toMatchObject({ errorReason: null, model: null });
  });

  it('never keeps words it does not know, or a model that is really an address', async () => {
    expect(await saved({ error: true, errorReason: 'the key sk-123 was refused', model: 'https://user:pw@host/v1' })).toMatchObject({ errorReason: 'other', model: null });
    expect(await saved({ error: true, errorReason: 42, model: 'x'.repeat(101) })).toMatchObject({ errorReason: null, model: null });
    for (const model of ['gsk_abcdEFGH1234567890', 'xai-abcdEFGH1234', 'hf_abcdEFGH', 'nvapi-abc', 'AKIAABCDEFGHIJKLMNOP', 'eyJhbGci.eyJzdWIi.abc', 'Zq8wK2mN5pR7tY4uB6vC9xD3', 'ollama:11434', 'my-server:11434/v1', 'api.example.de/v1', 'models.example.sa/llama', 'C:/Users/sara/model.gguf', 'home/sara/model.gguf', '3f2b8c1e-9d4a-4f6b-8a2e-1c5d7e9f0a3b', 'fw_3ZaBcDeFgHiJkLmNoPqRsT', 'AQ.Ab8RN6KabcdEFGH-1234_567', 'glpat-abcdEFGH', 'key-abc123DEF456', 'ollama.example.de', 'api.example.sa', 'llm.example.co.uk', 'fe80::1', 'gpt-internal:8/v1', 'sara@example.com', 'user:pw@host/v1', 'sk-live-abcdefgh123', 'the key is here', 'localhost:11434', '10.0.0.5/v1', '/home/sara/model.gguf', 'models.example.com/llama']) {
      expect(await saved({ error: true, model })).toMatchObject({ model: null });
    }
    for (const model of ['@cf/meta/llama-3', 'claude-3-5-sonnet@20240620', 'openai/gpt-4o:free', 'llama3.1:8b', 'qwen2.5:72b', 'meta-llama/Llama-3.1-8B-Instruct', 'accounts/fireworks/models/llama-v3p1-70b-instruct', 'anthropic.claude-3-sonnet-20240229-v1:0', 'gemini-2.5-flash', '~anthropic/claude-sonnet-latest', 'ft:gpt-4o-mini-2024-07-18:acme::AbC123', 'Qwen/Qwen2.5-72B-Instruct', 'deepseek-r1:14b', 'o3', 'openai/o4-mini', 'groq/compound']) {
      expect(await saved({ error: true, model })).toMatchObject({ model });
    }
  });
});
