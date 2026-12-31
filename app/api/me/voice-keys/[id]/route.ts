import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { VoiceKeyRefused, deleteVoiceKey, updateVoiceKey, updateVoiceKeySchema } from '@/lib/voice-keys';
import { forgetDiscovery } from '@/lib/voice-discovery';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'PATCH, DELETE, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/**
 * PATCH /api/me/voice-keys/:id { name?, apiKey?, models?, takenOff?, limits? } - changes only what it names, on the caller's own key. A new
 * `apiKey` replaces the saved one. A model taken off the key is taken off every lend that named it. `limits` is
 * `{ turnSeconds?, replyCharacters?, replySeconds?, listenMinutesPerDay? }` (#783): each a whole number inside its range, for bots that use the key; only
 * what is named changes, and a value that is the server's own is dropped so it follows the server. Answers with the key. Someone else's key,
 * and a server provider, are "not found".
 */
export async function PATCH(request: NextRequest, { params }: Context) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  const body = await request.json().catch(() => null);
  const parsed = updateVoiceKeySchema.safeParse(body);
  if (!parsed.success) return respond(request, { error: parsed.error.issues[0]?.message ?? 'Invalid request data' }, 400);
  try {
    const id = (await params).id;
    const key = await updateVoiceKey(user.id, id, parsed.data);
    // A new key lists other models: its company is asked again on the next read
    if (parsed.data.apiKey !== undefined) forgetDiscovery(id);
    return respond(request, { key });
  } catch (error) {
    if (error instanceof VoiceKeyRefused) return respond(request, { error: error.message }, error.status);
    console.error('[VoiceKeys] Could not change the key:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/me/voice-keys/[id]', '[VoiceKeys] Could not change the key', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * DELETE /api/me/voice-keys/:id - takes the caller's key away, with every lend of it. Bots whose voice named it carry on in text.
 */
export async function DELETE(request: NextRequest, { params }: Context) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  try {
    await deleteVoiceKey(user.id, (await params).id);
    return respond(request, { status: 'removed' });
  } catch (error) {
    if (error instanceof VoiceKeyRefused) return respond(request, { error: error.message }, error.status);
    console.error('[VoiceKeys] Could not remove the key:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/me/voice-keys/[id]', '[VoiceKeys] Could not remove the key', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}
