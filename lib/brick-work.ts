import { canCallTools, keyModels, modelFactsOf } from '@/lib/ai-key-model-list';
import { THINKING_LEVELS, isThinkingLevel, quickIsNoDearer, styleOf, thinkingLevels, thinkingWire, type ThinkingLevel, type ThinkingProvider, type ThinkingWire } from '@/lib/thinking-levels';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

/**
 * A Brick's model and thinking level for each kind of work. Chat's model is `Bot.aiModel`, as it always was; every other
 * kind is the same as chat until its owner changes it. What is saved (`Bot.aiWork`) names the key it was chosen for, and
 * counts only while the bot is still on it: a move never carries a choice to another key or payer.
 *
 * Who may choose: the key's owner, for their key (the same rule as picking its model). On Universe AI, which Universe pays
 * for, there is no model to pick, and no level above the one a super admin set on the Universe AI page ("the model's own"
 * until changed), except "quick" where it cannot cost more than the model's own.
 */
export const WORK_KINDS = ['chat', 'checks', 'files', 'computer'] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
export const isWorkKind = (value: unknown): value is WorkKind => WORK_KINDS.includes(value as WorkKind);

/** A bot in a room has no checks and no computer of its own. */
export const workKindsFor = (brick: boolean): readonly WorkKind[] => (brick ? WORK_KINDS : ['chat', 'files']);

export interface WorkChoice {
  /** Null: chat's model. Always null for chat (its model is `Bot.aiModel`). */
  model: string | null;
  level: ThinkingLevel;
}
export type WorkChoices = Partial<Record<WorkKind, WorkChoice>>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The choices that count for the key the bot is on now; none when it has moved since, or nothing was chosen. */
export function readWork(raw: unknown, ref: string | null | undefined): WorkChoices {
  if (!isRecord(raw) || !ref || raw.ref !== ref || !isRecord(raw.kinds)) return {};
  const choices: WorkChoices = {};
  for (const kind of WORK_KINDS) {
    const one = raw.kinds[kind];
    if (!isRecord(one) || !isThinkingLevel(one.level)) continue;
    choices[kind] = { model: kind !== 'chat' && typeof one.model === 'string' && one.model ? one.model : null, level: one.level };
  }
  return choices;
}

/** The choices with one kind changed. A kind that says what chat says is not kept, so it goes on following chat. */
export function withChoice(choices: WorkChoices, kind: WorkKind, choice: WorkChoice): WorkChoices {
  const next: WorkChoices = { ...choices, [kind]: kind === 'chat' ? { model: null, level: choice.level } : choice };
  const chatLevel = next.chat?.level ?? 'own';
  if (kind === 'chat') {
    if (choice.level === 'own') delete next.chat;
  } else if (!choice.model && choice.level === chatLevel) delete next[kind];
  return next;
}

/** Universe AI's highest level (a super admin's setting); not read for a person's own key. */
export type UniverseCap = ThinkingLevel;

/** The levels of one model on one provider, for one payer. */
export function levelsOf(ref: string, provider: ThinkingProvider & { model: string | null }, model: string | null, cap: UniverseCap): ThinkingLevel[] {
  if (!model) return ['own'];
  const facts = modelFactsOf(provider, model);
  const levels = thinkingLevels(provider, model, facts.efforts);
  if (ref !== UNIVERSE_AI_REF) return levels;
  const rank = (level: ThinkingLevel) => THINKING_LEVELS.indexOf(level);
  return levels.filter((level) => level === 'own' || (level === 'quick' && quickIsNoDearer(provider, model, facts)) || rank(level) <= rank(cap));
}

/**
 * The level that really runs for a saved one: itself where the model has it here, else the model's own. On Universe AI a
 * level above what is now offered (the super admin lowered it) runs at that highest one.
 */
export function runLevel(ref: string, provider: ThinkingProvider & { model: string | null }, model: string | null, level: ThinkingLevel, cap: UniverseCap): ThinkingLevel {
  const levels = levelsOf(ref, provider, model, cap);
  if (levels.includes(level)) return level;
  const lowered = ref === UNIVERSE_AI_REF && cap !== 'own' && THINKING_LEVELS.indexOf(level) > THINKING_LEVELS.indexOf(cap);
  return lowered && levels.includes(cap) ? cap : 'own';
}

/**
 * Universe AI's provider with what its model list says about levels, which only OpenRouter's does. A person's key keeps
 * that on itself; a server provider does not, so it is asked here (and kept a few minutes, as every model list is).
 */
export async function withLevelFacts<P extends ThinkingProvider & { providerId: string; apiKeyEncrypted: string | null; model: string | null }>(provider: P): Promise<P> {
  if (styleOf(provider) !== 'openrouter') return provider;
  const settings = isRecord(provider.settings) ? provider.settings : {};
  const asked = { providerId: provider.providerId, endpoint: provider.endpoint, apiKeyEncrypted: provider.apiKeyEncrypted, model: provider.model, settings: { ...settings, kind: 'openrouter' } as unknown };
  const list = await keyModels(asked).catch(() => null);
  return list?.ok ? { ...provider, settings: { ...settings, modelFacts: (asked.settings as { modelFacts?: unknown }).modelFacts } } : provider;
}

export interface ServedWork<Settings> {
  model: string;
  supportsVision: boolean | null;
  settings: Settings;
  thinking: ThinkingWire | null;
}

/**
 * What the bot server is told beside the chat model: chat's thinking, and, for each kind its owner changed, the model and
 * thinking that kind runs on. A model the lend no longer allows, or that the provider says cannot use tools, falls back to
 * chat's: never to another key. A level the model does not have is sent as nothing (the model's own).
 */
export function servedWork<Settings>(input: {
  choices: WorkChoices;
  ref: string;
  provider: ThinkingProvider & { model: string | null };
  chatModel: string | null;
  lend: string[] | null;
  cap: UniverseCap;
  /** The facts of a model, for the kinds whose model is not chat's. */
  describe: (model: string) => { supportsVision: boolean | null; settings: Settings };
}): { thinking: ThinkingWire | null; work?: Partial<Record<WorkKind, ServedWork<Settings>>> } {
  const { choices, ref, provider, chatModel, lend, cap } = input;
  const wire = (model: string | null, level: ThinkingLevel) =>
    thinkingWire(provider, model, runLevel(ref, provider, model, level, cap), model ? modelFactsOf(provider, model).efforts : undefined);
  const chatLevel = choices.chat?.level ?? 'own';
  const work: Partial<Record<WorkKind, ServedWork<Settings>>> = {};
  for (const kind of WORK_KINDS) {
    const choice = kind === 'chat' ? undefined : choices[kind];
    if (!choice || !chatModel) continue;
    const picked = ref !== UNIVERSE_AI_REF && choice.model && (!lend || lend.includes(choice.model)) && canCallTools(modelFactsOf(provider, choice.model)) ? choice.model : chatModel;
    work[kind] = { model: picked, ...input.describe(picked), thinking: wire(picked, choice.level) };
  }
  return { thinking: wire(chatModel, chatLevel), ...(Object.keys(work).length > 0 ? { work } : {}) };
}
