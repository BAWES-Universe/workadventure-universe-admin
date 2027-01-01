import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { brickOwner } from '@/lib/brick-api';
import { requireServiceToken } from '@/lib/service-tokens';
import { getSessionId, getSessionData } from '@/lib/auth-token';
import { getClientIp } from '@/lib/utils';
import { sameText } from './crypto';
import { badRequest, notGateway, type Refusal } from './errors';
import type { Linker } from './pairing';
import { FRESH_SIGN_IN_MS } from './values';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** An answer, never kept by anything in between: most of these carry a secret. */
export const answer = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

export const refuse = (refusal: Refusal) => answer({ error: refusal.error, ...(refusal.code ? { code: refusal.code } : {}) }, refusal.status);

/** A result of the pairing or device code, as an answer. */
export const answerOf = (result: { ok: true } | Refusal) => {
  if (!result.ok) return refuse(result);
  return answer(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'ok')));
};

/**
 * A failure is logged and reported without anything of the request: no code, secret, token or key may reach a log or an
 * error report. Only the kind of error goes, since a database error's message can quote what was sent.
 */
export function failed(what: string, error: unknown) {
  const kind = error instanceof Error ? error.name : 'unknown';
  Sentry.captureException(new Error(`Device ${what} failed: ${kind}`), { tags: { area: 'brick-device' } });
  console.error(`[Devices] ${what} failed: ${kind}`);
  return answer({ error: 'Internal server error' }, 500);
}

/** The signed-in person on the owner's side: the same rule as their Bricks (no guests). */
export async function linker(request: NextRequest): Promise<{ response: NextResponse; who?: undefined } | { response?: undefined; who: Linker }> {
  const owner = await brickOwner(request);
  if (owner.response) return { response: owner.response };
  const user = await prisma.user.findUnique({ where: { id: owner.userId }, select: { email: true } });
  const address = getClientIp(request);
  return { who: { id: owner.userId, email: user?.email ?? null, address: address === 'unknown' ? null : address } };
}

/** The answer to a sign-in too old to link a device with. */
export const signInAgain = () => answer({ error: 'Sign in again to link a device.', code: 'sign_in_again' }, 403);

/** Whether the person proved who they are recently enough to link a new device. */
export async function signedInLately(request: NextRequest, now: Date = new Date()): Promise<boolean> {
  const sessionId = getSessionId(request);
  const session = sessionId ? await getSessionData(sessionId) : null;
  return !!session?.authTime && now.getTime() - session.authTime * 1000 < FRESH_SIGN_IN_MS;
}

/**
 * The device side is called by the device gateway and nothing else, with a credential of its own that opens only these
 * routes. It is never the general service or admin token. Not set: everything is refused.
 */
export function fromGateway(request: NextRequest): boolean {
  const expected = process.env.BRICK_DEVICE_GATEWAY_TOKEN?.trim();
  const given = request.headers.get('authorization');
  if (!expected || expected === process.env.ADMIN_API_TOKEN || expected === process.env.BOT_SERVICE_TOKEN || !given?.startsWith('Bearer ')) return false;
  return sameText(given.slice('Bearer '.length).trim(), expected);
}

/** A device-side route: the gateway's credential, a small JSON body, and nothing of it in any report. */
export async function gatewayRoute(request: NextRequest, what: string, handle: (body: Record<string, unknown>) => Promise<NextResponse>): Promise<NextResponse> {
  if (!fromGateway(request)) return refuse(notGateway);
  try {
    const body = (await request.json().catch(() => null)) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(badRequest);
    return await handle(body as Record<string, unknown>);
  } catch (error) {
    return failed(what, error);
  }
}

export const addressFrom = (body: Record<string, unknown>): string | null => (typeof body.address === 'string' && body.address.length <= 64 ? body.address : null);

/** A route of the bot server's: the service token, a JSON body of at most what an app's text can take, and nothing of it in any report. */
export async function botRoute(request: NextRequest, what: string, handle: (body: Record<string, unknown>) => Promise<{ ok: true } | Refusal>): Promise<NextResponse> {
  try {
    requireServiceToken(request);
  } catch {
    return answer({ error: 'Unauthorized' }, 401);
  }
  try {
    const body = (await request.json().catch(() => null)) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(badRequest);
    return answerOf(await handle(body as Record<string, unknown>));
  } catch (error) {
    return failed(what, error);
  }
}
