/**
 * Signing in again before a device is linked: the sign-in counts only when the service says it happened after it was
 * asked for, for the same person, and when the session that asked brings the proof back.
 */
const mockClaims = jest.fn();
const mockBuild = jest.fn((_config: unknown, params: Record<string, string>) => new URL(`https://sign-in.example.test/authorize?${new URLSearchParams(params)}`));

jest.mock('openid-client', () => ({
  randomPKCECodeVerifier: () => 'verifier',
  calculatePKCECodeChallenge: async () => 'challenge',
  buildAuthorizationUrl: mockBuild,
  authorizationCodeGrant: async () => ({ claims: mockClaims }),
}));
jest.mock('@/lib/oidc', () => ({ getOidcConfig: async () => ({}) }));
jest.mock('@/lib/db', () => ({ prisma: { user: { findUnique: async () => ({ uuid: 'subject-1' }) } } }));

import { NextRequest } from 'next/server';
import { finishSignIn, startSignIn, takeSignIn } from '@/lib/brick-device/fresh-sign-in';
import { sessionStore } from '@/lib/session-store';

const seconds = () => Math.floor(Date.now() / 1000);

async function signedInYesterday() {
  const created = await sessionStore.createSession({ userId: 'user-1', uuid: 'subject-1', email: 'a@example.test', name: 'A', tags: [], authTime: seconds() - 90_000 });
  return { sessionId: created.sessionId, request: new NextRequest('http://localhost/api/me/devices/confirm', { headers: { authorization: `Bearer ${created.sessionId}` } }) };
}

/** Asks for a sign-in and answers it, as the service would, with these claims. */
async function throughTheService(request: NextRequest, claims: Record<string, unknown>) {
  const url = await startSignIn(request, 'user-1');
  const state = new URL(url as string).searchParams.get('state');
  mockClaims.mockReturnValue(claims);
  return finishSignIn(new NextRequest(`http://localhost/api/me/devices/confirm/callback?code=c&state=${state}`));
}

describe('signing in again', () => {
  it('asks the service to really sign the person in', async () => {
    const { request } = await signedInYesterday();
    await startSignIn(request, 'user-1');
    expect(mockBuild).toHaveBeenLastCalledWith({}, expect.objectContaining({ prompt: 'login', max_age: '0' }));
  });

  it('freshens the session that asked, once', async () => {
    const { sessionId, request } = await signedInYesterday();
    const proof = await throughTheService(request, { sub: 'subject-1', auth_time: seconds() });
    await expect(takeSignIn(request, 'user-1', proof)).resolves.toBe(true);
    expect((await sessionStore.getSession(sessionId))?.authTime).toBeGreaterThan(seconds() - 60);
    await expect(takeSignIn(request, 'user-1', proof)).resolves.toBe(false);
  });

  it('gives nothing to another session, even of the same person', async () => {
    const asked = await signedInYesterday();
    const other = await signedInYesterday();
    const proof = await throughTheService(asked.request, { sub: 'subject-1', auth_time: seconds() });
    await expect(takeSignIn(other.request, 'user-1', proof)).resolves.toBe(false);
    expect((await sessionStore.getSession(other.sessionId))?.authTime).toBeLessThan(seconds() - 80_000);
  });

  it.each([
    ['the sign-in was already there', { sub: 'subject-1', auth_time: Math.floor(Date.now() / 1000) - 3600 }],
    ['another account signed in', { sub: 'subject-2', auth_time: Math.floor(Date.now() / 1000) }],
    ['the service does not say when', { sub: 'subject-1' }],
  ])('refuses when %s', async (_name, claims) => {
    const { request } = await signedInYesterday();
    await expect(throughTheService(request, claims)).rejects.toThrow();
  });

  it('answers one sign-in once', async () => {
    const { request } = await signedInYesterday();
    const url = await startSignIn(request, 'user-1');
    const back = `http://localhost/api/me/devices/confirm/callback?code=c&state=${new URL(url as string).searchParams.get('state')}`;
    mockClaims.mockReturnValue({ sub: 'subject-1', auth_time: seconds() });
    await finishSignIn(new NextRequest(back));
    await expect(finishSignIn(new NextRequest(back))).rejects.toThrow('run out');
  });
});
