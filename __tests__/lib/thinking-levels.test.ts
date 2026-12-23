import { quickIsNoDearer, thinkingLevels, thinkingWire } from '@/lib/thinking-levels';

const key = (kind: string) => ({ type: 'openai', endpoint: null, settings: { kind } });
const server = (type: string, endpoint: string | null) => ({ type, endpoint, settings: {} });

describe('thinking levels', () => {
  it.each([
    ['claude', 'claude-opus-5-6', ['low', 'medium', 'high'], 'output_config'],
    ['openai', 'gpt-5.6', ['low', 'medium', 'high'], 'reasoning_effort'],
    ['deepseek', 'deepseek-v4-flash', ['low', 'high', 'max'], 'reasoning_effort'],
    ['gemini', 'gemini-2.5-flash', ['low', 'medium', 'high'], 'reasoning_effort'],
  ])('%s %s: own sends nothing, the others send that provider’s words', (kind, model, words, field) => {
    expect(thinkingLevels(key(kind), model)).toEqual(['own', 'quick', 'normal', 'deep']);
    expect(thinkingWire(key(kind), model, 'own')).toBeNull();
    expect((['quick', 'normal', 'deep'] as const).map((level) => thinkingWire(key(kind), model, level))).toEqual(words.map((effort) => ({ effort, field })));
  });

  it.each([
    ['claude', 'claude-haiku-4-5'],
    ['openai', 'gpt-4.1-mini'],
    ['openai', 'gpt-5-chat-latest'],
    ['gemini', 'gemini-2.0-flash'],
    ['lmstudio', 'deepseek-v4-flash'],
    ['unknown-kind', 'gpt-5'],
  ])('%s %s has only its own', (kind, model) => {
    expect(thinkingLevels(key(kind), model)).toEqual(['own']);
    expect(thinkingWire(key(kind), model, 'deep')).toBeNull();
  });

  it('offers on OpenRouter only the efforts its list names, in its own field', () => {
    expect(thinkingLevels(key('openrouter'), 'x/y')).toEqual(['own']);
    expect(thinkingLevels(key('openrouter'), 'x/y', ['low', 'high'])).toEqual(['own', 'quick', 'deep']);
    expect(thinkingWire(key('openrouter'), 'x/y', 'deep', ['low', 'high'])).toEqual({ effort: 'high', field: 'reasoning' });
  });

  it('knows a server provider by its address, else its type', () => {
    expect(thinkingWire(server('anthropic', null), 'claude-sonnet-5-6', 'quick')).toEqual({ effort: 'low', field: 'output_config' });
    expect(thinkingWire(server('openai', 'https://api.deepseek.com/v1'), 'deepseek-v4-flash', 'deep')).toEqual({ effort: 'max', field: 'reasoning_effort' });
    expect(thinkingLevels(server('openai', 'https://my-server.example/v1'), 'gpt-5')).toEqual(['own']);
  });

  it('calls Quick no dearer only where the model thinks by itself', () => {
    expect(quickIsNoDearer(key('claude'), 'claude-opus-5-6')).toBe(true);
    expect(quickIsNoDearer(key('deepseek'), 'deepseek-v4-flash')).toBe(true);
    expect(quickIsNoDearer(key('openai'), 'gpt-5-mini')).toBe(true);
    expect(quickIsNoDearer(key('openai'), 'gpt-5.6')).toBe(true);
    // These do not think unless asked
    expect(quickIsNoDearer(key('openai'), 'gpt-5.1')).toBe(false);
    expect(quickIsNoDearer(key('openai'), 'gpt-5.4-mini')).toBe(false);
    expect(quickIsNoDearer(key('gemini'), 'gemini-2.5-flash-lite')).toBe(false);
    expect(quickIsNoDearer(key('openrouter'), 'x/y')).toBe(false);
    expect(quickIsNoDearer(key('openrouter'), 'x/y', { thinks: true })).toBe(true);
  });
});
