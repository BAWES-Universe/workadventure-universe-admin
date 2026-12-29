/**
 * What Universe asks an app to register it as (RFC 7591): renewal only when the app lists it, and the way the secret is
 * sent always said, "none" too, since leaving it out means client_secret_basic.
 */
import { checkAddress, registerClient } from '@/lib/mcp/address-metadata';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';

jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  checkOutboundUrl: jest.fn(async () => ({ allowed: true })),
  pinnedFetch: jest.fn(),
}));

const resource = 'https://mcp.app.example/mcp';
const issuer = 'https://mcp.app.example';
const callback = 'https://orbit.app.example/api/oauth/mcp-callback/one';
const request = pinnedFetch as jest.Mock;
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

/** The app: it names its sign-in and adds `lists` to it; registration answers with a client id. */
async function registrationFor(lists: Record<string, unknown>) {
  const sent: Record<string, unknown>[] = [];
  request.mockReset();
  request.mockImplementation(async (url: string, init: { body?: string }) => {
    if (url === resource) return new Response(null, { status: 401 });
    if (url === `${issuer}/.well-known/oauth-protected-resource/mcp`) return reply({ resource, authorization_servers: [issuer] });
    if (url === `${issuer}/.well-known/oauth-authorization-server`) {
      return reply({ issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t`, registration_endpoint: `${issuer}/register`, ...lists });
    }
    if (url === `${issuer}/register`) {
      sent.push(JSON.parse(String(init.body)));
      return reply({ client_id: 'abc' }, 201);
    }
    throw new Error(`Unexpected network request: ${url}`);
  });
  const signal = new AbortController().signal;
  await registerClient(await checkAddress(resource, true, {}, signal), callback, signal);
  expect(sent).toHaveLength(1);
  return sent[0];
}

const body = (method: string, grants: string[]) => ({
  client_name: 'Universe',
  redirect_uris: [callback],
  grant_types: grants,
  response_types: ['code'],
  token_endpoint_auth_method: method,
});

describe('what Universe registers as', () => {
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
