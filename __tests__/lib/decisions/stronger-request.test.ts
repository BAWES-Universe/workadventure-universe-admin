/** What is sent to Universe AI for a page: its own chat address, the check's question, and a booked call with no price. */
import { askUniverseAi } from '@/lib/decisions/stronger';
import type { DecisionInput } from '@/lib/decisions/types';

const provider = jest.fn();
const book = jest.fn<Promise<void>, [unknown]>(async () => {});
jest.mock('@/lib/universe-ai', () => ({ resolveUniverseAiProvider: () => provider() }));
jest.mock('@/lib/meter', () => ({ recordMeterEvent: (event: unknown) => book(event) }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: () => 'made-up-key' }));

const input: DecisionInput = { scope: 'on-discover', slot: 'discover-check', subjectRef: 'l:1', fingerprint: 'fp', text: 'A word game.', textTruncated: false, media: [], mediaTruncated: false, required: ['text'], policyVersion: 'p1', shelves: [] };
const verdict = JSON.stringify({ policy: 'pass', shelf: null, coverage: { text: 'full', image: 'none' }, confidence: 0.97 });
const answers = (body: unknown, status = 200) => jest.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as jest.MockedFunction<typeof fetch>;
const sent = (request: jest.MockedFunction<typeof fetch>) => ({ url: request.mock.calls[0][0], init: request.mock.calls[0][1] as RequestInit });

beforeEach(() => {
  jest.clearAllMocks();
});

it('asks an OpenAI-style provider at its chat address, and reads an answer in a code fence', async () => {
  provider.mockResolvedValue({ type: 'openai', endpoint: 'https://api.deepseek.com/', apiKeyEncrypted: 'x', model: 'deepseek-v4' });
  const request = answers({ choices: [{ message: { content: '```json\n' + verdict + '\n```' } }] });
  const result = await askUniverseAi(input, null, request);
  expect(result).toMatchObject({ status: 'answered', policy: 'pass', provider: 'Universe AI', model: 'deepseek-v4' });
  expect(sent(request).url).toBe('https://api.deepseek.com/chat/completions');
  expect(sent(request).init.headers).toMatchObject({ Authorization: 'Bearer made-up-key' });
  expect(JSON.parse(String(sent(request).init.body)).messages[1]).toMatchObject({ role: 'user', content: expect.stringContaining('A word game.') });
  expect(book).toHaveBeenCalledWith(expect.objectContaining({ costMicros: null, basis: 'unknown', payerKind: 'universe', route: 'discover-check' }));
});

it('asks Anthropic in its own shape, and trusts an answer only when it is sure enough', async () => {
  provider.mockResolvedValue({ type: 'anthropic', apiKeyEncrypted: 'x', model: 'claude' });
  const request = answers({ content: [{ type: 'text', text: verdict }] });
  expect(await askUniverseAi(input, { reportId: 'r', passAt: 0.99 }, request)).toMatchObject({ status: 'unsure' });
  expect(sent(request).url).toBe('https://api.anthropic.com/v1/messages');
  expect(sent(request).init.headers).toMatchObject({ 'x-api-key': 'made-up-key', 'anthropic-version': '2023-06-01' });
});

it('is a failure, with no words from the company, when the company refuses or answers nonsense', async () => {
  provider.mockResolvedValue({ type: 'openai', apiKeyEncrypted: 'x', model: 'm' });
  expect(await askUniverseAi(input, null, answers({ error: 'secret words' }, 500))).toMatchObject({ status: 'failed', error: { code: 'provider_http_500' } });
  expect(await askUniverseAi(input, null, answers({ choices: [{ message: { content: 'I think it is fine' } }] }))).toMatchObject({ status: 'failed', error: { code: 'bad_schema' } });
});

it('is not asked when there is no Universe AI to ask', async () => {
  const request = answers({});
  provider.mockResolvedValue(null);
  expect(await askUniverseAi(input, null, request)).toBeNull();
  provider.mockResolvedValue({ type: 'deepseek', apiKeyEncrypted: 'x', model: 'm' });
  expect(await askUniverseAi(input, null, request)).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(book).not.toHaveBeenCalled();
});
