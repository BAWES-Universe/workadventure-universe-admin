import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { liveChoiceSchema, liveVoiceView, setLiveVoice, stopLiveVoice } from '@/lib/voice-live';
import { VoiceProviderRefused } from '@/lib/voice-providers';
import { VoiceListRefused } from '@/lib/voice-voices';

export const runtime = 'nodejs';

/**
 * Universe AI talks live with (item 65, lib/voice-live.ts). GET: the live voice picked, or null, and what may be picked.
 * PUT `{ providerId, model, voiceId, price? }`: picks it; `price` is what the super admin typed for the model, kept for next
 * time. 409 with no price. DELETE: back to listening and speaking apart.
 * Super admin.
 */
async function handle(request: NextRequest, run: (userId: string) => Promise<unknown>) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await run(user.id));
  } catch (error) {
    if (error instanceof VoiceProviderRefused || error instanceof VoiceListRefused) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('[VoiceProviders] Could not change the live voice:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export const GET = (request: NextRequest) => handle(request, () => liveVoiceView());

export async function PUT(request: NextRequest) {
  const parsed = liveChoiceSchema.safeParse(await request.json().catch(() => null));
  return handle(request, async (userId) => {
    if (!parsed.success) throw new VoiceProviderRefused('Pick a company, a model and a voice.');
    await setLiveVoice(parsed.data, userId);
    return liveVoiceView();
  });
}

export const DELETE = (request: NextRequest) =>
  handle(request, async () => {
    await stopLiveVoice();
    return liveVoiceView();
  });
