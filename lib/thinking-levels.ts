import { kindInfo } from '@/lib/ai-key-kinds';

/**
 * How hard a model thinks, in the words a Brick's page uses, and what each word is on the wire for each provider.
 * "own" sends nothing: the model's own default. A model only offers the levels its provider documents for it; a provider
 * that says nothing about levels (a server of your own, an unknown kind) offers "own" alone. The bot server asks again
 * without the setting if a provider refuses it, so a wrong guess costs one refused request and never a silent Brick.
 */
export const THINKING_LEVELS = ['own', 'quick', 'normal', 'deep'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const isThinkingLevel = (value: unknown): value is ThinkingLevel => THINKING_LEVELS.includes(value as ThinkingLevel);

/** Where the word goes in a request: Claude's `output_config.effort`, OpenRouter's `reasoning.effort`, everyone else's `reasoning_effort`. */
export type ThinkingWire = { effort: string; field: 'output_config' | 'reasoning' | 'reasoning_effort' };

export interface ThinkingProvider {
  type: string;
  endpoint: string | null;
  settings: unknown;
}

type Style = 'claude' | 'openai' | 'openrouter' | 'deepseek' | 'gemini';

const HOSTS: Record<string, Style> = {
  'api.anthropic.com': 'claude',
  'api.openai.com': 'openai',
  'openrouter.ai': 'openrouter',
  'api.deepseek.com': 'deepseek',
  'generativelanguage.googleapis.com': 'gemini',
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A person's key says its kind; a server provider (Universe AI) is known by its address, else its type. */
export function styleOf(provider: ThinkingProvider): Style | null {
  const said = isRecord(provider.settings) ? provider.settings.kind : undefined;
  if (said) {
    const kind = kindInfo(said)?.kind;
    return kind === 'claude' || kind === 'openai' || kind === 'openrouter' || kind === 'deepseek' || kind === 'gemini' ? kind : null;
  }
  if (provider.type === 'anthropic') return 'claude';
  try {
    return HOSTS[new URL(provider.endpoint ?? '').hostname] ?? null;
  } catch {
    // No address: the OpenAI provider's own default address
    return provider.type === 'openai' && !provider.endpoint ? 'openai' : null;
  }
}

type Words = Partial<Record<Exclude<ThinkingLevel, 'own'>, string>>;

const THREE: Words = { quick: 'low', normal: 'medium', deep: 'high' };

/** The wire word of each level this model has; empty for a model that has none. `efforts` is what the provider's model list says (OpenRouter). */
function wordsFor(style: Style, model: string, efforts: string[] | undefined): Words {
  switch (style) {
    case 'claude':
      return /^claude-(?:opus-(?:4-[5-9]|[5-9])|sonnet-(?:4-6|[5-9])|haiku-[5-9]|fable|mythos)/i.test(model) ? THREE : {};
    case 'openai':
      return /^(?:o\d|gpt-(?:[5-9]|\d\d))/i.test(model) && !/chat|instant|search|audio|realtime|image|tts|transcribe/i.test(model) ? THREE : {};
    case 'deepseek':
      // DeepSeek has low, high (its own default) and max; "medium" there means high
      return /^deepseek-(?:v[4-9]|flash|pro)/i.test(model) ? { quick: 'low', normal: 'high', deep: 'max' } : {};
    case 'gemini':
      return /^(?:models\/)?gemini-(?:2\.5|[3-9])/i.test(model) && !/image|tts|audio|live/i.test(model) ? THREE : {};
    case 'openrouter':
      return Object.fromEntries(Object.entries(THREE).filter(([, word]) => efforts?.includes(word)));
  }
}

/**
 * Whether "quick" on this model can only make it think as much as it does by itself, or less. Where Universe pays, "quick"
 * is offered only then: some models do not think unless asked (GPT-5.1 to 5.4, Gemini Flash-Lite), and asking for a little
 * costs more than not asking. A model not known to think by default is taken as not.
 */
export function quickIsNoDearer(provider: ThinkingProvider, model: string, facts: { thinks?: boolean } = {}): boolean {
  switch (styleOf(provider)) {
    // Claude's own default is medium or high, DeepSeek's is high
    case 'claude':
    case 'deepseek':
      return true;
    case 'openai':
      return /^(?:o\d|gpt-5(?:-mini|-nano)?(?:-\d{4}[-\d]*)?$|gpt-5\.[56]|gpt-[6-9]|gpt-\d\d)/i.test(model);
    case 'gemini':
      return !/lite/i.test(model);
    case 'openrouter':
      return facts.thinks === true;
    default:
      return false;
  }
}

/** The levels offered for this model, "own" first. */
export function thinkingLevels(provider: ThinkingProvider, model: string | null, efforts?: string[]): ThinkingLevel[] {
  const style = model ? styleOf(provider) : null;
  const words = style && model ? wordsFor(style, model, efforts) : {};
  return THINKING_LEVELS.filter((level) => level === 'own' || words[level] !== undefined);
}

/** What the bot server sends for this level on this model; null sends nothing (the model's own, or a level it does not have). */
export function thinkingWire(provider: ThinkingProvider, model: string | null, level: ThinkingLevel, efforts?: string[]): ThinkingWire | null {
  const style = model ? styleOf(provider) : null;
  if (!style || !model || level === 'own') return null;
  const effort = wordsFor(style, model, efforts)[level];
  if (!effort) return null;
  return { effort, field: style === 'claude' ? 'output_config' : style === 'openrouter' ? 'reasoning' : 'reasoning_effort' };
}
