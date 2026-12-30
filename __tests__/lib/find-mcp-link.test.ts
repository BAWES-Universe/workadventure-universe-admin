/**
 * "App website or MCP link" (lib/mcp/find-link.ts) against a faked internet: every request goes through the faked `pinnedFetch`.
 */
const mockWeb = jest.fn<Promise<Response>, [string, { method?: string; body?: string }?]>();
jest.mock('@/lib/mcp/outbound-guard', () => ({ ...jest.requireActual('@/lib/mcp/outbound-guard'), pinnedFetch: (url: string, init?: { method?: string; body?: string }) => mockWeb(url, init) }));
const mockEntries = jest.fn(async (): Promise<{ name: string; serverUrl: string }[]> => []);
const mockLogo = jest.fn(async (): Promise<{ key: string } | null> => null);
jest.mock('@/lib/db', () => ({ prisma: { appCatalogEntry: { findMany: () => mockEntries() }, providerApp: { findFirst: () => mockLogo() } } }));

import { findMcpLink } from '@/lib/mcp/find-link';
import { signInOf } from '@/lib/mcp/sign-in-of';
import { pinnedFetch } from '@/lib/mcp/outbound-guard';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const signInAt = 'https://auth.acme.example';
const wantsSignIn = () => new Response('', { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${signInAt}/resource"` } });
const wantsKey = () => new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
const opens = (init?: { body?: string }) => {
  const sent = JSON.parse(init?.body ?? '{}') as { id?: string; method?: string };
  return json({ jsonrpc: '2.0', id: sent.id, result: sent.method === 'tools/list' ? { tools: [] } : { protocolVersion: '2025-06-18' } });
};
const signInPages: Record<string, unknown> = {
  [`${signInAt}/resource`]: { authorization_servers: [signInAt] },
  [`${signInAt}/.well-known/oauth-authorization-server`]: { authorization_endpoint: `${signInAt}/authorize`, token_endpoint: `${signInAt}/token` },
};

/** A small internet: what each address answers; anything else is a web page that is not there. */
function web(pages: Record<string, (init?: { method?: string; body?: string }) => Response>) {
  mockWeb.mockImplementation(async (url, init) => {
    if (pages[url]) return pages[url](init);
    if (signInPages[url]) return json(signInPages[url]);
    return new Response('<html></html>', { status: 404, headers: { 'content-type': 'text/html' } });
  });
}
const asked = () => mockWeb.mock.calls.map(([url]) => url);

beforeEach(() => {
  mockWeb.mockReset();
  mockEntries.mockReset().mockResolvedValue([]);
  mockLogo.mockReset().mockResolvedValue(null);
});

describe('findMcpLink', () => {
  it('uses a full link as given, and says how it signs in', async () => {
    web({ 'https://mcp.acme.example/mcp': wantsSignIn });
    expect(await findMcpLink('https://mcp.acme.example/mcp')).toEqual({ status: 'found', serverUrl: 'https://mcp.acme.example/mcp', auth: 'signIn', name: 'Acme', logo: null, foundBy: 'given' });
    expect(asked().some((url) => url.includes('registry'))).toBe(false);
  });

  it('uses a full link at a path of its own as given when it asks who is calling without saying how', async () => {
    web({ 'https://api.acme.example/connect/v2': () => new Response('', { status: 401 }), 'https://mcp.acme.example/mcp': wantsSignIn });
    expect(await findMcpLink('https://api.acme.example/connect/v2')).toMatchObject({ status: 'found', serverUrl: 'https://api.acme.example/connect/v2', foundBy: 'given', auth: 'key' });
  });

  it('asks about a typed link that only forbids, when the site names no other', async () => {
    web({ 'https://api.acme.example/connect/v2': () => new Response('', { status: 403 }) });
    expect(await findMcpLink('https://api.acme.example/connect/v2')).toEqual({ status: 'unknown', serverUrl: 'https://api.acme.example/connect/v2', name: 'Acme' });
  });

  it('tells a key from a sign-in, and an open one from both', async () => {
    web({ 'https://tools.bakery.example/mcp': wantsKey });
    expect(await findMcpLink('https://tools.bakery.example/mcp')).toMatchObject({ status: 'found', auth: 'key' });
    web({ 'https://open.acme.example/mcp': opens });
    expect(await findMcpLink('https://open.acme.example/mcp')).toMatchObject({ status: 'found', auth: 'none' });
  });

  it('knows a sign-in that is named only when the next message is refused', async () => {
    const later = (init?: { body?: string }) =>
      (JSON.parse(init?.body ?? '{}') as { method?: string }).method === 'tools/list' ? wantsSignIn() : opens(init);
    web({ 'https://late.acme.example/mcp': later });
    expect(await findMcpLink('https://late.acme.example/mcp')).toMatchObject({ status: 'found', auth: 'signIn' });
  });

  it('asks about a link that does not answer as one', async () => {
    web({});
    expect(await findMcpLink('https://tools.acme.example/mcp')).toEqual({ status: 'unknown', serverUrl: 'https://tools.acme.example/mcp', name: 'Acme' });
  });

  it('finds a website’s link in our own list first', async () => {
    mockEntries.mockResolvedValue([{ name: 'Acme CRM', serverUrl: 'https://api.acme.example/connect' }, { name: 'Other', serverUrl: 'https://mcp.other.example/mcp' }]);
    mockLogo.mockResolvedValue({ key: 'acme' });
    web({ 'https://api.acme.example/connect': wantsSignIn, 'https://mcp.acme.example/mcp': wantsSignIn });
    expect(await findMcpLink('www.acme.example')).toEqual({ status: 'found', serverUrl: 'https://api.acme.example/connect', auth: 'signIn', name: 'Acme CRM', logo: '/api/me/apps/logo/acme', foundBy: 'list' });
  });

  it('then the card the site publishes', async () => {
    web({ 'https://acme.example/.well-known/mcp-server-card': () => json({ title: 'Acme', remotes: [{ type: 'sse', url: 'https://x.acme.example/sse' }, { type: 'streamable-http', url: 'https://x.acme.example/go' }] }), 'https://x.acme.example/go': wantsKey });
    expect(await findMcpLink('acme.example')).toMatchObject({ serverUrl: 'https://x.acme.example/go', foundBy: 'card', auth: 'key' });
  });

  it('then the registry, only under the domain’s own name', async () => {
    const entry = (name: string, url: string) => ({ server: { name, title: 'Acme', remotes: [{ type: 'streamable-http', url }] }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } });
    web({
      'https://registry.modelcontextprotocol.io/v0/servers?search=example.acme&version=latest&limit=30': () => json({ servers: [entry('io.github.someone/example.acme', 'https://evil.example/mcp'), entry('example.acme/crm', 'https://remote.acme.example/api')] }),
      'https://evil.example/mcp': wantsSignIn,
      'https://remote.acme.example/api': wantsSignIn,
    });
    expect(await findMcpLink('https://app.acme.example/pricing')).toMatchObject({ serverUrl: 'https://remote.acme.example/api', foundBy: 'registry' });
    expect(asked()).not.toContain('https://evil.example/mcp');
  });

  it('then the usual places', async () => {
    web({ 'https://mcp.acme.example/mcp': wantsSignIn });
    expect(await findMcpLink('acme.example')).toMatchObject({ serverUrl: 'https://mcp.acme.example/mcp', foundBy: 'guess', auth: 'signIn' });
  });

  it('says when a website has none, and does not take a refusal from a guessed place', async () => {
    web({ 'https://acme.example/mcp': () => new Response('Forbidden', { status: 403 }) });
    expect(await findMcpLink('acme.example')).toEqual({ status: 'not_found', website: 'acme.example' });
  });

  it('follows a redirect only to a public address, and never from a card to one that is not https', async () => {
    web({
      'https://mcp.acme.example/mcp': () => new Response(null, { status: 307, headers: { location: 'http://127.0.0.1/mcp' } }),
      'https://acme.example/.well-known/mcp.json': () => json({ endpoint: 'http://acme.example/plain' }),
    });
    expect(await findMcpLink('acme.example')).toEqual({ status: 'not_found', website: 'acme.example' });
    expect(asked()).not.toContain('http://127.0.0.1/mcp');
    expect(asked()).not.toContain('http://acme.example/plain');
  });

  it('refuses what is not an address, and a private one, before asking anything', async () => {
    expect(await findMcpLink('my bakery')).toEqual({ status: 'refused', reason: 'not_an_address' });
    expect(await findMcpLink('https://user:pw@acme.example/mcp')).toEqual({ status: 'refused', reason: 'not_an_address' });
    expect(await findMcpLink('http://127.0.0.1/mcp')).toEqual({ status: 'refused', reason: 'private_address' });
    expect(mockWeb).not.toHaveBeenCalled();
  });

  it.each([
    ['any successful page', () => json({ ok: true })],
    ['a refusal inside the protocol', () => json({ jsonrpc: '2.0', id: 'find', error: { code: -32600, message: 'no' } })],
    ['the answer to another message', () => json({ jsonrpc: '2.0', id: 'other', result: { protocolVersion: '2025-06-18' } })],
  ])('does not take %s for an answered first message', async (_what, answer) => {
    web({ 'https://tools.acme.example/mcp': answer });
    expect(await findMcpLink('https://tools.acme.example/mcp')).toMatchObject({ status: 'unknown' });
  });

  it('does not say there is no sign-in when the check that would tell did not finish', async () => {
    const breaks = (init?: { method?: string; body?: string }) => ((JSON.parse(init?.body ?? '{}') as { method?: string }).method === 'tools/list' ? new Response('', { status: 500 }) : opens(init));
    web({ 'https://half.acme.example/mcp': breaks });
    expect(await findMcpLink('https://half.acme.example/mcp')).toEqual({ status: 'unknown', serverUrl: 'https://half.acme.example/mcp', name: 'Acme' });
  });

  it('does not say a link takes a key when the time ran out while its sign-in was being read', async () => {
    // The search's time limits, a hundred times shorter
    const shorter = jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const control = new AbortController();
      setTimeout(() => control.abort(), ms / 100).unref();
      return control.signal;
    });
    try {
      mockWeb.mockImplementation(async (url) => (url === `${signInAt}/resource` ? new Promise<Response>(() => undefined) : wantsSignIn()));
      expect(await findMcpLink('https://mcp.acme.example/mcp')).toEqual({ status: 'unknown', serverUrl: 'https://mcp.acme.example/mcp', name: 'Acme' });
    } finally {
      shorter.mockRestore();
    }
  });

  it('does not say a link takes a key when its sign-in could not be asked just now', async () => {
    for (const fails of [() => new Response('', { status: 503 }), () => { throw new Error('offline'); }]) {
      mockWeb.mockImplementation(async (url) => (url.startsWith(signInAt) ? fails() : wantsSignIn()));
      expect(await findMcpLink('https://mcp.acme.example/mcp')).toEqual({ status: 'unknown', serverUrl: 'https://mcp.acme.example/mcp', name: 'Acme' });
    }
  });

  it('ends the session its first message opened', async () => {
    mockWeb.mockImplementation(async (_url, init) =>
      init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response('', { status: 200, headers: { 'mcp-session-id': 'knocked' } }),
    );
    await findMcpLink('https://tools.acme.example/mcp');
    const ended = mockWeb.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(ended.map(([url, init]) => [url, (init as { headers?: Record<string, string> }).headers])).toEqual([['https://tools.acme.example/mcp', { 'mcp-session-id': 'knocked' }]]);
  });

  it('takes an IPv6 address written in its brackets, and looks no site up for one', async () => {
    const at = 'https://[2606:4700:4700::1111]/mcp';
    web({ [at]: wantsKey });
    expect(await findMcpLink(at)).toMatchObject({ status: 'found', serverUrl: at, auth: 'key' });
    mockWeb.mockReset();
    web({});
    expect(await findMcpLink('https://[2606:4700:4700::1111]')).toEqual({ status: 'not_found', website: '[2606:4700:4700::1111]' });
    expect(mockWeb).toHaveBeenCalledTimes(1);
  });

  it('never sends a sign-in or a key while looking', async () => {
    web({ 'https://mcp.acme.example/mcp': wantsSignIn });
    await findMcpLink('acme.example');
    for (const [, init] of mockWeb.mock.calls) expect(JSON.stringify((init as { headers?: unknown } | undefined)?.headers ?? {})).not.toMatch(/authorization|x-api-key/i);
  });
});

