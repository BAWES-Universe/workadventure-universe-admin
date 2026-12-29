import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId, keyTarget, modelCaps, probeChat, probeModels, refusedTinyRequest, NORMAL_REPLY_TOKENS, type ModelFactsById } from '@/lib/ai-key-models';
import { markWorking } from '@/lib/ai-key-health';
import { modelNoticePrefix, tellStillMarked } from '@/lib/ai-key-model-marks';
import { clearNotices } from '@/lib/notices';
import { clearBricksRefusals } from '@/lib/ai-key-refusals';
import { canCallTools, forgetKeyModels, isRefusedModel, keyModels, lendModels, noToolsWords, slimFacts, toolModels, refusedModels } from '@/lib/ai-key-model-list';
import { noteAnswered } from '@/lib/ai-key-answered';
import { reportFailure } from '@/lib/report-failure';

/** The most the second, normal-sized ask of a saved key may take, so the person's save is not left waiting on it. */
const SECOND_ASK_MS = 20_000;

/**
 * Changing where a saved key points, or which model it uses (#374). The row stays the same row, so its lends and the
 * bots on it stay (a bot still on the old model moves to the new one with it): a free cloudflared tunnel gets a new address every time it restarts, and revoking the key
 * to add it again would have lost them. Nothing is saved until the new address answers the model list with the saved
 * key, the model is on it, and one tiny chat reply from that model comes back.
 */
export interface KeyEditInput {
  address?: unknown;
  model?: unknown;
}

export type KeyEditResult =
  | { ok: true; model: string; endpoint: string }
  | { ok: false; status: 400 | 404 | 409 | 500; message: string; code?: 'model-missing' };

const KEY_SELECT = {
  providerId: true,
  name: true,
  ownerId: true,
  endpoint: true,
  apiKeyEncrypted: true,
  settings: true,
  model: true,
  downSince: true,
  ifDown: true,
  healthCheckedAt: true,
} as const;

/**
 * Only a key for a server on your own computer can be pointed at another address (a tunnel changes address on restart).
 * A hosted key, NVIDIA NIM included, stays with its provider: it is never sent to an address typed later, where it
 * could never be seen again to be checked.
 */
