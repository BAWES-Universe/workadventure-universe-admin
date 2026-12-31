import { resolveVisionSupport } from '@/lib/vision-models';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId, probeModels, type ModelFacts, type ModelFactsById } from '@/lib/ai-key-models';
import { reportFailure } from '@/lib/report-failure';

/**
 * Which models a person's key can run, and which of them a bot may use (#575). One key gives a bot any of its provider's
 * models: the bot keeps its own pick (`Bot.aiModel`), and a lend can allow only some of them (`AiKeyLend.models`, null =
 * all). The key's own `model` is now only its check model, which the health check asks for a tiny reply.
 *
 * The provider's list is asked with the saved key and kept here for a few minutes, so a bot page and a save in a row don't
 * call out twice. A provider with no model list (the model was typed when the key was added) has that one model. What the
 * provider says about each model (Tools, Vision, how much it reads) is kept on the key too (`settings.modelFacts`), so a bot's reply never
 * waits for the list to say whether its model sees images.
 */

export const MODEL_LIST_TTL_MS = 10 * 60_000;
/** A list that couldn't be loaded is not asked for again this soon, so a provider that doesn't answer holds up no page. */
export const MODEL_LIST_FAILED_TTL_MS = 60_000;

export interface KeyForModels {
  providerId: string;
  endpoint: string | null;
  apiKeyEncrypted: string | null;
  settings: unknown;
  model: string | null;
}

/** `listed` is false for a provider with no model list: then the key's one model is all there is. */
export type KeyModelList = { ok: true; models: string[]; facts: ModelFactsById; listed: boolean } | { ok: false; message: string };

const cache = new Map<string, { at: number; list: KeyModelList }>();
const asking = new Map<string, Promise<KeyModelList>>();

/** The same key at the same address with the same check model; a moved address is asked again. */
const cacheKey = (key: KeyForModels) => `${key.providerId}|${key.endpoint ?? ''}|${key.model ?? ''}`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Forgets every list kept for this key (its address or check model changed, or it was revoked). */
export function forgetKeyModels(providerId: string): void {
  for (const entry of cache.keys()) if (entry.startsWith(`${providerId}|`)) cache.delete(entry);
}

/**
 * The models this key's provider has now, from the list kept for a few minutes or asked for again (`fresh`: always asked).
 * Every caller's `key` then holds what the list said about each model, also one that joined a request already running.
 */
export async function keyModels(key: KeyForModels, options: { fresh?: boolean; now?: number } = {}): Promise<KeyModelList> {
  const list = await sharedModels(key, options);
  if (list.ok && list.listed) key.settings = { ...(isRecord(key.settings) ? key.settings : {}), modelFacts: slimFacts(list.facts), modelCount: list.models.length, modelIds: [...list.models].sort() };
  return list;
}

async function sharedModels(key: KeyForModels, options: { fresh?: boolean; now?: number }): Promise<KeyModelList> {
  const id = cacheKey(key);
  const now = options.now ?? Date.now();
  const kept = cache.get(id);
  if (!options.fresh && kept && now - kept.at < (kept.list.ok ? MODEL_LIST_TTL_MS : MODEL_LIST_FAILED_TTL_MS)) return kept.list;
  const running = asking.get(id);
  if (running) return running;
  const asked = askProvider(key)
    .then(async (list) => {
      const at = Date.now();
      // Lists past their time are dropped as new ones come in, so keys nobody asks about any more don't stay in memory
      for (const [entry, value] of cache) if (at - value.at >= MODEL_LIST_TTL_MS) cache.delete(entry);
      // A failed ask never hides a list still in its time: pages keep showing that one
      const held = cache.get(id);
      if (list.ok || !held?.list.ok) cache.set(id, { at, list });
      if (list.ok && list.listed) await rememberFacts(key, list.facts, list.models);
      return list;
    })
    .finally(() => asking.delete(id));
  asking.set(id, asked);
  return asked;
}

async function askProvider(key: KeyForModels): Promise<KeyModelList> {
  const info = kindInfo(isRecord(key.settings) ? key.settings.kind : undefined);
  if (!info) return { ok: false, message: 'This key’s type is not known.' };
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return { ok: false, message: 'The saved key can’t be read. Add it again.' };
  }
  // The saved endpoint already holds the region, the same as the health check asks it
  const result = await probeModels({ kind: info.kind, address: key.endpoint ?? undefined, apiKey });
  if (result.ok) return { ok: true, models: result.models, facts: result.facts, listed: true };
  if (result.noList) return { ok: true, models: key.model ? [key.model] : [], facts: {}, listed: false };
  return { ok: false, message: result.message };
}

/** The facts about one model that are well-formed (Tools, Vision, how much it reads); one the provider left out stays unknown. */
export function cleanFacts(fact: unknown): ModelFacts {
  if (!isRecord(fact)) return {};
  return {
    ...(typeof fact.tools === 'boolean' ? { tools: fact.tools } : {}),
    ...(typeof fact.vision === 'boolean' ? { vision: fact.vision } : {}),
    ...(typeof fact.context === 'number' && Number.isFinite(fact.context) && fact.context > 0 ? { context: fact.context } : {}),
    ...(typeof fact.output === 'number' && Number.isFinite(fact.output) && fact.output > 0 ? { output: fact.output } : {}),
  };
}

