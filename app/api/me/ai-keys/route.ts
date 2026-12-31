import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { listAiKeys } from '@/lib/ai-keys';
import { MAX_AI_KEYS } from '@/lib/ai-key-kinds';
import { KEY_CHARACTERS, KEY_LOOKS_WRONG, allowKeyAttempt, keyTarget, loadModels, modelCaps, probeChat, refusedTinyRequest, type ProbeFailure, NORMAL_REPLY_TOKENS } from '@/lib/ai-key-models';
import { noteAnswered } from '@/lib/ai-key-answered';
import { canCallTools, noToolsWords, toolModels } from '@/lib/ai-key-model-list';
import { encryptApiKey } from '@/lib/encryption';
import { meOriginAllowed, meRespond } from '@/lib/me-route';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/** The shortest key whose last four characters are kept to recognise it by. */
const MIN_KEY_FOR_LAST4 = 12;

const respond = (request: NextRequest, body: unknown, status = 200) => meRespond(request, body, status, 'GET, POST, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return respond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403);
}

/** GET /api/me/ai-keys - the caller's own AI keys (#374), with what each spent this month. Never returns a key. */
export async function GET(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  try {
    return respond(request, { keys: await listAiKeys(user.id) });
  } catch (error) {
    console.error('[AiKeys] List failed:', error);
    reportFailure('api/me/ai-keys', '[AiKeys] List failed', error);
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

/** How many of a provider's listed models Add key tries for its one tiny reply before it says why none answered. */
const CHECK_TRIES = 4;
/**
 * Each try can wait out its whole timeout when a model hangs: once this long has gone by, no further model is started, so
 * Add key answers well before a gateway gives up on the request.
 */
const CHECK_BUDGET_MS = 45_000;

/**
 * POST /api/me/ai-keys { kind, address?, region?, apiKey?, model?, name? } - add a key for the caller. The provider is asked
 * for its models first, then for one tiny reply, so a key that doesn't answer is never saved (some providers list their
 * models to anyone, so the list alone can't prove a key). The key is stored encrypted and never sent back.
 *
 * No model is picked when adding a key (#575): each bot picks its own. The key keeps a check model for that reply and the
 * health check: the provider's suggested model when it lists it, else the first listed one that answers. A provider with
 * no model list has its model typed (`model`), which is then its check model and its one model.
 */
export async function POST(request: NextRequest) {
  if (!meOriginAllowed(request)) return respond(request, { error: 'Origin not allowed' }, 403);
  const user = await getSessionUser(request);
  if (!user) return respond(request, { error: 'Unauthorized' }, 401);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return respond(request, { error: 'Invalid JSON body' }, 400);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return respond(request, { error: 'Expected an object' }, 400);
  const input = body as { kind?: unknown; address?: unknown; region?: unknown; apiKey?: unknown; model?: unknown; name?: unknown };

  const resolved = keyTarget(input);
  if (!resolved.ok) return respond(request, { error: resolved.message }, 400);
  const { info, endpoint, region } = resolved.target;

  const typedModel = typeof input.model === 'string' ? input.model.trim() : '';
  if (typedModel.length > 255) return respond(request, { error: 'That model name is too long.' }, 400);
  const typedName = typeof input.name === 'string' ? input.name.trim() : '';
  if (typedName.length > 60) return respond(request, { error: 'Keep the name under 60 characters.' }, 400);
  const name = typedName || `My ${info.label}`;
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (apiKey && !KEY_CHARACTERS.test(apiKey)) return respond(request, { error: KEY_LOOKS_WRONG }, 400);

  if (!allowKeyAttempt(user.id)) return respond(request, { error: 'Too many tries. Wait a minute and try again.' }, 429);
  try {
    if ((await prisma.botsAiProvider.count({ where: { ownerId: user.id } })) >= MAX_AI_KEYS) {
      return respond(request, { error: `You can have up to ${MAX_AI_KEYS} keys. Revoke one you don’t use.` }, 400);
    }
    const checked = await loadModels(input);
    // A provider with no model list: the person typed the model, so nothing says it exists but the chat reply below
    const noList = !checked.ok && checked.noList === true;
    if (!checked.ok && !noList) return respond(request, { error: checked.message }, 400);
    if (noList && !typedModel) return respond(request, { error: `${info.label} doesn’t share a list of its models. Type the model name.` }, 400);
    if (checked.ok && checked.models.length === 0) return respond(request, { error: `${info.label} lists no models for this key.` }, 400);
    // An older page still sends the model it picked: it must be on the list, as before
    if (checked.ok && typedModel && !checked.models.includes(typedModel)) {
      return respond(request, { error: 'That model isn’t on the list. Load models again and pick one.' }, 400);
    }
    // Every bot reply offers tools, so a model the provider says calls none would never reply: it is never kept (#706)
    if (checked.ok && typedModel && !canCallTools(checked.facts[typedModel])) return respond(request, { error: noToolsWords(typedModel) }, 400);
    if (checked.ok && !typedModel && toolModels(checked.models, checked.facts).models.length === 0) {
      return respond(request, { error: `None of ${info.label}’s models can use tools, which Bricks need.` }, 400);
    }
    const candidates = !checked.ok
      ? [typedModel]
      : typedModel
        ? [typedModel]
        : checkCandidates(checked.models, checked.facts, info.suggestedModel);
    let model: string | null = null;
    let refused: string | null = null;
    let refusedForCredit = false;
    let sawBusy = false;
    // A model that refuses only this tiny request (a reasoning model that wants a bigger cap, say) is not a wrong key or
    // model, the same as the health check lets it pass. A model with no list behind it (the provider has none) is kept only
    // on a real reply. A model picked from the list is kept only when none of the others gives a real reply: a model that
    // doesn't chat at all (an embedding model whose name says nothing) can answer the same way. On a key out of credit for another model, or
    // when another said busy, it proves nothing, so the person is told about the credit or to try again instead.
    let refusedRequest: string | null = null;
    // A model that answers without the tool but refuses it takes no tools, so bots could never reply with it
    let noTools: string | null = null;
    const started = Date.now();
    for (const [index, candidate] of candidates.entries()) {
      // The first model gets the provider's whole wait (a server on your own computer may be loading it); the rest share
      // what is left of the time budget, so the page always gets an answer
      const left = CHECK_BUDGET_MS - (Date.now() - started);
      if (index > 0 && left <= 0) break;
      // The model becomes the model of every bot with none of its own, and bots always offer tools, so it is asked with a
      // tool, as a bot asks (#575); a typed model too, since a bot on it would offer them the same (#706)
      const target = { kind: info.kind, address: input.address, region, apiKey, model: candidate, ...(noList ? { noList } : {}) };
      // One clock for the model: its chat request and the Responses request that may follow it share the wait given to it, so the search budget holds for them together
      const chat = await probeChat({ ...target, withTool: true, startedAt: Date.now(), ...(index > 0 ? { timeoutMs: left } : {}) });
      if (chat.ok) {
        model = candidate;
        break;
      }
      // A later try that ran out of the time budget was cut off here, not refused by the provider: it says nothing about
      // the key, so the search just ends there, keeping a model that only refused the tiny request and the reason given before
      if (index > 0 && chat.reason === 'unreachable' && Date.now() - started >= CHECK_BUDGET_MS) break;
      let failure = chat;
      if (refusedTinyRequest(chat)) {
        // The refusal can be about the tool (Ollama says a model "does not support tools"): the same tiny request without it
        // tells the two apart, and only a model that refuses both ways is the one that wants a bigger cap
        const plainLeft = CHECK_BUDGET_MS - (Date.now() - started);
        const plain = plainLeft > 0 ? await probeChat({ ...target, timeoutMs: plainLeft }) : null;
        if (plain?.ok) {
          noTools ??= candidate;
          continue;
        }
        // No time left to ask again: nothing says whether it refused the tool or the tiny request, so it is not kept, and
        // the search ends there as it does for any try cut off by the time budget
        if (!plain || (plain.reason === 'unreachable' && Date.now() - started >= CHECK_BUDGET_MS)) break;
        // Refused both ways: the model that wants a bigger cap. With no list behind it, nothing says the model is there.
        if (plain.reason === 'request' && !noList) {
          refusedRequest ??= candidate;
          continue;
        }
        // Any other answer without the tool (out of credit, busy, the key refused) is read like any failed model
        failure = plain;
      }
      // Out of credit is said ahead of a later model's words, as it is what the person can fix; then busy (try again)
      if (failure.reason === 'credit') {
        if (!refusedForCredit) refused = failure.message;
        refusedForCredit = true;
      } else if (failure.reason === 'busy') {
        if (!refusedForCredit && !sawBusy) refused = failure.message;
        sawBusy = true;
      } else if (!refusedForCredit && !sawBusy) refused = failure.message;
      if (!tryNextModel(failure)) {
        // The key or the provider failed, not this model: one that only refused the tiny request earlier proves nothing now
        refusedRequest = null;
        break;
      }
    }
    // A model that answered without the tool is a real reply: one that only refused the tiny request is then not kept
    if (!refusedForCredit && !sawBusy && !noTools) model ??= refusedRequest;
    const toolWords = noTools && !refusedForCredit && !sawBusy ? `${info.label} answered, but ${noTools} can’t use tools, which Bricks need.` : null;
    if (!model) return respond(request, { error: toolWords ?? refused ?? 'That didn’t work. Try again.' }, 400);
    // A model kept although it refused the tiny request is asked once more at a normal size. The key is saved either way, and
    // it is marked tested only when a real reply came back.
    let answered = true;
    if (model === refusedRequest) {
      const left = CHECK_BUDGET_MS - (Date.now() - started);
      answered = left > 0 && (await probeChat({ kind: info.kind, address: input.address, region, apiKey, model, withTool: true, maxTokens: NORMAL_REPLY_TOKENS, startedAt: Date.now(), timeoutMs: left })).ok;
    }
    // What the provider said about the check model, from the list it just gave (never from the request)
    const caps = checked.ok ? modelCaps(checked.facts, model) : {};
    const row = await prisma.botsAiProvider.create({
      data: {
        providerId: `key-${randomUUID()}`,
        name,
        type: info.providerType,
        enabled: true,
        endpoint,
        apiKeyEncrypted: apiKey ? encryptApiKey(apiKey) : null,
        // Only a long key keeps its last four in plain text: for a short one (an own server's "1234"), four is most of the key
        apiKeyLast4: apiKey.length >= MIN_KEY_FOR_LAST4 ? apiKey.slice(-4) : null,
        model,
        temperature: 0.7,
        maxTokens: NORMAL_REPLY_TOKENS,
        supportsStreaming: true,
        // The provider's word on images when it gave one; otherwise left to the bot server's own guess from the name
        supportsVision: caps.vision ?? null,
        // How many models it has is shown on the key card (#575); a provider with no list has only the typed one
        settings: { kind: info.kind, ...(region ? { region } : {}), ...(Object.keys(caps).length > 0 ? { caps } : {}), ...(checked.ok ? { modelCount: checked.models.length, modelIds: [...checked.models].sort() } : {}) },
        tested: answered,
        testedAt: answered ? new Date() : null,
        ownerId: user.id,
      },
      select: { providerId: true, endpoint: true, apiKeyEncrypted: true, settings: true },
    });
    // The reply that let the key in is the first this model is known to have given
    if (answered) await noteAnswered(row, model);
    return respond(request, { id: row.providerId }, 201);
  } catch (error) {
    if (error instanceof Error && error.message.includes('ENCRYPTION_KEY')) {
      console.error('[AiKeys] ENCRYPTION_KEY is not set; no key can be saved');
      reportFailure('api/me/ai-keys', '[AiKeys] ENCRYPTION_KEY is not set; no key can be saved', error);
      return respond(request, { error: 'Keys can’t be saved on this server yet. Tell the Universe team.' }, 500);
    }
    console.error('[AiKeys] Add failed:', error instanceof Error ? error.message : 'unknown');
    return respond(request, { error: 'Internal server error' }, 500);
  }
}

/**
 * The models Add key tries for its one tiny reply: the provider's suggested model when listed, then models the provider says
 * call tools (a model that calls tools chats; a list sorted by name can start with ones that don't), then the rest, the first
 * few of those, and a free model when the list has one (OpenRouter's ":free" models answer a key with no credit). Bots with no
 * model of their own reply with the check model and always offer tools, so a model the provider says calls none is left
 * out (#706).
 */
function checkCandidates(all: string[], facts: Record<string, { tools?: boolean }>, suggested: string | undefined): string[] {
  const listed = toolModels(all, facts).models;
  const first = suggested && listed.includes(suggested) ? [suggested] : [];
  const rest = listed.filter((id) => id !== suggested);
  const chats = rest.filter((id) => facts[id]?.tools === true);
  const candidates = [...first, ...chats, ...rest.filter((id) => facts[id]?.tools !== true)].slice(0, CHECK_TRIES);
  const free = listed.find((id) => id.endsWith(':free'));
  return free && !candidates.includes(free) ? [...candidates, free] : candidates;
}

/**
 * Whether another listed model may still answer after this one failed. A key refused outright (401) would be refused for
 * every model, and a provider that didn't answer at all would wait the whole timeout each try. A model that is gone, out of
 * this key's credit (a free one may still run), or answered with its own error says nothing about the next, and neither
 * does a 403 or a busy answer: OpenAI and Gemini give those per model (an organization not verified for it, no quota on it).
 */
function tryNextModel(chat: { reason: ProbeFailure; status?: number; viaResponses?: boolean }): boolean {
  if (chat.reason === 'gone' || chat.reason === 'other' || chat.reason === 'credit' || chat.reason === 'busy') return true;
  // The Responses route failing with no answer at all is that model's route, not the provider's (the chat route had answered); a plain chat transport failure still stops the search
  if (chat.viaResponses && chat.reason === 'unreachable') return true;
  if (chat.reason === 'rejected') return chat.status === 403;
  return chat.reason === 'unreachable' && chat.status !== undefined;
}
