import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { validateServiceToken } from '@/lib/service-tokens';
import { workCommand } from '@/lib/brick-work-contract';
import { listOpenWork, workCardCommand } from '@/lib/brick-work-cards';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

const reply = (data: unknown, status: number) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request, 'GET, OPTIONS') });
}

/** The signed-in owner's open jobs, for the Bricks page. */
export async function GET(request: NextRequest) {
  const answer = (data: unknown, status = 200) => {
    const response = brickJson(request, data, status);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  };
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    return answer({ cards: await listOpenWork(owner.userId) });
  } catch {
    Sentry.captureMessage('Brick work list unavailable', { tags: { area: 'brick-work' } });
    return answer({ error: 'Internal server error' }, 500);
  }
}

/** Only the bot service can claim, authorize or report work. Never echo a failed request. */
export async function POST(request: NextRequest) {
  if (!validateServiceToken(request)) return reply({ ok: false }, 401);
  const parsed = workCommand.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return reply({ ok: false }, 400);
  try {
    const answer = await workCardCommand(parsed.data);
    return reply(answer, answer.ok ? 200 : 409);
  } catch {
    // An exception may contain row data or the original command.
    console.error('[BrickWork] Orbit could not process a work card', parsed.data.op);
    Sentry.captureMessage('Brick work card unavailable', { tags: { area: 'brick-work', op: parsed.data.op } });
    return reply({ ok: false }, 503);
  }
}
