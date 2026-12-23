import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authorizeToolsRequest, json, toolsFailure } from '@/lib/mcp-tool-api';
import { readBotVoice, setBotVoiceEnabled, setBotVoiceSideTalk } from '@/lib/bot-voice';
import { corsHeaders } from '@/lib/cors';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bots/:id/voice
 * A bot's voice (#740): { enabled, sideTalk: { check, company }, universeAllows, paidBy: "universe-ai" | "owner" | "mixed", parts: { recognition, speech },
 * revision (the one it speaks with, or null), draft: { profile, updatedAt },
 * revisions: [{ number, profile, note, publishedById, publishedAt }] newest first, lentKeys }.
 *
 * Auth: Manage bots for this bot (403 without it).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await authorizeToolsRequest(request, id, { adminToken: 'none' }, 'read');
    if (auth.response) return auth.response;
    return json(request, await readBotVoice(id));
  } catch (error) {
    return toolsFailure(request, error, 'reading the voice settings');
  }
}

const switchSchema = z.union([z.object({ enabled: z.boolean() }).strict(), z.object({ sideTalkCheck: z.boolean() }).strict()]);

/**
 * PUT /api/bots/:id/voice { enabled }
 * Voice on or off for this bot. On needs the universe to allow voice bots and a published profile whose providers work now
 * (409 with the line that says which); off always works.
 *
 * PUT /api/bots/:id/voice { sideTalkCheck }
 * Answer everything (false) or check who the speaker is talking to (true; 409 while no voice check is in use). Response of both: the same as GET.
 *
 * Auth: Manage bots for this bot.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await authorizeToolsRequest(request, id, { adminToken: 'none' });
    if (auth.response) return auth.response;
    const parsed = switchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json(request, { error: 'Send enabled or sideTalkCheck, true or false' }, 400);
    const body = parsed.data;
    return json(request, 'enabled' in body ? await setBotVoiceEnabled(id, body.enabled) : await setBotVoiceSideTalk(id, body.sideTalkCheck));
  } catch (error) {
    return toolsFailure(request, error, 'changing the voice settings');
  }
}
