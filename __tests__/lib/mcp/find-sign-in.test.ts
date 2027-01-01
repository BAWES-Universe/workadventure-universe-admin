import { findSignIn, issuerTokenAddress, registerClient, type DiscoveryFetch, type FoundSignIn } from '@/lib/mcp/oauth-discovery';
import { issuerForEndpoints } from '@/lib/mcp/oauth-token';
import { sameSite } from '@/lib/mcp/sites';

/** The issuer an address names for its sign-in, and the page it names for developers. */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const at = (said: Record<string, unknown>): DiscoveryFetch => async (url) => {
  if (url === 'https://mcp.acme.com/.well-known/oauth-authorization-server') {
    return json({ authorization_endpoint: 'https://acme.com/authorize', token_endpoint: 'https://acme.com/token', ...said });
  }
  return new Response('', { status: 401 });
};
const find = (said: Record<string, unknown>) => findSignIn('https://mcp.acme.com/mcp', at(said));

it('keeps looking for a sign-in when an earlier entry is not an address', async () => {
  const result = await findSignIn('https://app.example/rpc', async (url) => {
    if (url === 'https://app.example/rpc') return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://app.example/resource"' } });
    if (url.endsWith('/resource')) return json({ authorization_servers: [null, 5, {}, 'https://accounts.example'] });
    if (url === 'https://accounts.example/.well-known/oauth-authorization-server') return json({ authorization_endpoint: 'https://accounts.example/login', token_endpoint: 'https://accounts.example/token' });
    return new Response('', { status: 404 });
  });
  expect(result?.tokenUrl).toBe('https://accounts.example/token');
});

describe('an issuer’s own page', () => {
  it('that arrives whole and says nothing counts as an answer, not as one that was cut off', async () => {
    const empty: DiscoveryFetch = async () => json(null);
    expect(await issuerTokenAddress('https://id.acme.com', 'https://acme.com/token', empty)).toBe('none');
  });
});

describe('the name a sign-in gives itself', () => {
  it.each([
    ['its own site', 'https://acme.com'],
    ['the site the code is sent to', 'https://id.acme.com/tenant'],
  ])('is kept when it is of %s', async (_what, issuer) => {
    expect((await find({ issuer }))?.issuer).toBe(issuer);
  });

  it('is kept when it is of the site the code is sent to, wherever it was published', async () => {
    expect((await find({ issuer: 'https://acme.auth0.com', token_endpoint: 'https://acme.auth0.com/token' }))?.issuer).toBe('https://acme.auth0.com');
  });

  it('is not kept when it is of a third site, and the sign-in is still found', async () => {
    const found = await find({ issuer: 'https://accounts.third.example' });
    expect(found).toMatchObject({ tokenUrl: 'https://acme.com/token', issuer: null });
  });

  it.each([
    ['its page for sign-ins', 'https://id.parent.example/.well-known/oauth-authorization-server/tenant'],
    ['its OpenID page', 'https://id.parent.example/tenant/.well-known/openid-configuration'],
  ])('of a third site is kept when %s names the same token address', async (_what, page) => {
    const issuer = 'https://id.parent.example/tenant';
    const own = at({ issuer });
    const found = await findSignIn('https://mcp.acme.com/mcp', async (url, init) => (url === page ? json({ issuer, token_endpoint: 'https://acme.com/token' }) : own(url, init)));
    expect(found?.issuer).toBe(issuer);
  });

  it.each([
    ['names another token address', { issuer: 'https://accounts.third.example', token_endpoint: 'https://accounts.third.example/token' }],
    ['calls itself something else', { issuer: 'https://someone.else.example', token_endpoint: 'https://acme.com/token' }],
  ])('of a third site is not kept when its page %s', async (_what, said) => {
    const own = at({ issuer: 'https://accounts.third.example' });
    const found = await findSignIn('https://mcp.acme.com/mcp', async (url, init) => (url.startsWith('https://accounts.third.example/.well-known/') ? json(said) : own(url, init)));
    expect(found?.issuer).toBeNull();
  });

  it('missing: nothing is kept', async () => {
    expect((await find({}))?.issuer).toBeNull();
  });
});

