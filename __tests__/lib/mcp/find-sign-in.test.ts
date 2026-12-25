import { findSignIn, type DiscoveryFetch } from '@/lib/mcp/oauth-discovery';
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
