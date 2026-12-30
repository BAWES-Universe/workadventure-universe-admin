import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { requireServiceToken } from '@/lib/service-tokens';
import { WebsiteError } from '@/lib/website-brick';

/** How the website Brick's routes answer (item 73): the owner's (the game), the visitor's (the bubble), the bot server's. */

function failed(error: unknown, answer: (body: unknown, status: number) => NextResponse): NextResponse {
  if (error instanceof WebsiteError) return answer({ ...error.details, error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
  Sentry.captureException(error, { tags: { area: 'website-brick' } });
  console.error('[WebsiteBrick] Failed:', error instanceof Error ? error.message : 'unknown');
  return answer({ error: 'Something went wrong. Try again.' }, 500);
}

/** A signed-in Brick owner, called by the game from its own origin. */
export async function asOwner(request: NextRequest, run: (userId: string) => Promise<unknown>): Promise<NextResponse> {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    return brickJson(request, await run(owner.userId));
  } catch (error) {
    return failed(error, (body, status) => brickJson(request, body, status));
  }
}

const plain = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The bubble, on Orbit's own origin: no session and no cookie, only the visitor's own token. */
export async function asVisitor(run: () => Promise<unknown>): Promise<NextResponse> {
  try {
    return plain(await run());
  } catch (error) {
    return failed(error, plain);
  }
}

export const visitorToken = (request: NextRequest) => request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ?? '';

/**
 * The address the nearest proxy saw: the last entry of X-Forwarded-For is the one it added itself, so a visitor cannot write
 * it. The bot server reads it the same way, so one visitor counts as one on both.
 */
export function visitorAddress(request: NextRequest): string {
  const chain = (request.headers.get('x-forwarded-for') ?? '').split(',');
  return (chain[chain.length - 1].trim() || request.headers.get('x-real-ip') || 'unknown').slice(0, 100);
}

/** The bot server only. */
export async function asWebsiteBotServer(request: NextRequest, run: () => Promise<unknown>): Promise<NextResponse> {
  try {
    requireServiceToken(request);
    return plain(await run());
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') return plain({ error: 'Unauthorized' }, 401);
    return failed(error, plain);
  }
}

export async function parsed<T extends z.ZodTypeAny>(request: NextRequest, schema: T): Promise<z.infer<T>> {
  const result = schema.safeParse(await request.json().catch(() => null));
  if (!result.success) throw new WebsiteError(result.error.issues[0]?.message || 'Invalid request data', 400, 'invalid');
  return result.data;
}
