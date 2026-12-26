import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { requireServiceToken } from '@/lib/service-tokens';
import { reportVoiceKeyCall } from '@/lib/voice-key-health';
import { effectiveBotVoice } from '@/lib/bot-voice';
import { hearsNotesWith } from '@/lib/voice-note-hearing';
import { BotSettingsError } from '@/lib/bot-access-settings';

export const runtime = 'nodejs';

const part = z.enum(['recognition', 'speech']);
const botId = z.string().trim().min(1).max(100);
const keyVersion = z.string().min(1).max(64);
const outcomeSchema = z.union([
  z.object({ part, ok: z.literal(true), botId: botId.optional(), keyVersion: keyVersion.optional() }).strict(),
  z.object({ part, ok: z.literal(false), status: z.number().int().min(100).max(599).optional(), rejected: z.boolean().optional(), botId: botId.optional(), keyVersion: keyVersion.optional() }).strict(),
]);

/**
 * Whether the named bot uses this key for this job now: speaking or listening live with it, or hearing voice notes with it (which a bot
 * does with its Voice switch off too). No bot named, or one that isn't there, does not.
 */
async function servesJob(botId: string | undefined, providerId: string, part: 'recognition' | 'speech'): Promise<boolean> {
  if (!botId) return false;
  try {
    const voice = await effectiveBotVoice(botId, { ignoreKeyHealth: true });
    if (voice.speaks && voice.profile?.[part].providerId === providerId) return true;
    return part === 'recognition' && (await hearsNotesWith(botId, providerId));
  } catch (error) {
    if (error instanceof BotSettingsError) return false;
    throw error;
  }
}

/**
 * POST /api/voice/providers/:id/health { part, ok: true, botId? } | { part, ok: false, status?, rejected?, botId? }
 * What the bot server saw when it used a person's voice key for one job, `part` "recognition" or "speech" (#749): it worked, or it failed with the HTTP status the provider
 * answered (`status` left out for a dropped connection or a timeout; `rejected` when the provider refused the key itself).
 * A rejected key, or one (on listening) without its model, is Down at once; a 402 or 403, even one marked `rejected`, only when the company turns the key away or after several in a row; a 404 on speaking is a voice that bot named, never the key; two other failures in a row of the same job mark it Down
 * (a call that works for the other job does not clear them); a call that works marks it Working again (for the job that failed,
 * when only that job did). Answers with { status: "working" | "down", downSince, downReason }. A server provider, which
 * has no owner and no health, and a key that doesn't exist are "not found".
 *
 * `botId` (optional, on a call that worked) names the bot it was for: a speaking call that worked and names a bot is one voice reply
 * counted for that key, bot and month ("This month" on the AI keys page). A report without it works as before and counts nothing.
 * `keyVersion` (optional) is the one served with the credentials: a call made before the key or its address was edited counts for nothing.
 * The bot server names the bot on a failed call too. A 402 or 403 has the company asked about the key only when that bot uses it for
 * that job now, and only then does a failed call count against the other job of a key that is already Down for one.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    requireServiceToken(request);
    const parsed = outcomeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Send { part, ok: true, botId?, keyVersion? } or { part, ok: false, status?, rejected?, botId?, keyVersion? }' }, { status: 400 });
    const { id } = await params;
    const health = await reportVoiceKeyCall(id, parsed.data.part, parsed.data, new Date(), () => servesJob(parsed.data.botId, id, parsed.data.part));
    if (!health) return NextResponse.json({ error: 'Provider not found' }, { status: 404 });
    return NextResponse.json(health, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'voice-providers' } });
    console.error('[VoiceProviders] Could not record the call:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
