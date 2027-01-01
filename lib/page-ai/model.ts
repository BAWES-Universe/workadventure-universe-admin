import type { BotsAiProvider } from '@prisma/client';
import { decryptApiKey } from '@/lib/encryption';
import { authHeaders, kindInfo, ANTHROPIC_VERSION, type AiKeyKindInfo } from '@/lib/ai-key-kinds';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';

/**
 * One plain question to a model, for a page's AI job (item 45): no tools, no history, no streaming. The endpoints are the ones the bot
 * server calls (bots/ai/providers): `{base}/chat/completions`, `{address}/v1/chat/completions` for a server on someone's own computer,
 * `{base}/messages` for Claude.
 */

type Spent = { tokens: number; input: number | null; output: number | null };

export type ModelAnswer =
  | ({ ok: true; text: string; answeredModel?: string } & Spent)
  /** `sent`: the request went out, so the provider may bill it. `status` is the provider's, `spent` what a failed answer says it used, `cut` that it stopped at a length limit. */
  | { ok: false; sent: boolean; status?: number; spent?: Spent; cut?: boolean };

const ANSWER_BYTES = 1_000_000;

export type ModelProvider = Pick<BotsAiProvider, 'ownerId' | 'type' | 'endpoint' | 'apiKeyEncrypted' | 'model' | 'settings'>;

export interface Ask {
  system: string;
  user: string;
  maxTokens: number;
}

const trimSlashes = (url: string) => {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
};

/** Where a chat call to this provider goes, and in which format. Null when it has no address or is a kind that cannot chat. */
export function chatRequestOf(provider: ModelProvider, info: AiKeyKindInfo | null, apiKey: string, ask: Ask): { url: string; headers: Record<string, string>; body: Record<string, unknown>; format: 'openai' | 'anthropic' } | null {
  const anthropic = provider.type === 'anthropic' || info?.protocol === 'anthropic';
  const model = provider.model;
  if (!model || !['openai', 'anthropic', 'lmstudio'].includes(provider.type)) return null;
  const fallback = anthropic ? 'https://api.anthropic.com/v1' : provider.type === 'openai' ? 'https://api.openai.com/v1' : null;
  const saved = provider.endpoint || info?.base || fallback;
  if (!saved) return null;
  // The same transport rule applies to an address configured by the owner or by an admin.
  if (!URL.canParse(saved) || new URL(saved).protocol !== 'https:') return null;
  const base = trimSlashes(saved);
  if (anthropic) {
    return {
      url: base.endsWith('/messages') ? base : `${base}/messages`,
      headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      body: { model, max_tokens: ask.maxTokens, system: ask.system, messages: [{ role: 'user', content: ask.user }] },
      format: 'anthropic',
    };
  }
  const limitField = info?.tokenLimitField ?? (/^https:\/\/api\.openai\.com\//.test(`${base}/`) ? 'max_completion_tokens' : 'max_tokens');
  return {
    url: `${base}${provider.type === 'lmstudio' ? '/v1' : ''}/chat/completions`,
    headers: apiKey ? (info ? authHeaders(info, apiKey) : { Authorization: `Bearer ${apiKey}` }) : {},
    body: { model, messages: [{ role: 'system', content: ask.system }, { role: 'user', content: ask.user }], stream: false, [limitField]: ask.maxTokens },
    format: 'openai',
  };
}

const whole = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);

type Usage = Partial<Record<'input_tokens' | 'output_tokens' | 'prompt_tokens' | 'completion_tokens' | 'total_tokens', unknown>>;

function spentOf(format: 'openai' | 'anthropic', usage: Usage | undefined): Spent {
  const input = whole(format === 'anthropic' ? usage?.input_tokens : usage?.prompt_tokens);
  const output = whole(format === 'anthropic' ? usage?.output_tokens : usage?.completion_tokens);
  return { tokens: whole(usage?.total_tokens) ?? (input ?? 0) + (output ?? 0), input, output };
}

/** What a body that holds no answer still says it used: that is a cost all the same. */
function spentIn(format: 'openai' | 'anthropic', raw: string): Spent | undefined {
  try {
    const usage = (JSON.parse(raw) as { usage?: Usage } | null)?.usage;
    return usage ? spentOf(format, usage) : undefined;
  } catch {
    return undefined;
  }
}

/** The words and the token counts of an answer; `cut` when the model stopped at a length limit. Null when it is no answer at all. */
export function readAnswer(format: 'openai' | 'anthropic', raw: string): ({ text: string; cut: boolean; answeredModel?: string } & Spent) | null {
  let data: { model?: unknown; content?: { type?: unknown; text?: unknown }[]; choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]; stop_reason?: unknown; usage?: Usage } | null;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const text: unknown =
    format === 'anthropic'
      ? Array.isArray(data?.content)
        ? data.content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('')
        : ''
      : data?.choices?.[0]?.message?.content;
  const why = format === 'anthropic' ? data?.stop_reason : data?.choices?.[0]?.finish_reason;
  const cut = why === 'length' || why === 'max_tokens' || why === 'model_context_window_exceeded';
  // A cut answer may hold no words at all (a model that used its whole length thinking): still read, for what it used
  if (typeof text !== 'string' && !cut) return null;
  // A model that writes its thinking into the answer: only what comes after it is the answer
  const said = typeof text === 'string' ? text.replace(/<think>[\s\S]*?<\/think>/g, '').trim() : '';
  if (!said && !cut) return null;
  const answeredModel = typeof data?.model === 'string' ? data.model.trim() : '';
  return { text: said, cut, ...(answeredModel ? { answeredModel } : {}), ...spentOf(format, data?.usage) };
}

export async function askModel(provider: ModelProvider, ask: Ask, waitMs: number): Promise<ModelAnswer> {
  const info = kindInfo((provider.settings as { kind?: unknown } | null)?.kind);
  let apiKey = '';
  try {
    apiKey = provider.apiKeyEncrypted ? decryptApiKey(provider.apiKeyEncrypted) : '';
  } catch {
    return { ok: false, sent: false, status: 401 };
  }
  const request = chatRequestOf(provider, info, apiKey, ask);
  if (!request) return { ok: false, sent: false };
  let status: number;
  let body: string;
  if (provider.ownerId) {
    // A person's own key: the address goes through the same guard as every address a person typed
    let checked;
    try {
      checked = await checkPublicHttpsUrl(request.url);
    } catch {
      return { ok: false, sent: false };
    }
    const answer = await safeRequest(checked, { method: 'POST', headers: request.headers, body: request.body, timeoutMs: waitMs, maxBytes: ANSWER_BYTES });
    // No answer, one dropped half way or one too large to read: the provider may have done the work all the same
    if (!answer.ok) return { ok: false, sent: true };
    ({ status, body } = answer);
  } else {
    // A provider the super admin runs for the whole server may sit on a private network, as the bot server calls it
    try {
      const response = await fetch(request.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...request.headers },
        body: JSON.stringify(request.body),
        redirect: 'error',
        signal: AbortSignal.timeout(waitMs),
      });
      status = response.status;
      body = (await response.text()).slice(0, ANSWER_BYTES);
    } catch {
      return { ok: false, sent: true };
    }
  }
  if (status < 200 || status >= 300) return { ok: false, sent: true, status };
  const read = readAnswer(request.format, body);
  if (!read) return { ok: false, sent: true, spent: spentIn(request.format, body) };
  const { text, cut, answeredModel, ...spent } = read;
  // Half an answer is never shown as a whole one
  return cut ? { ok: false, sent: true, spent, cut: true } : { ok: true, text, answeredModel: answeredModel ?? provider.model ?? undefined, ...spent };
}
