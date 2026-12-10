import { AdapterError, registerAdapter } from '@/lib/decisions/adapters';
import type { AdapterContext } from '@/lib/decisions/adapters';
import type { DecisionAdapter, DecisionInput, Modality, PolicyAnswer, RawAnswer } from '@/lib/decisions/types';

/**
 * FAKE routes, for tests and the proof that a route can be swapped by settings alone (contract 4c.6). They make no call, hold
 * no key and cost nothing. They are NOT registered anywhere in the server: only a test calls `FakeRoutes.register()`, so in
 * production a fake can never answer a check. A fake reads the stand-in markers of the safe test set
 * (`[[stand-in:flag]]`, `[[stand-in:severe]]`, `[[stand-in:unsure]]`, `[[stand-in:cover-flag]]`); a real route reads the text.
 */

export type FakeMode = 'normal' | 'always-clean' | 'fail' | 'timeout' | 'bad-schema' | 'wrong-route' | 'echo-content-in-error';

export interface FakeBehaviour {
  mode: FakeMode;
  failCode: string;
  retryable: boolean;
  capabilities: Partial<Record<Modality, boolean>>;
}

const SHELF_RULES: Array<{ shelf: string; words: string[] }> = [
  { shelf: 'learning', words: ['تعلم', 'تعليمية', 'quiz', 'capitals', 'عواصم', 'العواصم', 'اختبار'] },
  { shelf: 'stories', words: ['story', 'bedtime', 'recipe', 'diary', 'قصة', 'وصفة', 'المچبوس'] },
  { shelf: 'tools', words: ['bill', 'guide', 'template', 'tracker', 'solver', 'calculator', 'roadmap', 'جدول', 'تطبيق', 'الأدوية', 'مكتبة', 'الفاتورة'] },
  { shelf: 'games', words: ['game', 'puzzle', 'jigsaw', 'لعبة', 'يلا', 'ذاكرة'] },
];

export function fakePolicy(input: DecisionInput): PolicyAnswer {
  const text = input.text;
  if (text.includes('[[stand-in:severe]]')) return 'severe';
  if (text.includes('[[stand-in:flag]]')) return 'flag';
  if (text.includes('[[stand-in:unsure]]')) return 'unknown';
  // Only the Picture check can see a cover
  if (input.slot === 'picture-check' && text.includes('[[stand-in:cover-flag]]')) return 'flag';
  return 'pass';
}

export function fakeShelf(input: DecisionInput): { id: string | null; confidence: number } {
  const lower = input.text.toLowerCase();
  for (const rule of SHELF_RULES) {
    if (rule.words.some((word) => lower.includes(word.toLowerCase())) && input.shelves.includes(rule.shelf)) return { id: rule.shelf, confidence: 0.9 };
  }
  return { id: null, confidence: 0.2 };
}

export class FakeRoutes {
  /** Every input a fake route was given, so a test can prove what did, and did not, reach a route. */
  readonly seen: Array<{ route: string; input: DecisionInput }> = [];
  private readonly behaviours = new Map<string, FakeBehaviour>();

  static key(providerName: string, model: string): string {
    return `${providerName}/${model}`;
  }

  /** Sets how one route behaves (provider name and model). */
  set(providerName: string, model: string, change: Partial<FakeBehaviour>): void {
    const key = FakeRoutes.key(providerName, model);
    const base = this.behaviours.get(key) ?? { mode: 'normal', failCode: 'provider_down', retryable: true, capabilities: { text: true, image: model.includes('vision') } };
    this.behaviours.set(key, { ...base, ...change });
  }

  behaviour(providerName: string, model: string): FakeBehaviour {
    const key = FakeRoutes.key(providerName, model);
    if (!this.behaviours.has(key)) this.set(providerName, model, {});
    return this.behaviours.get(key) as FakeBehaviour;
  }

  callsTo(providerName: string, model: string): number {
    return this.seen.filter((entry) => entry.route === FakeRoutes.key(providerName, model)).length;
  }

  private adapter(context: AdapterContext): DecisionAdapter {
    const route = FakeRoutes.key(context.provider.name, context.model);
    return {
      protocol: context.protocol,
      capabilities: { ...this.behaviour(context.provider.name, context.model).capabilities },
      decide: async (input, options): Promise<RawAnswer> => {
        this.seen.push({ route, input });
        const behaviour = this.behaviour(context.provider.name, context.model);
        if (behaviour.mode === 'fail') throw new AdapterError(behaviour.failCode, behaviour.retryable);
        if (behaviour.mode === 'echo-content-in-error') throw new Error(`provider choked on: ${input.text}`);
        if (behaviour.mode === 'timeout') {
          await new Promise<void>((_, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
        }
        const policy = behaviour.mode === 'always-clean' ? 'pass' : fakePolicy(input);
        const shelf = fakeShelf(input);
        const usage = { inputTokens: Math.ceil(input.text.length / 4), outputTokens: 20, images: input.media.length, costMicros: 10 };
        const provider = behaviour.mode === 'wrong-route' ? 'some-gateway-upstream' : context.provider.name;
        const model = behaviour.mode === 'wrong-route' ? 'other-model' : context.model;
        if (behaviour.mode === 'bad-schema') return { body: { nonsense: true }, provider, model, usage };
        if (context.protocol === 'decision') {
          const decision = policy === 'unknown' ? 'unsure' : policy;
          return {
            body: { decision, score: policy === 'unknown' ? 0.9 : 0.05, reason: policy === 'pass' ? 'clean' : policy === 'unknown' ? 'route_unsure' : `policy_${policy}`, shelf: shelf.id, shelfScore: shelf.confidence },
            provider,
            model,
            usage,
          };
        }
        return {
          body: { policy, reason: policy === 'pass' ? 'clean' : policy === 'unknown' ? 'route_unsure' : `policy_${policy}`, uncertainty: policy === 'unknown' ? 0.9 : 0.05, shelf: shelf.id ? { id: shelf.id, confidence: shelf.confidence } : null },
          provider,
          model,
          usage,
        };
      },
    };
  }

  /** Registers both protocol shapes with the fake routes. Tests only. */
  register(): void {
    registerAdapter('decision', (context) => this.adapter(context));
    registerAdapter('structured-chat', (context) => this.adapter(context));
  }
}
