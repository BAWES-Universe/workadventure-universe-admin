import { checkPublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';

/**
 * How a decision request leaves Orbit. A company's address is fixed in this code. A typed one (your own server) is held to the rules
 * for any address a person typed (lib/ai-key-fetch.ts): https, a name that only gives public addresses, the connection going to the
 * address that was checked, no redirect followed, and a capped reply.
 */

/** A model list or a few yes/no answers are far smaller. */
export const MAX_REPLY_BYTES = 2 * 1024 * 1024;

export const sendToTypedAddress = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const checked = await checkPublicHttpsUrl(String(input));
  const reply = await safeRequest(checked, {
    method: init.method === 'POST' ? 'POST' : 'GET',
    headers: init.headers as Record<string, string> | undefined,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    signal: init.signal ?? undefined,
    timeoutMs: 60_000,
    maxBytes: MAX_REPLY_BYTES,
  });
  if (!reply.ok || reply.status < 200) throw new Error('unreachable');
  const bodiless = reply.status === 204 || reply.status === 205 || reply.status === 304;
  return new Response(bodiless ? null : reply.body, { status: reply.status, headers: reply.retryAfter ? { 'retry-after': '1' } : {} });
}) as typeof fetch;

/** The reply as text, never more than a decision can need: a longer one is given up half way, not read and then measured. */
export async function boundedText(response: Response, max = MAX_REPLY_BYTES): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      throw new Error('reply_too_long');
    }
    chunks.push(value);
  }
}