describe('a sign-in that could not be asked', () => {
  const unreached = async (fetcher: DiscoveryFetch) => {
    let told = false;
    const found = await findSignIn('https://mcp.acme.com/mcp', fetcher, { onUnreachable: () => (told = true) });
    return { found, told };
  };

  it.each([500, 503, 429, 408])('is told apart from none when the answer is %s', async (status) => {
    expect(await unreached(async () => new Response('', { status }))).toEqual({ found: null, told: true });
  });

  it('is told apart from none when nothing answers', async () => {
    expect(await unreached(async () => Promise.reject(new Error('offline')))).toEqual({ found: null, told: true });
  });

  it('is told of a sign-in whose own page was not reached', async () => {
    const own = at({ issuer: 'https://accounts.third.example' });
    const { found, told } = await unreached(async (url, init) => (url.startsWith('https://accounts.third.example/') ? new Response('', { status: 503 }) : own(url, init)));
    expect(found).toMatchObject({ issuer: null });
    expect(told).toBe(true);
  });

  const stops = () => new Response(new ReadableStream({ pull: (control) => control.error(new TypeError('terminated')) }), { status: 200 });

  it.each([
    ['its own page', 'https://accounts.third.example/'],
    ['the page that describes it', 'https://mcp.acme.com/.well-known/'],
  ])('is told of an answer from %s that stops while it is read', async (_what, at_) => {
    const own = at({ issuer: 'https://accounts.third.example' });
    const { told } = await unreached(async (url, init) => (url.startsWith(at_) ? stops() : own(url, init)));
    expect(told).toBe(true);
  });

  it('is not said of a page that arrives whole and is something else', async () => {
    const own = at({ issuer: 'https://accounts.third.example' });
    const { found, told } = await unreached(async (url, init) => (url.startsWith('https://accounts.third.example/') ? new Response('<html></html>', { status: 200 }) : own(url, init)));
    expect(found).toMatchObject({ issuer: null });
    expect(told).toBe(false);
  });

  it('is not said of an address that answers it has none', async () => {
    expect(await unreached(async () => new Response('', { status: 404 }))).toEqual({ found: null, told: false });
  });
});

describe('the page for developers a sign-in names', () => {
  const page = async (service_documentation: unknown) => (await find({ service_documentation }))?.documentationUrl;

  it('is kept in the standard written form of an address', async () => {
    const said = await page('https://acme.com/developer docs\n/new app');
    expect(said).toBe('https://acme.com/developer%20docs/new%20app');
  });

  it.each([
    ['one that is far too long', `https://acme.com/${'a'.repeat(400)}`],
    ['one that is not https', 'http://acme.com/docs'],
    ['one with a name and password in it', 'https://admin:pw@acme.com/docs'],
    ['an internal one', 'https://10.0.0.1/docs'],
    ['something that is not an address', 'read our docs'],
    ['something that is not text', 7],
  ])('is dropped when it is %s', async (_what, value) => {
    expect(await page(value)).toBeNull();
  });
});

describe('an address that sends elsewhere', () => {
  const to = (location: string) => new Response('', { status: 308, headers: { location } });
  const metadata = { authorization_endpoint: 'https://acme.com/authorize', token_endpoint: 'https://acme.com/token' };
  const moved = (location: string): DiscoveryFetch => async (url, init) => {
    if (url === 'https://acme.com/mcp') return to(location);
    if (url === 'https://mcp.acme.com/mcp' && init?.method === 'POST') return new Response(JSON.stringify({ error: { data: { ...metadata, issuer: 'https://acme.com' } } }), { status: 401 });
    return new Response('', { status: 404 });
  };

  it('is followed, and what a refusal there says is read, its issuer too', async () => {
    expect(await findSignIn('https://acme.com/mcp', moved('https://mcp.acme.com/mcp'))).toMatchObject({ tokenUrl: 'https://acme.com/token', issuer: 'https://acme.com', source: 'mcp_401' });
  });

  it.each([
    ['to plain http', 'http://mcp.acme.com/mcp'],
    ['to an internal address', 'https://10.0.0.1/mcp'],
  ])('is not followed %s', async (_what, location) => {
    const asked: string[] = [];
    const fetcher = moved(location);
    expect(await findSignIn('https://acme.com/mcp', (url, init) => (asked.push(url), fetcher(url, init)))).toBeNull();
    expect(asked).not.toContain(location);
  });

  it('is followed for the pages that describe the sign-in', async () => {
    const found = await findSignIn('https://mcp.acme.com/mcp', async (url) => {
      if (url === 'https://mcp.acme.com/.well-known/oauth-authorization-server') return to('https://acme.com/sign-in-metadata');
      if (url === 'https://acme.com/sign-in-metadata') return json(metadata);
      return new Response('', { status: 401 });
    });
    expect(found?.tokenUrl).toBe('https://acme.com/token');
  });
});

