import { NextRequest, NextResponse } from 'next/server';
import { validateServiceToken } from '@/lib/service-tokens';
import { decideVoice } from '@/lib/decisions';
import { VOICE_INPUT, review } from '@/lib/decisions/voice';

export const runtime = 'nodejs';

function reply(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const started = performance.now();
  if (!validateServiceToken(request)) return reply({ error: 'unauthorized' }, 401);
  const parsed = VOICE_INPUT.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return reply({ error: 'invalid_input' }, 400);
  try {
    return reply(await decideVoice(parsed.data, request.signal, started));
  } catch {
    return reply(review('unavailable'));
  }
}
