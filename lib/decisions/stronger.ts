import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { recordMeterEvent } from '@/lib/meter';
import { VOICE_CALLS_PER_MINUTE } from '@/lib/meter-values';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { AdapterError, CHECK_TIMEOUT_MS, failureResult, normalizeAnswer, normalizeUsage } from './adapters';
import { checkAsk, checkBody } from './ask';
import { boundedText } from './send';
import { STAND_IN_PROVIDER as NAME, type CheckCalibration, type DecisionAdapter, type DecisionInput, type NormalizedResult } from './types';

/**
 * The stronger AI for a page the decision model is unsure of, or cannot answer: Universe AI, whichever provider is its Default. Pages only:
 * what people say in a room never goes to it. It is asked the same question as any chat model and must say how sure it is. Its charge is
 * not told to Orbit, so it is booked as a call with no price.
 *
 * `book` is asked just before anything is sent: false means this page has had its calls, and nothing is sent. A call that is never
 * sent (no Universe AI, or the minute is full) never asks it.
 *
 * Null: there is no Universe AI to ask, and the page is treated as it is without a second model.
 */
export type AskStronger = (input: DecisionInput, calibration: CheckCalibration | null, book?: () => Promise<boolean>) => Promise<NormalizedResult | null>;

const MAX_REPLY_BYTES = 256 * 1024;
/** Room for a model that thinks before it answers (DeepSeek does unless told not to: https://api-docs.deepseek.com/guides/thinking_mode/), and an end to a reply that runs away. */
const MAX_OUTPUT_TOKENS = 8_000;
/** For a model that turns that down as longer than its longest reply. */
const SMALLER_OUTPUT_TOKENS = 4_000;
const ABOUT_REPLY_LENGTH = /max_(completion_|output_)?tokens|completion tokens|maximum context length/i;
/** A guard against a bug, like voice's (lib/voice-spend.ts): no more calls than this in one clock minute. */
const CALLS_PER_MINUTE = VOICE_CALLS_PER_MINUTE;
const EVENT_PREFIX = 'decision-stronger:';

type Provider = NonNullable<Awaited<ReturnType<typeof resolveUniverseAiProvider>>>;

/** The chat address and headers, as the bot server builds them for the same provider (#703). Null: nothing to call. */
function callOf(provider: Provider): { url: string; headers: Record<string, string>; anthropic: boolean; limitField: 'max_tokens' | 'max_completion_tokens' } | null {
  const key = provider.apiKeyEncrypted ? decryptApiKey(provider.apiKeyEncrypted) : '';
  const base = (provider.endpoint ?? '').replace(/\/+$/, '');
  if (provider.type === 'anthropic') {
    return key ? { url: 'https://api.anthropic.com/v1/messages', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, anthropic: true, limitField: 'max_tokens' } : null;
  }
  if (provider.type === 'lmstudio') return base ? { url: base + '/v1/chat/completions', headers: {}, anthropic: false, limitField: 'max_tokens' } : null;
  if (provider.type === 'deepseek' && !base) return null;
  const url = (base || 'https://api.openai.com/v1') + '/chat/completions';
  // OpenAI's newer models refuse `max_tokens` (lib/ai-key-kinds.ts)
  return { url, headers: key ? { Authorization: 'Bearer ' + key } : {}, anthropic: false, limitField: url.startsWith('https://api.openai.com/') ? 'max_completion_tokens' : 'max_tokens' };
}

/** The reply's words, without the code fence some models put around JSON. */
function textOf(payload: unknown, anthropic: boolean): string | null {
  const body = payload as { content?: Array<{ type?: string; text?: unknown }>; choices?: Array<{ message?: { content?: unknown } }> } | null;
  const text = anthropic ? body?.content?.find((part) => part.type === 'text')?.text : body?.choices?.[0]?.message?.content;
  return typeof text === 'string' ? text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '') : null;
}

export async function askUniverseAi(input: DecisionInput, calibration: CheckCalibration | null, book: () => Promise<boolean> = async () => true, request: typeof fetch = fetch): Promise<NormalizedResult | null> {
  const started = Date.now();
  let route = { provider: NAME, model: 'unknown' };
  try {
    const provider = await resolveUniverseAiProvider();
    const call = provider?.model ? callOf(provider) : null;
    if (!provider?.model || !call) return null;
    route = { provider: NAME, model: provider.model };
    const minute = new Date(Math.floor(started / 60_000) * 60_000);
    const inMinute = await prisma.meterEvent.count({ where: { pool: 'chat', kind: 'model_call', occurredAt: { gte: minute }, eventId: { startsWith: EVENT_PREFIX } } });
    if (inMinute >= CALLS_PER_MINUTE) throw new AdapterError('minute_limit', true);
    const ask = checkAsk(input, false);
    const messages = [{ role: 'user', content: ask.state }];
    const body: Record<string, unknown> = call.anthropic
      ? { model: provider.model, max_tokens: ask.maxOutputTokens, system: ask.chatInstructions, messages }
      : { model: provider.model, stream: false, [call.limitField]: MAX_OUTPUT_TOKENS, messages: [{ role: 'system', content: ask.chatInstructions }, ...messages] };
    if (!(await book())) throw new AdapterError('stand_in_capped', true);
    // Each request is booked before it is sent, with no price (an unknown price is never written as 0)
    const meter = () => recordMeterEvent({
      eventId: EVENT_PREFIX + randomUUID(),
      kind: 'model_call', pool: 'chat', occurredAt: new Date(),
      personKey: 'unknown', personId: null, botId: null, brick: null,
      payerKind: 'universe', payerPersonId: null,
      route: input.slot, jobId: null,
      quantity: 1, unit: 'call', costMicros: null, basis: 'unknown',
      sourceRef: null,
      detail: { slot: input.slot, source: 'stronger' },
    });
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const send = async () => {
      await meter();
      return request(call.url, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal,
        headers: { ...call.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    };
    let response = await send();
    // A model whose longest reply is shorter than the limit turns the whole request down (no charge): asked once more with a shorter one
    if (response.status === 400 && !call.anthropic && ABOUT_REPLY_LENGTH.test(await boundedText(response, MAX_REPLY_BYTES).catch(() => ''))) {
      body[call.limitField] = SMALLER_OUTPUT_TOKENS;
      response = await send();
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new AdapterError('provider_http_' + response.status, true);
    }
    const content = textOf(JSON.parse(await boundedText(response, MAX_REPLY_BYTES)), call.anthropic);
    const answer = content === null ? null : checkBody('structured-chat', input.slot, { answers: null, content }, calibration);
    if (!answer) throw new AdapterError('bad_schema', true);
    const adapter = { protocol: 'structured-chat', capabilities: { text: true } } as DecisionAdapter;
    return normalizeAnswer(adapter, input, { ...route, usage: normalizeUsage(undefined), body: answer }, Date.now() - started);
  } catch (error) {
    // Never the exception itself: it can quote the request
    return failureResult(error instanceof AdapterError ? error : new AdapterError('stronger_unavailable', true), route, Date.now() - started);
  }
}
