import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { VoiceProviderRefused, deleteVoiceProvider, updateVoiceProvider, updateVoiceProviderSchema, voiceProviderView } from '@/lib/voice-providers';
import { forgetDiscovery } from '@/lib/voice-discovery';
import { offMatchesToSave, refreshOffMatches } from '@/lib/voice-match';
import { forgetOffMatches, writeOffMatches } from '@/lib/voice-off-matches';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const denied = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

function failure(error: unknown, doing: string) {
  if (error instanceof VoiceProviderRefused) return NextResponse.json({ error: error.message }, { status: error.status });
  // Two super admins made different providers the default at the same moment: the second one asks again
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002') {
    return NextResponse.json({ error: 'Another provider was just made the default. Check the list and try again' }, { status: 409 });
  }
  console.error(`[VoiceProviders] Could not ${doing}:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

/** GET /api/admin/voice-providers/:id - one provider, without its key. Super admin. */
export async function GET(request: NextRequest, { params }: Context) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return denied();
  try {
    const row = await prisma.voiceProvider.findUnique({ where: { id: (await params).id } });
    if (!row || row.ownerId !== null) return NextResponse.json({ error: 'Voice provider not found' }, { status: 404 });
    return NextResponse.json({ provider: voiceProviderView(row) });
  } catch (error) {
    return failure(error, 'read the provider');
  }
}

/**
 * PATCH /api/admin/voice-providers/:id - changes only what it names. `apiKey` sets a new key, `null` takes the key away;
 * `defaultRecognition` / `defaultSpeech` make it the default for listening / speaking and take that from the one that had it.
 * A default must be on, hold its key and do its job.
 *
 * Turning a speaking provider off (`enabled: false`) saves the closest voice for each Brick on it (lib/voice-match.ts),
 * with `voiceMatches: { toProviderId, voices: { botId: voiceId | null } }` over them for the ones a super admin changed; on
 * again drops them.
 */
export async function PATCH(request: NextRequest, { params }: Context) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return denied();
  const body = await request.json().catch(() => null);
  const parsed = updateVoiceProviderSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request data' }, { status: 400 });
  try {
    const id = (await params).id;
    // The companies' voice lists are read before the provider is held; the matches are saved and dropped while it is, with the
    // change itself, so a late Enable never drops a newer Disable's matches
    const matches = parsed.data.enabled === false ? await offMatchesToSave(id, parsed.data.voiceMatches) : null;
    const saved = await updateVoiceProvider(id, parsed.data, async (tx) => {
      if (matches) await writeOffMatches(id, matches, user.id, tx);
      if (parsed.data.enabled === true) await forgetOffMatches(id, tx);
    });
    // Universe AI speaks with another company now: the Bricks of the ones that are off are matched on it. The change is saved
    // whether or not that works
    if (parsed.data.defaultSpeech) await refreshOffMatches(user.id).catch((error) => console.warn('[VoiceProviders] Could not match again:', error instanceof Error ? error.message : 'unknown'));
    // A new key, company or job lists other models: its company is asked again on the next read
    if (parsed.data.apiKey !== undefined || parsed.data.adapter !== undefined || parsed.data.recognition !== undefined || parsed.data.speech !== undefined) forgetDiscovery(id);
    return NextResponse.json({ provider: voiceProviderView(saved) });
  } catch (error) {
    return failure(error, 'change the provider');
  }
}

/** DELETE /api/admin/voice-providers/:id - removes a provider that is not a default. */
export async function DELETE(request: NextRequest, { params }: Context) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return denied();
  try {
    const id = (await params).id;
    await deleteVoiceProvider(id);
    await forgetOffMatches(id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return failure(error, 'remove the provider');
  }
}