describe('what is read about a sign-in', () => {
  const metadata = { authorization_endpoint: 'https://acme.com/authorize', token_endpoint: 'https://acme.com/token' };

  it('is given up past the size a sign-in description could be', async () => {
    expect(await find({ padding: 'a'.repeat(600 * 1024) })).toBeNull();
  });

  it('keeps the page for developers that a refusal names', async () => {
    const found = await findSignIn('https://mcp.acme.com/mcp', async (_url, init) =>
      init?.method === 'POST' ? json({ error: { data: { ...metadata, service_documentation: 'https://acme.com/developers' } } }, 401) : new Response('', { status: 404 }),
    );
    expect(found).toMatchObject({ source: 'mcp_401', documentationUrl: 'https://acme.com/developers' });
  });

  it.each([
    ['before its path, as the standard has it', 'https://acme.com/.well-known/oauth-authorization-server/tenant'],
    ['after its path, as some have it', 'https://acme.com/tenant/.well-known/oauth-authorization-server'],
  ])('is found for a sign-in server with a path, the well-known part %s', async (_what, page) => {
    const found = await findSignIn('https://mcp.acme.com/mcp', async (url, init) => {
      if (init?.method === 'POST') return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.acme.com/resource"' } });
      if (url === 'https://mcp.acme.com/resource') return json({ authorization_servers: ['https://acme.com/tenant'] });
      return url === page ? json(metadata) : new Response('', { status: 404 });
    });
    expect(found?.tokenUrl).toBe('https://acme.com/token');
  });
});

describe('registering at an App', () => {
  const found = (over: Partial<FoundSignIn> = {}): FoundSignIn => ({
    authorizeUrl: 'https://acme.com/authorize',
    tokenUrl: 'https://acme.com/token',
    registrationEndpoint: 'https://acme.com/register',
    scopesSupported: null,
    authMethodsSupported: ['none'],
    grantTypesSupported: null,
    revocationUrl: null,
    documentationUrl: null,
    issuer: null,
    source: 'well_known',
    ...over,
  });
  const register = async (over: Partial<FoundSignIn>, answer: Record<string, unknown> = {}) => {
    const sent: Array<Record<string, unknown>> = [];
    const client = await registerClient('https://mcp.acme.com/mcp', found(over), 'https://orbit.example.test/callback', async (_url, init) => {
      sent.push(JSON.parse(init?.body ?? '{}'));
      return json({ client_id: 'c', ...answer }, 201);
    });
    return { client, sent };
  };

  it('always says how the secret will be sent, "none" too', async () => {
    expect((await register({})).sent[0].token_endpoint_auth_method).toBe('none');
  });

  it('takes the way the App gave the client over the one asked for', async () => {
    expect((await register({ authMethodsSupported: ['client_secret_post'] }, { token_endpoint_auth_method: 'client_secret_basic', client_secret: 'example' })).client?.authMethod).toBe('client_secret_basic');
  });

  it('asks for a method Universe supports and checks the answer before saving', async () => {
    expect(await register({ authMethodsSupported: ['private_key_jwt'] })).toEqual({ client: null, sent: [] });
    for (const method of ['private_key_jwt', 'unknown', '', 23]) {
      expect((await register({}, { token_endpoint_auth_method: method })).client).toBeNull();
    }
    expect((await register({ authMethodsSupported: ['client_secret_post'] })).client).toBeNull();
    expect((await register({}, { client_secret: 'unused' })).client).toMatchObject({ authMethod: 'none', clientSecret: null });
  });

  it('is not done over plain http', async () => {
    expect(await register({ registrationEndpoint: 'http://acme.com/register' })).toEqual({ client: null, sent: [] });
  });
});

