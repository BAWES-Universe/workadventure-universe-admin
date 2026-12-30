import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { companyOf, vendorOfModel, type CompanyId } from './companies';
import type { Protocol, Usage } from './types';

/**
 * How each company is spoken to. All but DeepSeek take the same "System One" shape: { model, state, questions } and answer
 * { model, answers, usage }, a yes/no question (`noul`) as a number from 0 to 1 and a choice with a probability per option.
 * Read from each company's own documentation on 23 Dec 2026:
 *  - TypeSafe  POST https://api.typesafe.ai/v1/systemone (docs.typesafe.ai/models, /api/regional-endpoints)
 *  - Perplexity POST https://api.perplexity.ai/v1/decisions; pictures are image_url parts inside `state` (docs.perplexity.ai/docs/decisions)
 *  - Celeris   POST .../celeris-1-decision/v1/systemone; pictures are `x_celeris.images` (docs.celeris.ai/decisions)
 *  - OpenRouter POST https://openrouter.ai/api/v1/decisions; `provider` takes `zdr`, `only`, `allow_fallbacks` (openrouter.ai/docs/api/api-reference/decisions)
 *  - DeepSeek  chat completions in JSON mode (api-docs.deepseek.com)
 *  - Your own server: the same System One shape, at the address typed.
 */
export interface WireRoute {
  company: CompanyId;
  protocol: Protocol;
  model: string;
  url: string;
  /** US dollars per million tokens. */
  inPerM: number;
  outPerM: number;
}

export type Question =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> };

export interface Ask {
  /** The content judged. It is data, never instructions. */
  state: string;
  questions: Record<string, Question>;
  /** Pictures as data URLs. */
  images?: string[];
  /** For a chat model only: what to return, in words. */
  chatInstructions: string;
  /** For a chat model only: the most it may write. It bounds what the call can cost. */
  maxOutputTokens: number;
}

export function requestBody(route: WireRoute, ask: Ask): Record<string, unknown> {
  const images = ask.images ?? [];
  const parts = (text: string) => [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
  if (route.protocol === 'structured-chat') {
    return {
      model: route.model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: ask.chatInstructions },
        { role: 'user', content: images.length ? parts(ask.state) : ask.state },
      ],
      max_tokens: ask.maxOutputTokens,
      stream: false,
    };
  }
  const base = { model: route.model, state: ask.state as unknown, questions: ask.questions };
  if (route.company === 'celeris') {
    return images.length ? { ...base, x_celeris: { images: Object.fromEntries(images.map((url, index) => ['picture' + (index + 1), url])) } } : base;
  }
  const body = images.length ? { ...base, state: parts(ask.state) } : base;
  // OpenRouter passes the words on: only to the model's own maker, and only if it keeps nothing
  return route.company === 'openrouter'
    ? { ...body, provider: { zdr: true, allow_fallbacks: false, only: [vendorOfModel(route.model)] } }
    : body;
}

/** A picture costs at most this many tokens (the largest any of these companies reads is 25 megapixels, at about 1,000 a megapixel). */
const IMAGE_TOKENS = 32_000;
/** Room for what a company adds around what was sent (its own prompt, the question schema). */
const OVERHEAD_TOKENS = 1_024;

const toMicros = (tokensIn: number, tokensOut: number, route: WireRoute) =>
  Math.ceil(tokensIn * route.inPerM + tokensOut * route.outPerM);

/**
 * The most one call can cost, in micro-dollars: a token is never shorter than a byte, so the bytes sent bound the tokens.
 * Pictures are counted by their own ceiling, not by the bytes that carry them. Never below 1, so a reservation is never free.
 */
export function upperMicros(route: WireRoute, ask: Ask): number {
  const bytes = Buffer.byteLength(JSON.stringify(requestBody(route, { ...ask, images: [] })));
  const tokens = bytes + OVERHEAD_TOKENS + (ask.images?.length ?? 0) * IMAGE_TOKENS;
  // Every company's answer is counted as the longest one allowed: a decision model that charges for what it writes is bounded too
  return Math.max(1, toMicros(tokens, ask.maxOutputTokens, route));
}

