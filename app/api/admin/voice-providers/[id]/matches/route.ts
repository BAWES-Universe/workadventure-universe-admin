import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { planOffMatches } from '@/lib/voice-match';

export const runtime = 'nodejs';

/**
 * GET /api/admin/voice-providers/:id/matches - what turning this speaking company off would give each Brick on it: the closest
 * voice on Universe AI's speaking company (or none: it answers in text), and that company's voices to pick another from.
 * `{ to, failure, bricks: [{ botId, name, voiceOn, from, want, match }], voices }`. Saves nothing and speaks nothing. Super admin.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await planOffMatches((await params).id));
  } catch (error) {
    console.error('[VoiceProviders] Could not match the voices:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
