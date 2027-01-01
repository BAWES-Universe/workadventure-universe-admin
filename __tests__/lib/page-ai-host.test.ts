import { createPageAiHost, type AiState } from '@/lib/page-ai-host';
import { aiLine, AI_WORDS } from '@/components/page-ai-bridge';
import { chatRequestOf, readAnswer } from '@/lib/page-ai/model';
import { kindInfo } from '@/lib/ai-key-kinds';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(answers: Record<string, unknown>[], makersServer = false, override: Partial<AiState> = {}) {
  const posted: { request: string; status: string; text?: string }[] = [];
  const frame = { postMessage: (message: (typeof posted)[number]) => posted.push(message) } as unknown as Window;
  const states: AiState[] = [];
  const calls: { method: string; body?: string }[] = [];
  const fetcher = jest.fn(async (_input: unknown, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', body: init?.body as string | undefined });
    const body = init?.method === 'POST' ? answers.shift() : { state: 'on', usedUp: false, makerOut: false, makersServer, ...override };
    return { ok: true, json: async () => body } as Response;
  });
  const host = createPageAiHost({ artifactId: 'a1', frame: () => frame, onState: (state) => states.push(state), fetch: fetcher as never });
  const send = (data: unknown, source: unknown = frame) => host.onMessage({ data, source } as MessageEvent);
  return { host, send, posted, states, calls };
}

describe('the public page’s AI bridge', () => {
  it.each([
    ['waiting', false, 'off'],
    ['stopped', false, 'off'],
    ['on', true, 'used_up'],
  ] as const)('keeps inputs in the page when the job is %s and usedUp is %s', async (state, usedUp, status) => {
    const { send, posted, calls } = setup([], false, { state, usedUp });
    send({ universe: 'use-ai', request: 'r1', session: 's1', inputs: { name: 'Maya' } });
    await flush();
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    expect(posted).toContainEqual({ universe: 'ai-result', status, request: 'r1', session: 's1' });
  });

  it('passes only the values on, and answers the page under its own ids', async () => {
    const { send, posted, calls } = setup([{ status: 'ok', text: 'A story' }]);
    send({ universe: 'use-ai', request: 'r1', session: 's1', inputs: { name: 'Maya' }, instruction: 'ignored' });
    await flush();
    await flush();
    expect(posted).toContainEqual({ universe: 'ai-result', status: 'ok', request: 'r1', session: 's1', text: 'A story' });
    expect(calls.find((call) => call.method === 'POST')?.body).toBe(JSON.stringify({ inputs: { name: 'Maya' }, toldMakersServer: false }));
  });

  it('says which line the person was shown, also for a tap before it loaded', async () => {
    const { send, calls } = setup([{ status: 'ok', text: 'A story' }], true);
    send({ universe: 'use-ai', request: 'r1', session: 's1', inputs: { name: 'Maya' } });
    await flush();
    await flush();
    expect(calls.find((call) => call.method === 'POST')?.body).toBe(JSON.stringify({ inputs: { name: 'Maya' }, toldMakersServer: true }));
  });

  it('listens only to its own frame and only to whole messages, one use at a time', async () => {
    const { send, posted, calls } = setup([{ status: 'used_up' }]);
    send({ universe: 'use-ai', request: 'r1', session: 's1', inputs: {} }, {});
    send({ universe: 'use-ai', request: 'r1', inputs: {} });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    send({ universe: 'use-ai', request: 'r2', session: 's1', inputs: { name: 'x' } });
    send({ universe: 'use-ai', request: 'r3', session: 's1', inputs: { name: 'x' } });
    await flush();
    await flush();
    expect(posted.map((message) => [message.request, message.status])).toEqual([['r3', 'busy'], ['r2', 'used_up']]);
  });

  it('says whether it is on when a page asks on load', async () => {
    const { send, posted } = setup([]);
    send({ universe: 'use-ai', request: 'r1', session: 's1', check: true });
    await flush();
    await flush();
    expect(posted[0]).toMatchObject({ status: 'ready' });
  });

  it('says one honest line: who gets what is typed, run out, or off', () => {
    const on = { state: 'on', usedUp: false, makerOut: false, makersServer: false } as const;
    expect(aiLine(on, 'en')).toBe(AI_WORDS.en.on);
    expect(aiLine({ ...on, makersServer: true }, 'en')).toBe(AI_WORDS.en.makersServer);
    expect(aiLine({ ...on, usedUp: true }, 'ar')).toBe(AI_WORDS.ar.usedUp);
    // The maker's usage comes back with their window, not tomorrow
    expect(aiLine({ ...on, usedUp: true, makerOut: true }, 'en')).toBe(AI_WORDS.en.makerOut);
    expect(AI_WORDS.en.makerOut).not.toContain('tomorrow');
    expect(aiLine({ ...on, state: 'waiting' }, 'en')).toBe(AI_WORDS.en.off);
    expect(aiLine({ ...on, state: 'none' }, 'en')).toBeNull();
  });
});

describe('asking a model once', () => {
  const ask = { system: 's', user: 'u', maxTokens: 100 };
  it('calls each kind where the bot server calls it', () => {
    const own = { ownerId: 'o', apiKeyEncrypted: null, settings: {}, model: 'm' };
    expect(chatRequestOf({ ...own, type: 'lmstudio', endpoint: 'https://lm.example.com/' }, kindInfo('lmstudio'), '', ask)?.url).toBe('https://lm.example.com/v1/chat/completions');
    expect(chatRequestOf({ ...own, type: 'anthropic', endpoint: null }, kindInfo('claude'), 'k', ask)).toMatchObject({ url: 'https://api.anthropic.com/v1/messages', body: { system: 's', max_tokens: 100 } });
    expect(chatRequestOf({ ...own, type: 'openai', endpoint: 'https://api.openai.com/v1' }, kindInfo('openai'), 'k', ask)?.body).toMatchObject({ max_completion_tokens: 100 });
    expect(chatRequestOf({ ...own, type: 'openai', endpoint: null, model: null }, kindInfo('openai'), 'k', ask)).toBeNull();
  });

  it('reads the words of either format and leaves thinking out', () => {
    expect(readAnswer('openai', JSON.stringify({ choices: [{ message: { content: '<think>hm</think> Hello' } }] }))).toMatchObject({ text: 'Hello' });
    expect(readAnswer('anthropic', JSON.stringify({ content: [{ type: 'text', text: 'Hi' }], usage: { input_tokens: 2, output_tokens: 1 } }))).toMatchObject({ text: 'Hi', tokens: 3 });
    expect(readAnswer('openai', '{"choices":[]}')).toBeNull();
    expect(readAnswer('anthropic', JSON.stringify({ content: [{ type: 'text', text: 'Half' }], stop_reason: 'max_tokens' }))).toMatchObject({ cut: true });
    expect(readAnswer('openai', JSON.stringify({ choices: [{ message: { content: null }, finish_reason: 'length' }] }))).toMatchObject({ cut: true, text: '' });
  });
});
