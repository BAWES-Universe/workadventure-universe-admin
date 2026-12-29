import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { allowKeyAttempt } from '@/lib/ai-key-models';
import { listModelsForSavedKey } from '@/lib/ai-key-edit';
import { modelHealthOfKey } from '@/lib/ai-key-model-health';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, POST, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/** GET /api/me/ai-keys/:id/models - every model on a key you own, by name: whether it is refused and when it last answered. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  const { id } = await params;
  try {
    const models = await modelHealthOfKey(user.id, id);
    return models ? respond(request, { models }) : respond(request, { error: 'Key not found' }, 404);
  } catch (error) {
    console.error('[AiKeys] Listing a key’s models failed:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/me/ai-keys/[id]/models', '[AiKeys] Listing a key’s models failed', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * POST /api/me/ai-keys/:id/models { address? } - the models a key you own can use, asked of its provider with the saved
 * key (which is never shown), at its saved address or a new one you are trying (#374). Nothing is saved. Only its owner
 * can; anyone else, and a server provider, gets "not found".
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  const { id } = await params;
  const body: unknown = await request.json().catch(() => ({}));
  const address = typeof body === 'object' && body !== null ? (body as { address?: unknown }).address : undefined;
  if (!allowKeyAttempt(user.id)) return respond(request, { ok: false, message: 'Too many tries. Wait a minute and try again.' }, 429);
  try {
    const result = await listModelsForSavedKey(user.id, id, { address });
    if (result.ok) return respond(request, { ok: true, models: result.models, facts: result.facts, ...(result.notWorking ? { notWorking: result.notWorking } : {}) });
    if (result.status === 404) return respond(request, { error: result.message }, 404);
    return respond(request, { ok: false, message: result.message, ...(result.noList ? { noList: true } : {}) });
  } catch (error) {
    console.error('[AiKeys] Load models for a saved key failed:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/me/ai-keys/[id]/models', '[AiKeys] Load models for a saved key failed', error);
    return respond(request, { ok: false, message: 'Something went wrong on our side. Try again.' }, 500);
  }
}
