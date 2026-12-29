import type { LinkAnswer, UseResult } from './types';

const attempt = (text: string) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

// Each event carries one message. Parsing fields separately could mistake
// an object inside a request's parameters for a reply with the same ID.
function eventData(frame: string): string | null {
  const fields = frame.split('\n').filter((line) => line === 'data' || line.startsWith('data:'));
  return fields.length ? fields.map((line) => line.slice(5)).join('\n') : null;
}

/** The JSON of an app link's answer, which may be plain JSON or an event stream holding it. */
export function linkJson(body: string, id?: number | string): Record<string, unknown> | null {
  // An answer is for the question asked: one that carries another id is somebody else's, never taken for this one. (A reply with no id,
  // or a null one, is how a server answers a request it could not read, and is kept.)
  const answers = (message: Record<string, unknown>) => id === undefined || message.id === undefined || message.id === null || String(message.id) === String(id);
  const whole = attempt(body.trim());
  // A server request can reuse our ID. Exclude requests and notifications before selecting a reply.
  if (whole) return !('method' in whole) && answers(whole) ? whole : null;
  const messages: Record<string, unknown>[] = [];
  for (const frame of body.replace(/\r\n?/g, '\n').split('\n\n')) {
    const data = eventData(frame);
    if (data === null) continue;
    const found = attempt(data);
    if (found && !('method' in found)) messages.push(found);
  }
  if (id === undefined) return messages[0] ?? null;
  return messages.find((message) => message.id !== undefined && message.id !== null && String(message.id) === String(id)) ?? messages.find((message) => (message.id === undefined || message.id === null) && 'error' in message) ?? null;
}

type Evidence = { outcome: 'ok' | 'failed' | 'unknown'; providerCallId: string | null };

/** Preserve an opaque provider ID exactly. Truncation or normalization could match a different call. */
export function receiptId(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 255 && /^[^\s\p{Cc}]+$/u.test(value) ? value : null;
}

export function useEvidence(result: UseResult, batch = false): Evidence {
  const providerCallId = receiptId(result.providerCallId);
  if (batch || result.unknown || typeof result.ok !== 'boolean' || (result.ok && result.error)) {
    return { outcome: 'unknown', providerCallId };
  }
  return { outcome: result.ok ? 'ok' : 'failed', providerCallId };
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// A stream may carry notifications and other requests. Ignore them only
// when they are valid MCP messages rather than broken response fragments.
function validEnvelope(message: Record<string, unknown>): boolean {
  if (message.jsonrpc !== '2.0') return false;
  const hasId = 'id' in message;
  if (hasId && typeof message.id !== 'string' && !Number.isSafeInteger(message.id)) return false;
  if ('method' in message) {
    return typeof message.method === 'string' && !!message.method.trim()
      && !('result' in message || 'error' in message)
      && (!('params' in message) || record(message.params))
      && (!hasId || !message.method.startsWith('notifications/'));
  }
  if (!hasId || 'params' in message || ('result' in message) === ('error' in message)) return false;
  if ('result' in message) return record(message.result);
  return record(message.error) && Number.isSafeInteger(message.error.code) && typeof message.error.message === 'string';
}

/** The books require exactly one response for this ID. A missing ID or a different ID type cannot settle a call. */
function matchedReply(answer: LinkAnswer, id: unknown): Record<string, unknown> | null {
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return null;
  const type = answer.contentType?.split(';')[0].trim().toLowerCase();
  if (type !== 'text/event-stream') {
    if (type && type !== 'application/json') return null;
    const message = attempt(answer.body);
    return message && message.id === id ? message : null;
  }
  let matched: Record<string, unknown> | null = null;
  const frames = answer.body.replace(/\r\n?/g, '\n').split('\n\n');
  // Only a blank line dispatches an SSE event. Even valid JSON in the unfinished tail may have more data
  // coming, including a conflicting reply. A trailing keepalive comment carries no data.
  if (eventData(frames.pop() ?? '') !== null) return null;
  for (const frame of frames) {
    const data = eventData(frame);
    if (data === null) continue;
    const message = attempt(data);
    if (!message || !validEnvelope(message)) return null;
    // Requests in the opposite direction have their own ID space.
    if (message.id !== id || 'method' in message) continue;
    if (matched) return null;
    matched = message;
  }
  return matched;
}

function validPart(part: unknown): boolean {
  if (!record(part)) return false;
  switch (part.type) {
    case 'text': return typeof part.text === 'string';
    case 'image':
    case 'audio': return typeof part.data === 'string' && typeof part.mimeType === 'string';
    case 'resource_link': return typeof part.uri === 'string' && typeof part.name === 'string';
    case 'resource': return record(part.resource) && typeof part.resource.uri === 'string'
      && (typeof part.resource.text === 'string' || typeof part.resource.blob === 'string');
    default: return false;
  }
}

/** Only the matched provider envelope can supply a receipt. Content and structuredContent belong to the App.
 * A batch envelope alone cannot establish what happened to every action inside it.
 */
export function linkEvidence(answer: LinkAnswer, id: unknown, batch = false): Evidence {
  // The provider's account is empty: refused before anything ran, a batch included
  if (answer.status === 402) return { outcome: 'failed', providerCallId: null };
  const message = matchedReply(answer, id);
  if (!message || message.jsonrpc !== '2.0' || 'method' in message) return { outcome: 'unknown', providerCallId: null };
  const providerCallId = receiptId(message.log_id);
  const pending: Evidence = { outcome: 'unknown', providerCallId };
  if (batch || answer.status !== 200 || !validEnvelope(message)) return pending;
  if ('error' in message) {
    const error = message.error;
    if ('result' in message || !record(error) || typeof error.message !== 'string') return pending;
    // Invalid request, unknown method or invalid parameters. An internal fault could follow execution.
    return error.code === -32600 || error.code === -32601 || error.code === -32602
      ? { outcome: 'failed', providerCallId } : pending;
  }
  const result = message.result;
  if (!record(result) || !Array.isArray(result.content) || !result.content.every(validPart)
      || ('isError' in result && typeof result.isError !== 'boolean')
      || ('structuredContent' in result && !record(result.structuredContent))) return pending;
  return { outcome: result.isError ? 'failed' : 'ok', providerCallId };
}
