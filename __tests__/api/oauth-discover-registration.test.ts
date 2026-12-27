/**
 * What Universe asks an app to register it as (RFC 7591): renewal only when the app lists it, and the way the secret is
 * sent always said, "none" too, since leaving it out means client_secret_basic.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => ({ id: 'someone' })) }));
// The request itself goes through the pretend fetch (the pinned connection has its own test)
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  pinnedFetch: (url: string, init?: RequestInit) => global.fetch(url, init),
}));

import { GET as discover } from '@/app/api/mcp/oauth-discover/route';

const originalFetch = global.fetch;
const adminUrlBefore = process.env.ADMIN_API_URL;
beforeAll(() => {
  process.env.ADMIN_API_URL = 'https://orbit.app.example';
});
afterAll(() => {
  if (adminUrlBefore === undefined) delete process.env.ADMIN_API_URL; else process.env.ADMIN_API_URL = adminUrlBefore;
});
afterEach(() => {
  global.fetch = originalFetch;
});

// A registration address named in a 401 answer must be on the App's own address
const REGISTER = 'https://mcp.app.example/register';

/** The app: its 401 names the endpoints and whatever `lists` adds; registration answers with a client id. */
async function registrationFor(lists: Record<string, unknown>) {
  const sent: Record<string, unknown>[] = [];
  global.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url) === REGISTER) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ client_id: 'abc' }), { status: 201 });
    }
    const data = { authorization_endpoint: 'https://mcp.app.example/a', token_endpoint: 'https://mcp.app.example/t', registration_endpoint: REGISTER, ...lists };
    return new Response(JSON.stringify({ error: { data } }), { status: 401 });
  }) as unknown as typeof fetch;
  await discover(new NextRequest('http://localhost/api/mcp/oauth-discover?serverUrl=' + encodeURIComponent('https://mcp.app.example/mcp')));
  expect(sent).toHaveLength(1);
  return sent[0];
}

const body = (method: string, grants: string[]) => ({
  client_name: 'Universe',
  redirect_uris: [expect.stringContaining('/api/oauth/mcp-callback')],
  grant_types: grants,
  response_types: ['code'],
  token_endpoint_auth_method: method,
});

describe('discovery: what Universe registers as', () => {
  const listed: Array<[string, string[] | undefined, string]> = [
    ['none', ['client_secret_basic', 'client_secret_post', 'none'], 'none'],
    ['post', ['client_secret_basic', 'client_secret_post'], 'client_secret_post'],
    ['basic', ['client_secret_basic'], 'client_secret_basic'],
    ['nothing listed', undefined, 'client_secret_basic'],
  ];

  it.each(listed)('says the way the secret is sent (%s), without renewal when it is not listed', async (_name, methods, expected) => {
    for (const grants of [undefined, ['authorization_code']]) {
      expect(await registrationFor({ token_endpoint_auth_methods_supported: methods, grant_types_supported: grants })).toEqual(body(expected, ['authorization_code']));
    }
  });

  it.each(listed)('asks for renewal too when the App lists it (%s)', async (_name, methods, expected) => {
    expect(await registrationFor({ token_endpoint_auth_methods_supported: methods, grant_types_supported: ['authorization_code', 'refresh_token'] })).toEqual(
      body(expected, ['authorization_code', 'refresh_token']),
    );
  });
});