describe('the same site', () => {
  it.each([
    ['https://auth.acme.com/a', 'https://acme.com', true],
    ['https://acme.co.uk', 'https://other.co.uk', false],
    ['https://one.workers.dev', 'https://two.workers.dev', false],
    ['https://one.vercel.app', 'https://two.vercel.app', false],
    ['http://93.184.216.34:8080/x', 'http://93.184.216.34/y', true],
    ['https://93.184.216.34', 'https://93.184.216.35', false],
    ['nonsense', 'nonsense', false],
    ['https://accounts.google.com', 'https://oauth2.googleapis.com/token', true],
    ['https://www.dropbox.com', 'https://api.dropboxapi.com/oauth2/token', true],
    ['https://accounts.google.com', 'https://bucket.storage.googleapis.com/token', false],
    ['https://accounts.google.com', 'https://script.google.com/macros/s/x/exec', false],
    ['https://accounts.google.com', 'https://www.googleapis.com/oauth2/v4/token', true],
    ['https://accounts.google.com', 'https://www.googleapis.com/upload/drive/v3/files', false],
    ['https://accounts.google.com', 'https://www.googleapis.com/oauth2/../upload/drive/v3/files', false],
    ['https://www.dropbox.com', 'https://api.dropboxapi.com/2/files/create_folder_v2', false],
    ['https://accounts.google.com', 'https://script.google.com./macros/s/x/exec', false],
    ['https://accounts.google.com.', 'https://oauth2.googleapis.com./token', true],
    ['https://accounts.google.com', 'https://www.googleapis.com/oauth2/..%2fupload', false],
    ['https://accounts.google.com', 'https://www.googleapis.com/oauth2/..%5Cupload', false],
  ])('%s and %s: %s', (a, b, same) => {
    expect(sameSite(a, b)).toBe(same);
  });
});

describe('a sign-in named by a later refusal', () => {
  const metadata = { authorization_endpoint: 'https://acme.com/authorize', token_endpoint: 'https://acme.com/token' };
  const challenge = 'Bearer resource_metadata="https://acme.com/resource"';

  it('is still read when the first message is answered with a challenge that names nothing', async () => {
    const found = await findSignIn(
      'https://mcp.acme.com/mcp',
      async (url, init) => {
        if (init?.method === 'POST') return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
        if (url === 'https://acme.com/resource') return json({ authorization_servers: ['https://acme.com'] });
        return url === 'https://acme.com/.well-known/oauth-authorization-server' ? json(metadata) : new Response('', { status: 404 });
      },
      { challenge },
    );
    expect(found?.tokenUrl).toBe('https://acme.com/token');
  });
});

describe('a server that keeps sessions', () => {
  it.each([
    ['answers', async () => new Response(null, { status: 204 })],
    ['does not answer', async () => Promise.reject(new Error('gone'))],
  ])('is told the look is over, at the address that answered, and the look goes on when it %s', async (_what, ended) => {
    const told: Array<[string, unknown]> = [];
    const found = await findSignIn('https://acme.com/mcp', async (url, init) => {
      if (init?.method === 'DELETE') return told.push([url, init.headers]), ended();
      if (url === 'https://acme.com/mcp') return new Response('', { status: 308, headers: { location: 'https://mcp.acme.com/mcp' } });
      if (init?.method === 'POST') return new Response('{}', { status: 200, headers: { 'Mcp-Session-Id': 'looked' } });
      return url === 'https://acme.com/.well-known/oauth-authorization-server' ? json({ authorization_endpoint: 'https://acme.com/authorize', token_endpoint: 'https://acme.com/token' }) : new Response('', { status: 404 });
    });
    expect(told).toEqual([['https://mcp.acme.com/mcp', { 'mcp-session-id': 'looked' }]]);
    expect(found?.tokenUrl).toBe('https://acme.com/token');
  });
});

it('saves a discovered issuer only with the two addresses it supplied', () => {
  const discovered = { issuer: 'https://id.example', authorizeUrl: 'https://id.example/a', tokenUrl: 'https://id.example/t' };
  expect(issuerForEndpoints(discovered, ' https://id.example/a ', discovered.tokenUrl)).toBe(discovered.issuer);
  expect(issuerForEndpoints(discovered, 'https://old.example/a', discovered.tokenUrl)).toBeUndefined();
  expect(issuerForEndpoints(discovered, discovered.authorizeUrl, 'https://old.example/t')).toBeUndefined();
});