function canMoveAddress(info: { group: string }): boolean {
  return info.group === 'own-computer';
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The address to try: the one typed, or the one saved. A hosted kind with a fixed address takes none. */
function addressToTry(typed: unknown, saved: string | null): string | undefined {
  return typeof typed === 'string' && typed.trim() ? typed : (saved ?? undefined);
}

async function loadOwnKey(ownerId: string, id: string) {
  return prisma.botsAiProvider.findFirst({ where: { providerId: id, ownerId }, select: KEY_SELECT });
}

type OwnKey = NonNullable<Awaited<ReturnType<typeof loadOwnKey>>>;

function savedApiKey(key: OwnKey): string | undefined {
  return key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
}

/**
 * The models a saved key's provider lists, with the saved key, at the saved address or a new one the person is trying. Only
 * the ones that can call tools are offered: every bot reply offers them, so a model the provider says calls none never
 * replies (#706).
 */
export async function listModelsForSavedKey(
  ownerId: string,
  id: string,
  input: { address?: unknown },
): Promise<{ ok: true; models: string[]; facts: ModelFactsById; notWorking?: string[] } | { ok: false; status: 400 | 404 | 500; message: string; noList?: true }> {
  const key = await loadOwnKey(ownerId, id);
  if (!key) return { ok: false, status: 404, message: 'Key not found' };
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return { ok: false, status: 400, message: 'This key’s type is not known.' };
  if (typeof input.address === 'string' && input.address.trim() && !canMoveAddress(info)) {
    return { ok: false, status: 400, message: `${info.label} can’t be moved to another address.` };
  }
  // At the saved address the key's list is asked again and kept, which also keeps its model facts and count up to date (#575)
  if (!(typeof input.address === 'string' && input.address.trim())) {
    const kept = await keyModels(key, { fresh: true });
    if (!kept.ok) return { ok: false, status: 400, message: kept.message };
    if (!kept.listed) return { ok: false, status: 400, message: `${info.label} doesn’t share a list of its models. Type the model name.`, noList: true };
    const listed = withTools(kept, info.label);
    // Which of them the provider refuses on this key: marked, so a lend is not made on one that doesn't work without saying so
    const notWorking = listed.ok ? listed.models.filter((model) => isRefusedModel(key.settings, model)) : [];
    return listed.ok && notWorking.length > 0 ? { ...listed, notWorking } : listed;
  }
  const result = await probeModels({ kind: info.kind, address: addressToTry(input.address, key.endpoint), apiKey: savedApiKey(key) });
  return result.ok ? withTools(result, info.label) : { ok: false, status: 400, message: result.message, ...(result.noList ? { noList: true as const } : {}) };
}

function withTools(list: { models: string[]; facts: ModelFactsById }, label: string): { ok: true; models: string[]; facts: ModelFactsById } | { ok: false; status: 400; message: string } {
  const kept = toolModels(list.models, list.facts);
  if (kept.models.length === 0 && list.models.length > 0) return { ok: false, status: 400, message: `None of ${label}’s models here can use tools, which Bricks need.` };
  return { ok: true, ...kept };
}

/** What a key's settings remember about single models (lib/ai-key-model-marks.ts, lib/ai-key-health.ts). */
const MODEL_MEMORY = ['refusedModels', 'tripped', 'failedOn'] as const;
/** Remembered of the key's models as one value each: gone with a new address, else kept as the row has it. */
const KEY_MEMORY = ['standIn', 'lostSight', 'answered'] as const;

export async function editSavedKey(ownerId: string, id: string, input: KeyEditInput): Promise<KeyEditResult> {
  const key = await loadOwnKey(ownerId, id);
  if (!key) return { ok: false, status: 404, message: 'Key not found' };
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return { ok: false, status: 400, message: 'This key’s type is not known.' };

  const typedAddress = typeof input.address === 'string' && input.address.trim() ? input.address : null;
  if (typedAddress && !canMoveAddress(info)) return { ok: false, status: 400, message: `${info.label} can’t be moved to another address.` };
  const typedModel = typeof input.model === 'string' ? input.model.trim() : null;
  if (typedModel !== null && (!typedModel || typedModel.length > 255)) return { ok: false, status: 400, message: 'Pick a model first.' };
  if (!typedAddress && typedModel === null) return { ok: false, status: 400, message: 'Nothing to change.' };

  const address = addressToTry(typedAddress, key.endpoint);
  const target = keyTarget({ kind: info.kind, address });
  if (!target.ok) return { ok: false, status: 400, message: target.message };
  const apiKey = savedApiKey(key);
  // The marks as they were before anything was asked: a reply below takes off only the mark that was there then
  const seen = refusedModels(key.settings);
  // The model picked was refused again while this change was being checked: that is newer word than the reply got here
  let refusedSince = false;

  const probed = await probeModels({ kind: info.kind, address, apiKey });
  if (!probed.ok && !probed.noList) return { ok: false, status: 400, message: probed.message };
  // A provider with no model list: nothing is on a list, so the chat reply below is the only check
  const models = probed.ok ? probed : { models: [] as string[], facts: {} as ModelFactsById };
  const model = typedModel === null ? key.model : cleanModelId(typedModel, info.kind);
  if (!model) return { ok: false, status: 400, message: 'Pick a model first.' };
  // A model just picked must be on the list. The saved one may be an alias the list misses; the chat reply below decides.
  if (probed.ok && typedModel !== null && !models.models.includes(model)) {
    return { ok: false, status: 400, message: 'That model isn’t on the list. Load models again and pick one.' };
  }
  // A model just picked becomes the model of bots on the key, and bots always offer tools (#706): one the provider says
  // calls none is refused, and it is asked with a tool, as a bot asks
  const picked = typedModel !== null;
  if (picked && !canCallTools(models.facts[model])) return { ok: false, status: 400, message: noToolsWords(model) };
  const chat = await probeChat({ kind: info.kind, address, apiKey, model, ...(probed.ok ? {} : { noList: true }), ...(picked ? { withTool: true } : {}) });
  // Refused with the tool: the same tiny request without it tells a model that calls no tools from one that wants a bigger cap
  if (picked && !chat.ok && refusedTinyRequest(chat)) {
    const plain = await probeChat({ kind: info.kind, address, apiKey, model, ...(probed.ok ? {} : { noList: true }) });
    if (plain.ok) return { ok: false, status: 400, message: noToolsWords(model) };
    // The plain request fails for a reason of its own (a bad key, a model that is gone): that is the answer, not a refused tiny request
    if (plain.reason !== 'request') return { ok: false, status: 400, message: plain.message };
  }
  if (!chat.ok) {
    // The new address can't give the saved model (not on its list, or it says it has none): the person picks one it has
    // in the same step, instead of being stuck with a model that was only on the old address.
    const missing = typedAddress && typedModel === null && (chat.reason === 'gone' || ((chat.reason === 'other' || chat.reason === 'request') && !models.models.includes(model)));
    // The model is there and the provider only refused this tiny request (a reasoning model that wants a bigger cap, say):
    // nothing is wrong with the key or the model, so the change is saved, the same as the health check lets it pass
    // A model with no list behind it (the provider has none) is saved only on a real reply
    if (!refusedTinyRequest(chat) || missing || !probed.ok) {
      return { ok: false, status: 400, message: missing ? `That address doesn’t have ${model}. Pick a model it has.` : chat.message, ...(missing ? { code: 'model-missing' as const } : {}) };
    }
  }

  // Saved although the tiny request was refused: asked once more at a normal size, and marked tested only on a real reply
  const again = chat.ok ? chat : await probeChat({ kind: info.kind, address, apiKey, model, withTool: true, maxTokens: NORMAL_REPLY_TOKENS, startedAt: Date.now(), timeoutMs: SECOND_ASK_MS });
  const answered = again.ok;

  // What the provider says about the model now in use. A saved model the list misses keeps what it had.
  const onList = models.models.includes(model);
  const caps = modelCaps(models.facts, model);
  const settings = { ...(isRecord(key.settings) ? key.settings : {}) };
  // Whether this save moves the key to an address it is not on, said once its row is held
  let newAddress = false;
  if (onList) {
    if (Object.keys(caps).length > 0) settings.caps = caps;
    else delete settings.caps;
  }
  // The list just read is this address's: the card's model count and each model's facts are its own, not the old address's
  if (probed.ok) {
    settings.modelFacts = slimFacts(models.facts);
    settings.modelCount = models.models.length;
    settings.modelIds = [...models.models].sort();
  }

  // Same row, same id: lends and the bots running on it stay. The checks took a while: when only the address changed, a
  // check model swapped meanwhile (the old one went, #575) is never put back.
  // Bots on the key were given its model when each bot got a model of its own (#575), so a bot still on the old model moves
  // to the new one in the same save, as Change model always did; a bot given another model on purpose keeps it, and so does
  // a bot in a universe whose lend doesn't allow the new model.
  // Any Change model reads the key's model again under the lock, even one that types the model the key had when it was
  // opened: another tab may have changed it while this one was checked, and its bots come back with the key.
  const movesBots = typedModel !== null;
  const count = await prisma.$transaction(async (tx) => {
    // Another Change model may have saved while this one was checked: bots it moved are on its model, so they move too. The
    // row is locked first, so a save at the same moment waits for this one and then reads the model it saved.
    await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${id} AND "owner_id" = ${ownerId} FOR UPDATE`;
    const before = await tx.botsAiProvider.findFirst({ where: { providerId: id, ownerId }, select: { model: true, endpoint: true } });
    // A change of model alone was checked at the address the key had: another edit that moved it since is not undone
    if (before && typedAddress === null && before.endpoint !== key.endpoint) return 0;
    // At a new address the key starts over: what was refused was refused at the old one. A change of model alone leaves what is
    // known of the other models as it is, and takes off only what was kept about the one that has just been asked. Another edit
    // that saved this same address since the key was read has its marks, made there, kept
    newAddress = typedAddress !== null && before?.endpoint !== target.target.endpoint;
    if (newAddress) {
      for (const field of [...MODEL_MEMORY, ...KEY_MEMORY]) delete settings[field];
      // Nor are the old address's model names the new one's, where it shares no list
      if (!probed.ok) delete settings.modelIds;
    }
    // What the row remembers of single models is read under its lock: a mark made while this change was checked is kept
    else {
      const row = await tx.botsAiProvider.findFirst({ where: { providerId: id, ownerId }, select: { settings: true } });
      const now = isRecord(row?.settings) ? row.settings : {};
      const mark = refusedModels(now)[model];
      refusedSince = mark !== undefined && mark !== seen[model];
      for (const field of MODEL_MEMORY) {
        const kept = isRecord(now[field]) ? { ...now[field] } : {};
        // What is known against the model goes only once it has replied: a save with no reply is no proof it works
        if (answered && !refusedSince) delete kept[model];
        if (Object.keys(kept).length > 0) settings[field] = kept;
        else delete settings[field];
      }
      for (const field of KEY_MEMORY) {
        if (now[field] === undefined) delete settings[field];
        else settings[field] = now[field];
      }
      // The owner picked another model: where pictures go is their choice again
      if (typedModel !== null && before?.model !== model) delete settings.lostSight;
      // The model picked is still marked (it gave no reply): the one the key had until now stands in for it, so Bricks keep replying
      if (before?.model && before.model !== model && isRefusedModel(settings, model) && !isRefusedModel(settings, before.model)) settings.standIn = before.model;
    }
    const saved = await tx.botsAiProvider.updateMany({
      where: { providerId: id, ownerId, ...(typedModel === null ? { model: key.model } : {}) },
      data: {
        endpoint: target.target.endpoint,
        model,
        tested: answered,
        testedAt: answered ? new Date() : null,
        healthCheckedAt: new Date(),
        // The edited key starts its run of refused replies again
        refusedInARow: 0,
        checkClaim: null,
        settings: settings as Prisma.InputJsonValue,
        ...(onList ? { supportsVision: caps.vision ?? null } : {}),
      },
    });
    // A new address, or a key saved without a reply to show for it, is a new choice for every bot on it: what a reply sent before reports
    // no longer counts for it
    if (saved.count > 0 && before && (before.endpoint !== target.target.endpoint || !answered)) await tx.bot.updateMany({ where: { aiProviderRef: id }, data: { aiAssignmentRev: { increment: 1 } } });
    // Only the model the key has now, read under the lock: one it had when this edit was opened may have been left since,
    // and a bot put on it on purpose afterwards keeps it
    const from = movesBots && before?.model && before.model !== model ? before.model : null;
    if (saved.count > 0 && from) {
      const lends = await tx.aiKeyLend.findMany({ where: { providerId: id }, select: { universeId: true, models: true } });
      const closed = lends.filter((lend) => !(lendModels(lend.models)?.includes(model) ?? true)).map((lend) => lend.universeId);
      // A Brick (game #1992) stands in no universe, so no lend closes a model to it: it follows its owner's key
      const where = {
        aiProviderRef: id,
        aiModel: from,
        ...(closed.length > 0 ? { OR: [{ roomId: null }, { NOT: { room: { world: { universeId: { in: closed } } } } }] } : {}),
      };
      // The key is locked, so the bots found are the bots moved. Their run of refusals was on the model they leave: the new one starts clean, in the same step
      // That is the Bricks on the old model and the Bricks with no model of their own, which follow the key's model and so change with it (CodeRabbit)
      const moving = await tx.bot.findMany({ where: { aiProviderRef: id, roomId: null, OR: [{ aiModel: from }, { aiModel: null }] }, select: { id: true } });
      await tx.bot.updateMany({ where, data: { aiModel: model } });
      const moved = moving.map((brick) => brick.id);
      // Their choice has a new number: a report of a reply sent before this save is not the new choice's (including those that follow the key's model)
      await tx.bot.updateMany({ where: { id: { in: moved } }, data: { aiAssignmentRev: { increment: 1 } } });
      // This key's own row only, which this transaction already holds. A Brick's run is only ever on the key it runs on (a report names its key, and
      // a move to another key clears every key's run in its own save), so nothing is swept on other keys afterwards: such a sweep could take out a
      // refusal the Brick's NEW key recorded between the two steps
      await clearBricksRefusals(moved, tx, { onlyKey: id });
    }
    return saved.count;
  });
  if (count === 0) return { ok: false, status: 409, message: 'This key changed while it was checked. Open Edit again.' };
  // A new address can list other models: the list kept for the old one is asked again next time
  forgetKeyModels(id);
  if (answered) await noteAnswered({ providerId: id, endpoint: target.target.endpoint, apiKeyEncrypted: key.apiKeyEncrypted, settings }, model);
  // Where a mark went, its notice goes too
  try {
    if (newAddress || (answered && !refusedSince)) await clearNotices(ownerId, 'ai-key-down', newAddress ? modelNoticePrefix(id) : modelNoticePrefix(id, model));
    // A model refused again since this change was saved keeps its notice
    const row = await prisma.botsAiProvider.findUnique({ where: { providerId: id }, select: { providerId: true, name: true, ownerId: true, endpoint: true, apiKeyEncrypted: true, settings: true } });
    for (const marked of row ? Object.keys(refusedModels(row.settings)) : []) {
      if (newAddress || marked === model) await tellStillMarked(row!, marked);
    }
  } catch (error) {
    console.error('[AiKeys] Could not clear the model notices:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-edit', '[AiKeys] Could not clear the model notices', error);
  }
  // Only a real reply brings a Down key back. A refused request, a busy provider or no answer proves nothing: the next check decides.
  if (key.downSince && again.ok) await markWorking({ providerId: key.providerId, ownerId });
  return { ok: true, model, endpoint: target.target.endpoint };
}
