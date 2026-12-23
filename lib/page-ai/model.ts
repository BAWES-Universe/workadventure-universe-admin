import type { BotsAiProvider } from '@prisma/client';
import { decryptApiKey } from '@/lib/encryption';
import { authHeaders, kindInfo, ANTHROPIC_VERSION, type AiKeyKindInfo } from '@/lib/ai-key-kinds';
import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';

/**
 * One plain question to a model, for a page's AI job (item 45): no tools, no history, no streaming. The endpoints are the ones the bot
 * server calls (bots/ai/providers): `{base}/chat/completions`, `{address}/v1/chat/completions` for a server on someone's own computer,
 * `{base}/messages` for Claude.
 */

export type ModelAnswer =
  | { ok: true; text: string; tokens: number; input: number | null; output: number | null }
  /** `maybeSpent`: the provider may have done the work (no answer came in time), so the use still counts. */
  | { ok: false; status?: number; maybeSpent?: true };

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

/** The words and the token counts of an answer; null when it holds no words. */
export function readAnswer(format: 'openai' | 'anthropic', raw: string): { text: string; tokens: number; input: number | null; output: number | null } | null {
  type Usage = Partial<Record<'input_tokens' | 'output_tokens' | 'prompt_tokens' | 'completion_tokens' | 'total_tokens', unknown>>;
  let data: { content?: { type?: unknown; text?: unknown }[]; choices?: { message?: { content?: unknown } }[]; usage?: Usage } | null;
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
  if (typeof text !== 'string') return null;
  // A model that writes its thinking into the answer: only what comes after it is the answer
  const said = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!said) return null;
  const input = whole(format === 'anthropic' ? data?.usage?.input_tokens : data?.usage?.prompt_tokens);
  const output = whole(format === 'anthropic' ? data?.usage?.output_tokens : data?.usage?.completion_tokens);
  return { text: said, tokens: whole(data?.usage?.total_tokens) ?? (input ?? 0) + (output ?? 0), input, output };
}

export async function askModel(provider: ModelProvider, ask: Ask, waitMs: number): Promise<ModelAnswer> {
  const info = kindInfo((provider.settings as { kind?: unknown } | null)?.kind);
  let apiKey = '';
  try {
    apiKey = provider.apiKeyEncrypted ? decryptApiKey(provider.apiKeyEncrypted) : '';
  } catch {
    return { ok: false, status: 401 };
  }
  const request = chatRequestOf(provider, info, apiKey, ask);
  if (!request) return { ok: false };
  let status: number;
  let body: string;
  if (provider.ownerId) {
    // A person's own key: the address goes through the same guard as every address a person typed
    let checked;
    try {
      checked = await checkPublicHttpsUrl(request.url);
    } catch {
      return { ok: false };
    }
    const answer = await safeRequest(checked, { method: 'POST', headers: request.headers, body: request.body, timeoutMs: waitMs, maxBytes: ANSWER_BYTES });
    if (!answer.ok) return answer.reason === 'timeout' ? { ok: false, maybeSpent: true } : { ok: false };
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
    } catch (error) {
      return (error as Error)?.name === 'TimeoutError' ? { ok: false, maybeSpent: true } : { ok: false };
    }
  }
  if (status < 200 || status >= 300) return { ok: false, status };
  const read = readAnswer(request.format, body);
  return read ? { ok: true, ...read } : { ok: false, maybeSpent: true };
}