export function slimFacts(facts: ModelFactsById): Record<string, ModelFacts> {
  const slim: Record<string, ModelFacts> = {};
  for (const [model, fact] of Object.entries(facts)) {
    const kept = cleanFacts(fact);
    if (Object.keys(kept).length > 0) slim[model] = kept;
  }
  return slim;
}

/** Whether two saved values hold the same thing, whatever order their keys come in (Postgres reorders a jsonb's keys). */
function sameJson(a: unknown, b: unknown): boolean {
  const stable = (value: unknown): string =>
    isRecord(value) ? `{${Object.keys(value).sort().map((name) => `${JSON.stringify(name)}:${stable(value[name])}`).join(',')}}` : JSON.stringify(value);
  return stable(a) === stable(b);
}

/**
 * Saves what the provider says about each model on the key, which models it has and how many (shown on the key card), only
 * when that changed. A failed save only costs a later guess.
 */
async function rememberFacts(key: KeyForModels, facts: ModelFactsById, models: string[]): Promise<void> {
  const slim = slimFacts(facts);
  // In one order, so a provider that lists them in another each time writes nothing
  const modelIds = [...models].sort();
  const modelCount = modelIds.length;
  const saved = isRecord(key.settings) ? key.settings : {};
  if (sameJson(saved.modelFacts ?? {}, slim) && saved.modelCount === modelCount && sameJson(saved.modelIds, modelIds)) return;
  try {
    // Read again just before writing, so a change made meanwhile (a new address, a new check model) is never undone. A list
    // asked of an address the key has since left says nothing about it, so it is not kept. A new check model saved between
    // the read and the write brings its own settings, which this never writes over: the facts are kept on a later list.
    const row = await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true, endpoint: true, model: true } });
    if (!row || row.endpoint !== key.endpoint) return;
    const settings = { ...(isRecord(row.settings) ? row.settings : {}), modelFacts: slim, modelCount, modelIds };
    // Written only over the settings just read: a model marked meanwhile is never lost
    const unchanged = { equals: (row.settings ?? Prisma.DbNull) as Prisma.InputJsonValue };
    const written = await prisma.botsAiProvider.updateMany({ where: { providerId: key.providerId, ownerId: { not: null }, endpoint: key.endpoint, model: row.model, settings: unchanged }, data: { settings } });
    // Something else was saved in between (a model marked, say): the caller goes by what the row says now
    key.settings = written.count > 0 ? settings : ((await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } }))?.settings ?? key.settings);
  } catch (error) {
    console.error('[AiKeys] Could not keep the model facts:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-model-list', '[AiKeys] Could not keep the model facts', error);
  }
}

/** What is known about one of a key's models: what the provider said when it was listed, else what its docs say. */
export function modelFactsOf(key: { settings: unknown; model: string | null; supportsVision?: boolean | null }, model: string): ModelFacts {
  const settings = isRecord(key.settings) ? key.settings : {};
  const listed = isRecord(settings.modelFacts) && isRecord(settings.modelFacts[model]) ? (settings.modelFacts[model] as Record<string, unknown>) : null;
  const known = kindInfo(settings.kind)?.knownFacts?.[model];
  return cleanFacts(listed ?? known ?? (model === key.model && isRecord(settings.caps) ? settings.caps : null));
}

/**
 * An automatic step (a check model replaced, a Brick moved off a model that is gone) took a model that saw pictures out of use on this
 * key. The owner did not choose that, so it never widens where their pictures go: with "Stop replying" none goes to Universe AI by
 * default (lib/bot-ai-credentials.ts). Picking another model for the key, or another address, ends it.
 */
export const lostSight = (settings: unknown): boolean => (settings as { lostSight?: unknown } | null)?.lostSight === true;

/** Whether this model of the key looks at pictures itself. */
export function modelSees(key: { settings: unknown; model: string | null; supportsVision: boolean | null }, model: string): boolean {
  return resolveVisionSupport(model, modelSupportsVision(key, model));
}

/** Whether a bot on this model sees images: the provider's word (null when it said nothing, left to the bot server's guess). */
export function modelSupportsVision(key: { settings: unknown; model: string | null; supportsVision: boolean | null }, model: string): boolean | null {
  // The check model keeps what was saved with the key, exactly as before
  if (model === key.model) return key.supportsVision;
  return modelFactsOf(key, model).vision ?? null;
}

/** A lend's model list as saved: model ids, or null for all of them. */
export function lendModels(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const models = raw.filter((model): model is string => typeof model === 'string' && model !== '');
  return models.length > 0 ? models : null;
}

/** The key's models a lend allows, in the provider's order. */
export function allowedModels(list: string[], lend: string[] | null): string[] {
  return lend ? list.filter((model) => lend.includes(model)) : list;
}

