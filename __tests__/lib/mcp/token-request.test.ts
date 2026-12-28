/** The secret goes in the form first, and once more as a Basic header only when the app refused the client. */
import { postToTokenEndpoint } from '@/lib/mcp/token-request';

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const URL_ = 'https://auth.app.example/token';
const form = (secret: string | null = 's3 cr+t') =>
  new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'r', client_id: 'id:1', ...(secret ? { client_secret: secret } : {}) });

function answering(...answers: Array<[number, unknown]>) {
  const calls: { headers: Record<string, string>; body: URLSearchParams }[] = [];
  global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
    calls.push({ headers: init?.headers as Record<string, string>, body: new URLSearchParams(String(init?.body)) });
    const [status, body] = answers[Math.min(calls.length, answers.length) - 1];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return calls;
}

const post = (body = form()) => postToTokenEndpoint(URL_, body, { redirect: 'error' });

describe('the token call', () => {
  it('asks once when the app takes the secret in the form', async () => {
    const calls = answering([200, { access_token: 'a' }]);
    expect((await post()).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(calls[0].body.get('client_secret')).toBe('s3 cr+t');
  });

  it.each([
    [401, {}],
    [401, { error: 'invalid_client' }],
    [400, { error: 'invalid_client' }],
  ])('asks again with a Basic header when the client is refused (%s %j), the secret in one place only', async (status, body) => {
    const calls = answering([status, body], [200, { access_token: 'a' }]);
    const response = await post();
    expect(await response.json()).toEqual({ access_token: 'a' });
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.Authorization).toBe(`Basic ${Buffer.from('id%3A1:s3+cr%2Bt').toString('base64')}`);
    expect(calls[1].body.has('client_secret')).toBe(false);
    expect(calls[1].body.get('refresh_token')).toBe('r');
  });

  it.each([
    [400, { error: 'invalid_grant' }],
    [400, { error: 'invalid_request' }],
    [401, { error: 'invalid_grant' }],
    [401, { error: 'invalid_token' }],
    [401, { error: { code: 'invalid_grant' } }],
    [403, {}],
    [500, {}],
  ])('does not ask again for any other refusal (%s %j), and the answer can still be read', async (status, body) => {
    const calls = answering([status, body]);
    const response = await post();
    expect(await response.json()).toEqual(body);
    expect(calls).toHaveLength(1);
  });

  it('sends a saved Basic header as it is, once, whatever the answer', async () => {
    const calls = answering([401, { error: 'invalid_client' }]);
    await postToTokenEndpoint(URL_, form(null), { redirect: 'error', headers: { Authorization: 'Basic saved' } });
    expect(calls).toHaveLength(1);
    expect(calls[0].headers).toMatchObject({ Authorization: 'Basic saved', 'Content-Type': 'application/x-www-form-urlencoded' });
  });

  it('has nothing to ask again with when there is no secret', async () => {
    const calls = answering([401, { error: 'invalid_client' }]);
    await post(form(null));
    expect(calls).toHaveLength(1);
  });
});