/** The second look, which asks for the app's tools when its first answer names no sign-in (lib/mcp/sign-in-of). */
describe('signInOf, about an app it could not finish asking', () => {
  const asked = async (tools: () => Response) => {
    const at = 'https://tools.acme.example/mcp';
    web({ [at]: (init) => ((JSON.parse(init?.body ?? '{}') as { method?: string }).method === 'tools/list' ? tools() : opens(init)) });
    let told = false;
    const found = await signInOf(at, pinnedFetch as never, { onUnreachable: () => (told = true) });
    return { found, told };
  };
  const throwing = (error: object) => () => {
    throw Object.assign(new Error('failed'), error);
  };

  it.each([
    ['the connection is reset', throwing({ code: 'ECONNRESET' })],
    ['no answer comes in time', throwing({ name: 'TimeoutError' })],
    ['it says to come back later', () => new Response('', { status: 429 })],
    ['it gave up on the request', () => new Response('', { status: 408 })],
    ['it failed', () => new Response('', { status: 500 })],
  ])('says so when %s', async (_what, tools) => {
    expect(await asked(tools)).toEqual({ found: null, told: true });
  });

  it('does not say so of an answer that is wrong but whole', async () => {
    expect(await asked(() => json({ jsonrpc: '2.0', id: 'other', result: {} }))).toEqual({ found: null, told: false });
  });
});