/** Whether bots may use this model: every bot reply offers tools, so a model the provider says calls none never replies (#706). */
export const canCallTools = (facts: { tools?: boolean } | undefined): boolean => facts?.tools !== false;

/** The words for a model that can't be used because it calls no tools. */
export const noToolsWords = (model: string) => `${model} can’t use tools, which Bricks need.`;

/** A list of models with the ones the provider says call no tools left out, and their facts kept to the ones left. */
export function toolModels<T extends { tools?: boolean }>(models: string[], facts: Record<string, T>): { models: string[]; facts: Record<string, T> } {
  const kept = models.filter((model) => canCallTools(facts[model]));
  const keptFacts: Record<string, T> = {};
  for (const model of kept) if (facts[model]) keptFacts[model] = facts[model];
  return { models: kept, facts: keptFacts };
}

/**
 * The model of a list a bot is put on when it has to take one: the first the provider doesn't say calls no tools, since a
 * bot's replies always offer tools, else the first.
 */
export function firstForBots(models: string[], key: { settings?: unknown; model: string | null }): string {
  return models.find((model) => modelFactsOf({ settings: key.settings, model: key.model }, model).tools !== false) ?? models[0];
}

/**
 * The models of a key its provider refused when asked for that very model, each with when it was last asked. Health is kept for
 * each model: one here is served to nobody and offered to no borrower until it answers itself.
 */
export function refusedModels(settings: unknown): Record<string, string> {
  const raw = isRecord(settings) ? settings.refusedModels : null;
  if (!isRecord(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function isRefusedModel(settings: unknown, model: string): boolean {
  const marks = refusedModels(settings);
  if (Object.hasOwn(marks, model)) return true;
  // A Brick can hold the provider's long name of a model ("models/…"); marks are kept under the one the provider is asked with
  const kind = kindInfo((settings as { kind?: unknown } | null)?.kind)?.kind;
  return !!kind && Object.hasOwn(marks, cleanModelId(model, kind));
}

type ServedKey = { model: string | null; settings?: unknown };

/** The model this bot's lend and pick lead to, with no regard to which models work. */
export function wantedModel(bot: { aiModel: string | null }, key: ServedKey, lend: string[] | null): string | null {
  const model = bot.aiModel ?? key.model;
  if (!lend || (model && lend.includes(model))) return model;
  return firstForBots(lend, key);
}

/** The model that answered when another was marked (lib/ai-key-model-marks.ts), or null. */
export function standInOf(settings: unknown): string | null {
  const saved = (settings as { standIn?: unknown } | null)?.standIn;
  return typeof saved === 'string' && saved ? saved : null;
}

/** The model a bot can be served: the one it wants, else another it may use that works. Null when none is left. */
function workingModel(bot: { aiModel: string | null }, key: ServedKey, lend: string[] | null): string | null {
  const wanted = wantedModel(bot, key, lend);
  if (wanted && !isRefusedModel(key.settings, wanted)) return wanted;
  // With no lend the others are ones that have answered: the check model, and while that is marked, the one that answered in its place
  // (`standIn`, saved by the check that marked it). A listed model may never have been asked
  const own = key.model && !isRefusedModel(key.settings, key.model) ? key.model : standInOf(key.settings);
  const others = (lend ?? [own]).filter(
    (model): model is string => !!model && !isRefusedModel(key.settings, model) && canCallTools(modelFactsOf({ settings: key.settings, model: key.model }, model)),
  );
  return others.length > 0 ? firstForBots(others, key) : null;
}

/** The model a bot on this key replies with: its own pick, else the key's check model, kept to what the lend allows and what works. */
export function servedModel(bot: { aiModel: string | null }, key: ServedKey, lend: string[] | null): string | null {
  return workingModel(bot, key, lend) ?? wantedModel(bot, key, lend);
}

/** Every model this bot may use has been refused: the key can't serve it, whatever its other models do. */
export function noModelWorks(bot: { aiModel: string | null }, key: ServedKey, lend: string[] | null): boolean {
  return wantedModel(bot, key, lend) !== null && workingModel(bot, key, lend) === null;
}

/**
 * How many of the models the provider last listed for this key have nothing marked against them; null when no list was ever
 * read. A marked model that is no longer on the list takes nothing off the count.
 */
export function listedFine(settings: unknown): number | null {
  const saved = isRecord(settings) ? settings : {};
  const marks = refusedModels(settings);
  if (Array.isArray(saved.modelIds)) return saved.modelIds.filter((model) => typeof model === 'string' && !Object.hasOwn(marks, model)).length;
  // A list read before its names were kept: every mark is taken off its count until it is read again
  return typeof saved.modelCount === 'number' && saved.modelCount > 0 ? Math.max(0, saved.modelCount - Object.keys(marks).length) : null;
}

/** The models of a key whose provider shares no list: its own, and the ones the Bricks on it picked. */
export function knownModels(key: { model: string | null; settings?: unknown }, picked: (string | null)[]): string[] {
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  return [...new Set([key.model, ...picked].flatMap((model) => (model ? [kind ? cleanModelId(model, kind) : model] : [])))];
}