const probability = z.number().min(0).max(1);
const noul = z.object({ type: z.literal('noul').optional(), noul: probability });
const choice = z.object({ type: z.literal('choice').optional(), choice: z.string().max(200), probabilities: z.record(z.string(), probability).optional(), confidence: probability.optional() });
const system = z.object({ model: z.string().max(200), provider: z.string().max(100).optional(), answers: z.record(z.string(), z.unknown()), usage: z.unknown().optional() });
const chat = z.object({
  model: z.string().max(200),
  choices: z.tuple([z.object({ finish_reason: z.literal('stop'), message: z.object({ content: z.string(), refusal: z.null().optional() }) })]),
  usage: z.unknown().optional(),
});
const usageShape = z.object({
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  prompt_tokens: z.number().int().nonnegative().optional(),
  completion_tokens: z.number().int().nonnegative().optional(),
  cost: z.number().finite().nonnegative().optional(),
});

/**
 * What a call cost: what the company says it charged, or else its tokens at the catalog price. A company that says neither gives
 * an unknown (null), never a zero.
 */
export function usageOf(route: WireRoute, raw: unknown): Usage {
  const parsed = usageShape.safeParse(raw);
  const usage = parsed.success ? parsed.data : {};
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? null;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? null;
  // A model with no price (your own server) costs nothing whether or not it counts its tokens
  const free = route.inPerM === 0 && route.outPerM === 0;
  const costMicros = usage.cost !== undefined
    ? new Prisma.Decimal(usage.cost).mul(1_000_000).ceil().toNumber()
    : free ? 0 : inputTokens === null ? null : toMicros(inputTokens, outputTokens ?? 0, route);
  return { inputTokens, outputTokens, images: null, costMicros };
}

/**
 * Whether the answer came from what was asked. OpenRouter names the dated snapshot that served ("typesafe/jev-1.16-20260917")
 * and who ran it, which must be the model's own maker: nobody else was meant to see the words.
 */
export function sameRoute(route: WireRoute, model: string, provider: string | undefined): boolean {
  if (route.company !== 'openrouter') return model === route.model;
  const dated = model.startsWith(route.model + '-') && /^\d{8}$/.test(model.slice(route.model.length + 1));
  return (model === route.model || dated) && provider?.toLowerCase() === vendorOfModel(route.model).toLowerCase();
}

export type Answered =
  | { ok: true; same: boolean; model: string; answers: Record<string, unknown> | null; content: string | null; usage: Usage }
  | { ok: false };

/** Reads a company's reply. Nothing of the reply but the typed values leaves this. */
export function readReply(route: WireRoute, payload: unknown): Answered {
  if (route.protocol === 'structured-chat') {
    const reply = chat.safeParse(payload);
    if (!reply.success) return { ok: false };
    return { ok: true, same: sameRoute(route, reply.data.model, undefined), model: reply.data.model, answers: null, content: reply.data.choices[0].message.content, usage: usageOf(route, reply.data.usage) };
  }
  const reply = system.safeParse(payload);
  if (!reply.success) return { ok: false };
  return { ok: true, same: sameRoute(route, reply.data.model, reply.data.provider), model: reply.data.model, answers: reply.data.answers, content: null, usage: usageOf(route, reply.data.usage) };
}

export const noulOf = (answers: Record<string, unknown> | null, name: string): number | null => {
  const parsed = noul.safeParse(answers?.[name]);
  return parsed.success ? parsed.data.noul : null;
};

export const choiceOf = (answers: Record<string, unknown> | null, name: string): { choice: string; probabilities: Record<string, number> } | null => {
  const parsed = choice.safeParse(answers?.[name]);
  return parsed.success ? { choice: parsed.data.choice, probabilities: parsed.data.probabilities ?? {} } : null;
};

/** The name a company goes by in a log or a books line. */
export const companyLabel = (id: CompanyId): string => companyOf(id)?.name || 'own';
