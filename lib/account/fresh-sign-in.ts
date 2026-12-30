import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionId } from '@/lib/auth-token';
import { getOidcConfig } from '@/lib/oidc';
import { ownOrigin } from '@/lib/origin-policy';

/**
 * "Sign in again first" (Orbit #508, #509). The person signs in at the identity provider in a window of their own, asked with
 * `prompt=login` and `max_age=0`, and Orbit reads `auth_time` from the ID token the provider signed. Nothing the page says is
 * taken as proof. The window that signed in is handed a one-time proof; the next step must bring it, from the same session.
 */

export const CONFIRM_PURPOSES = ['file', 'download', 'delete'] as const;
export type ConfirmPurpose = (typeof CONFIRM_PURPOSES)[number];

export const CALLBACK_PATH = '/api/me/account/confirm/callback';
/** How long the person has to sign in, and then to take the step they signed in for. */
const WINDOW_MS = 10 * 60_000;
/** Clocks of the provider and of Orbit may differ by this much. */
const SKEW_MS = 30_000;

export class ConfirmError extends Error {}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const sessionOf = (request: NextRequest): string => hash(getSessionId(request) ?? '');

export const redirectUriFor = (request: Request): string => `${ownOrigin(request)}${CALLBACK_PATH}`;

/** Where to send the window the person signs in again in. */
export async function startConfirmation(request: NextRequest, userId: string, purpose: ConfirmPurpose, now: Date = new Date()): Promise<string> {
  const oidc = await import('openid-client');
  const config = await getOidcConfig();
  const state = random();
  const nonce = random();
  const codeVerifier = oidc.randomPKCECodeVerifier();
  await prisma.accountConfirmation.deleteMany({ where: { OR: [{ expiresAt: { lte: now } }, { userId, purpose }] } });
  await prisma.accountConfirmation.create({
    data: { userId, purpose, session: sessionOf(request), state, nonce, codeVerifier, startedAt: now, expiresAt: new Date(now.getTime() + WINDOW_MS) },
  });
  return oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUriFor(request),
    scope: 'openid',
    state,
    nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: 'S256',
    prompt: 'login',
    max_age: '0',
  }).toString();
}

/** The provider's answer. Returns the one-time proof for the window that signed in. */
export async function finishConfirmation(request: NextRequest, now: Date = new Date()): Promise<{ proof: string; purpose: ConfirmPurpose }> {
  const incoming = new URL(request.url);
  const state = incoming.searchParams.get('state');
  if (!state || state.length > 64) throw new ConfirmError('This sign-in is not one we asked for.');
  const asked = await prisma.accountConfirmation.findUnique({ where: { state }, include: { user: { select: { uuid: true } } } });
  if (!asked || asked.confirmedAt || asked.expiresAt <= now) throw new ConfirmError('This sign-in has run out. Start again.');

  const oidc = await import('openid-client');
  const config = await getOidcConfig();
  const current = new URL(redirectUriFor(request));
  current.search = incoming.search;
  const tokens = await oidc.authorizationCodeGrant(config, current, {
    expectedState: state,
    expectedNonce: asked.nonce,
    pkceCodeVerifier: asked.codeVerifier,
    // The library refuses an ID token with no auth_time, or one older than this
    maxAge: Math.ceil(WINDOW_MS / 1000),
    idTokenExpected: true,
  });
  const claims = tokens.claims();
  if (!claims || typeof claims.auth_time !== 'number') throw new ConfirmError('The sign-in did not say when it happened.');
  // Signed in AFTER we asked: a sign-in that was already there does not count
  if (claims.auth_time * 1000 < asked.startedAt.getTime() - SKEW_MS) throw new ConfirmError('You were not asked to sign in again. Start again.');
  if (claims.sub !== asked.user.uuid) throw new ConfirmError('That was a different account.');

  const proof = random();
  const { count } = await prisma.accountConfirmation.updateMany({ where: { id: asked.id, confirmedAt: null }, data: { confirmedAt: now, proofHash: hash(proof), expiresAt: new Date(now.getTime() + WINDOW_MS) } });
  if (count !== 1) throw new ConfirmError('This sign-in was already used. Start again.');
  return { proof, purpose: asked.purpose as ConfirmPurpose };
}

/** Uses up a proof for one step. False unless this person, in this session, signed in again for exactly this, moments ago. */
export async function takeProof(request: NextRequest, userId: string, purpose: ConfirmPurpose, proof: unknown, now: Date = new Date()): Promise<boolean> {
  if (typeof proof !== 'string' || proof.length < 20 || proof.length > 100) return false;
  const rows = await prisma.accountConfirmation.findMany({ where: { userId, purpose, session: sessionOf(request), usedAt: null, confirmedAt: { not: null }, expiresAt: { gt: now } } });
  const wanted = Buffer.from(hash(proof));
  const row = rows.find((candidate) => candidate.proofHash && timingSafeEqual(Buffer.from(candidate.proofHash), wanted));
  if (!row) return false;
  const { count } = await prisma.accountConfirmation.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: now } });
  return count === 1;
}
