import type { NextRequest } from 'next/server';
import { getSessionId } from '@/lib/auth-token';
import { prisma } from '@/lib/db';
import { getOidcConfig } from '@/lib/oidc';
import { ownOrigin } from '@/lib/origin-policy';
import { sessionStore } from '@/lib/session-store';
import { digestOf, randomSecret } from './crypto';

/**
 * "Sign in again" before a device is linked. The person signs in at the sign-in service in a window of their own, asked
 * with `prompt=login` and `max_age=0`, and Orbit reads `auth_time` from the ID token the service signed. Signing out of
 * Universe is not enough for this: the service can stay signed in, and would hand back the old time.
 *
 * The window is handed a one-time proof. It counts only when the session that asked brings it back, so a sign-in that
 * someone else was led to make freshens nothing.
 */

export const CALLBACK_PATH = '/api/me/devices/confirm/callback';
/** How long the person has to sign in, and then for the proof to be brought back. */
const WINDOW_SECONDS = 10 * 60;
/** Clocks of the service and of Orbit may differ by this much. */
const SKEW_MS = 30_000;

/** Its message is shown to the person. */
export class SignInError extends Error {}

interface Asked {
  userId: string;
  uuid: string;
  session: string;
  nonce: string;
  codeVerifier: string;
  startedAt: number;
}

interface Proven {
  userId: string;
  session: string;
  authTime: number;
}

const redirectUriFor = (request: Request): string => `${ownOrigin(request)}${CALLBACK_PATH}`;

/** The address of the window the person signs in again in. Null without a session. */
export async function startSignIn(request: NextRequest, userId: string, now: Date = new Date()): Promise<string | null> {
  const sessionId = getSessionId(request);
  const user = sessionId ? await prisma.user.findUnique({ where: { id: userId }, select: { uuid: true } }) : null;
  if (!sessionId || !user) return null;
  const oidc = await import('openid-client');
  const config = await getOidcConfig();
  const state = randomSecret();
  const asked: Asked = { userId, uuid: user.uuid, session: digestOf(sessionId), nonce: randomSecret(), codeVerifier: oidc.randomPKCECodeVerifier(), startedAt: now.getTime() };
  await sessionStore.holdOnce(`device-sign-in:${state}`, JSON.stringify(asked), WINDOW_SECONDS);
  return oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUriFor(request),
    scope: 'openid',
    state,
    nonce: asked.nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(asked.codeVerifier),
    code_challenge_method: 'S256',
    prompt: 'login',
    max_age: '0',
  }).toString();
}

/** The service's answer, in the window the person signed in in. Returns the one-time proof for it. */
export async function finishSignIn(request: NextRequest): Promise<string> {
  const incoming = new URL(request.url);
  const state = incoming.searchParams.get('state');
  const kept = state && state.length <= 100 ? await sessionStore.takeOnce(`device-sign-in:${state}`) : null;
  if (!state || !kept) throw new SignInError('This sign-in has run out. Start again.');
  const asked = JSON.parse(kept) as Asked;

  const oidc = await import('openid-client');
  const config = await getOidcConfig();
  const current = new URL(redirectUriFor(request));
  current.search = incoming.search;
  const tokens = await oidc.authorizationCodeGrant(config, current, {
    expectedState: state,
    expectedNonce: asked.nonce,
    pkceCodeVerifier: asked.codeVerifier,
    // The library refuses an ID token with no auth_time, or one older than this
    maxAge: WINDOW_SECONDS,
    idTokenExpected: true,
  });
  const claims = tokens.claims();
  if (!claims || typeof claims.auth_time !== 'number') throw new SignInError('The sign-in did not say when it happened.');
  // Signed in AFTER we asked: a sign-in that was already there does not count
  if (claims.auth_time * 1000 < asked.startedAt - SKEW_MS) throw new SignInError('You were not asked to sign in again. Start again.');
  if (claims.sub !== asked.uuid) throw new SignInError('That was a different account.');

  const proof = randomSecret();
  const proven: Proven = { userId: asked.userId, session: asked.session, authTime: claims.auth_time };
  await sessionStore.holdOnce(`device-signed-in:${proof}`, JSON.stringify(proven), WINDOW_SECONDS);
  return proof;
}

/** Uses up a proof and marks this session freshly signed in. False unless this very session asked for it. */
export async function takeSignIn(request: NextRequest, userId: string, proof: unknown): Promise<boolean> {
  const sessionId = getSessionId(request);
  if (!sessionId || typeof proof !== 'string' || proof.length < 20 || proof.length > 100) return false;
  const kept = await sessionStore.takeOnce(`device-signed-in:${proof}`);
  if (!kept) return false;
  const proven = JSON.parse(kept) as Proven;
  if (proven.userId !== userId || proven.session !== digestOf(sessionId)) return false;
  return sessionStore.recordSignIn(sessionId, proven.authTime);
}
