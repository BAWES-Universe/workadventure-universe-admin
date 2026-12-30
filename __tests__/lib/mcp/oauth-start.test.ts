import { NextRequest } from 'next/server';
import { startOAuth } from '@/lib/mcp/oauth-start';

jest.mock('@/lib/encryption', () => ({ encryptApiKey: (value: string) => `enc:${value}`, decryptApiKey: (value: string) => value.replace(/^enc:/, '') }));

// ownOrigin reads NEXT_PUBLIC_API_URL first (a developer's .env.local can set it), so both addresses are controlled here and put back after
const original = { admin: process.env.ADMIN_API_URL, publicApi: process.env.NEXT_PUBLIC_API_URL };
beforeAll(() => {
  delete process.env.NEXT_PUBLIC_API_URL;
  process.env.ADMIN_API_URL = 'https://orbit.example.test';
});
afterAll(() => {
  if (original.admin === undefined) delete process.env.ADMIN_API_URL;
  else process.env.ADMIN_API_URL = original.admin;
  if (original.publicApi === undefined) delete process.env.NEXT_PUBLIC_API_URL;
  else process.env.NEXT_PUBLIC_API_URL = original.publicApi;
});

const start = (serverUrl: string | null, authorizeUrl: string) =>
  startOAuth({ request: new NextRequest('https://orbit.example.test/api/x'), oauthConfig: { clientId: 'c', authorizeUrl, scopes: 'read' }, serverUrl, fallbackPath: '/done', state: { botId: 'b' } });

const stateOf = (url: string) => JSON.parse(String(new URL(url).searchParams.get('state')).replace(/^enc:/, '')) as Record<string, unknown>;

describe('the sign-in start keeps the resource in the address and in the state the same', () => {
  it('names the app’s link in both when there is one, replacing one the provider’s own address carried', () => {
    const result = start('https://mcp.example.test/v1', 'https://auth.example.test/authorize?resource=https%3A%2F%2Fother.example.test');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const url = new URL(result.authorizeUrl);
    expect(url.searchParams.getAll('resource')).toEqual(['https://mcp.example.test/v1']);
    expect(stateOf(result.authorizeUrl).resource).toBe('https://mcp.example.test/v1');
  });

  it('names no resource in either when none is intended, even if the provider’s own address carried one', () => {
    const result = start(null, 'https://auth.example.test/authorize?resource=https%3A%2F%2Fother.example.test');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new URL(result.authorizeUrl).searchParams.has('resource')).toBe(false);
    expect(stateOf(result.authorizeUrl)).not.toHaveProperty('resource');
  });
});

describe('the sign-in return goes back to Orbit’s public address, not the one the server listens on', () => {
  const before = process.env.CORS_ALLOWED_ORIGINS;
  afterEach(() => {
    if (before === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = before;
  });
  // Behind the proxy Next.js reports the address it listens on, so a request for Orbit reads https://localhost:3333
  const behindProxy = (redirectUrl?: string) =>
    startOAuth({
      request: new NextRequest(`https://localhost:3333/api/x${redirectUrl ? `?redirectUrl=${encodeURIComponent(redirectUrl)}` : ''}`),
      oauthConfig: { clientId: 'c', authorizeUrl: 'https://auth.example.test/authorize', scopes: 'read' },
      serverUrl: 'https://mcp.example.test/v1',
      fallbackPath: '/admin',
      state: { botId: 'b' },
    });

  it('accepts Orbit’s own page as the opener even though the server listens on localhost', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://play.example.test';
    // An opener that differs from the fallback ('/admin'), so the test fails if the opener is rejected and replaced by the fallback
    const opener = 'https://orbit.example.test/admin/bots/b1?tab=apps';
    const result = behindProxy(opener);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(stateOf(result.authorizeUrl).redirectUrl).toBe(opener);
  });

  it('falls back to Orbit’s public address, never localhost, for an opener that is not allowed', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://play.example.test';
    const result = behindProxy('https://evil.test/x');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(stateOf(result.authorizeUrl).redirectUrl).toBe('https://orbit.example.test/admin');
    delete process.env.CORS_ALLOWED_ORIGINS;
    const second = behindProxy('https://evil.test/x');
    if (!second.ok) throw new Error('expected a start');
    expect(stateOf(second.authorizeUrl).redirectUrl).toBe('https://orbit.example.test/admin');
  });
});

describe('the sign-in start asks for lasting access in the way the app’s server expects (OpenID Connect Core §11)', () => {
  const ask = (oauthConfig: { scopes?: string; scopesSupported?: string[] }, authorizeUrl = 'https://auth.example.test/authorize') => {
    const result = startOAuth({
      request: new NextRequest('https://orbit.example.test/api/x'),
      oauthConfig: { clientId: 'c', authorizeUrl, ...oauthConfig },
      serverUrl: 'https://mcp.example.test/v1',
      fallbackPath: '/done',
      state: { botId: 'b' },
    });
    if (!result.ok) throw new Error(result.error);
    return new URL(result.authorizeUrl).searchParams;
  };

  it('sends prompt=consent with offline_access, without which such a server gives no refresh token', () => {
    const params = ask({ scopes: 'posts:write posts:read offline_access' });
    expect(params.get('scope')).toBe('posts:write posts:read offline_access');
    expect(params.getAll('prompt')).toEqual(['consent']);
  });

  it('sends it too when offline_access was added because the server lists it', () => {
    const params = ask({ scopes: 'read', scopesSupported: ['read', 'offline_access'] });
    expect(params.get('scope')).toBe('read offline_access');
    expect(params.get('prompt')).toBe('consent');
  });

  it('adds nothing for an app that does not ask for offline_access', () => {
    expect(ask({ scopes: 'read write' }).has('prompt')).toBe(false);
    expect(ask({}).has('prompt')).toBe(false);
    expect(ask({ scopes: 'read offline_access', scopesSupported: ['read'] }).has('prompt')).toBe(false);
  });

  it('leaves a prompt the app’s authorize address already carries', () => {
    const params = ask({ scopes: 'offline_access' }, 'https://auth.example.test/authorize?prompt=select_account');
    expect(params.getAll('prompt')).toEqual(['select_account']);
  });

  it('leaves Microsoft’s sign-in as it was, where prompt=consent stops people who are not admins', () => {
    const params = ask({ scopes: 'User.Read offline_access' }, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(params.get('scope')).toBe('User.Read offline_access');
    expect(params.has('prompt')).toBe(false);
  });
});
