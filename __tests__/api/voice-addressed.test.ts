import { NextRequest } from 'next/server';
import { POST } from '@/app/api/voice/addressed/route';
import { decideVoice } from '@/lib/decisions';
import { isVoiceEvent, tracesSamplerAt } from '@/lib/sentry-private';

jest.mock('@/lib/decisions', () => ({ decideVoice: jest.fn() }));

const url = 'http://localhost:3333/api/voice/addressed';
const input = { line: 'MARKER_PRIVATE_LINE', brickName: 'Pip', people: 2, askedQuestion: false, secondsSinceReply: null };
const post = (body: unknown, token = 'fake') => POST(new NextRequest(url, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { Authorization: 'Bearer ' + token },
}));

describe('POST /api/voice/addressed', () => {
  const original = process.env.BOT_SERVICE_TOKEN;
  beforeEach(() => {
    process.env.BOT_SERVICE_TOKEN = 'fake';
    jest.resetAllMocks();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.BOT_SERVICE_TOKEN;
    else process.env.BOT_SERVICE_TOKEN = original;
  });

  it('requires the existing service token before parsing any content', async () => {
    expect((await post('invalid JSON', 'wrong')).status).toBe(401);
    delete process.env.BOT_SERVICE_TOKEN;
    expect((await post(input)).status).toBe(401);
    expect(decideVoice).not.toHaveBeenCalled();
  });

  it('rejects extra context, IDs, malformed JSON and bad field values without echoing input', async () => {
    for (const body of [
      '{', { ...input, history: [input.line] }, { ...input, userId: '1' }, { ...input, people: 0 },
      { ...input, line: ' ' }, { ...input, line: 'a'.repeat(8001) }, { ...input, brickName: 'a'.repeat(101) },
      { ...input, secondsSinceReply: -1 },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_input' });
    }
    expect(decideVoice).not.toHaveBeenCalled();
  });

  it('returns the fixed decision and no cacheable content', async () => {
    const value = { outcome: 'clear', reason: 'not_addressed', addressed: false, score: .02 } as const;
    jest.mocked(decideVoice).mockResolvedValue(value);
    const response = await post(input);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(value);
    expect(decideVoice).toHaveBeenCalledWith(input, expect.anything(), expect.any(Number));
  });

  it('drops exceptions without logging the line, request or traces', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      jest.mocked(decideVoice).mockRejectedValue(new Error(input.line));
      expect(await (await post(input)).json()).toEqual({ outcome: 'review', reason: 'unavailable', addressed: null, score: null });
      expect(error).not.toHaveBeenCalled();
      expect(isVoiceEvent({ request: { url, data: input } })).toBe(true);
      expect(isVoiceEvent({ contexts: { nextjs: { request_path: '/api/voice/addressed' } }, extra: input })).toBe(true);
      expect(tracesSamplerAt(1)({ normalizedRequest: { url }, inheritOrSampleWith: () => 1 })).toBe(0);
    } finally {
      error.mockRestore();
    }
  });
});
