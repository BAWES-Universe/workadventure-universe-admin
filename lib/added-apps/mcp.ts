import { isAllowedServerUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { parseMcpResponseBody, withoutSecrets } from '@/lib/mcp/test-connection';

/**
 * The small MCP client Orbit uses for an App it was given the address of: open a session, list what it can do, run one of its actions.
 * Universe's key goes only to the address the super admin typed (a redirect to another origin is refused), and whatever comes back is
 * cleaned of it before anyone reads it. Nothing a server says about a failure is passed on.
 */

export type ServerAuth = 'bearer' | 'api-key' | 'none';

export interface AppServer {
  url: string;
  authType: ServerAuth;
  key: string | null;
}

/** `unreached`: no answer. `unauthorized`: it wants a key or refused this one. `not_mcp`: it answered something else. `error`: it said no. */
export type McpFailure = 'unreached' | 'unauthorized' | 'not_mcp' | 'error';

export class McpCallError extends Error {
  constructor(readonly kind: McpFailure) {
    super(`The App did not answer as expected (${kind})`);
    this.name = 'McpCallError';
  }
}

/** A tool as the server lists it. */
export interface ListedTool {
  name: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const PROTOCOL_VERSION = '2025-06-18';
const KNOWN_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
/** A picture or a song may come back inside the answer. */
const MAX_ANSWER_BYTES = 20 * 1024 * 1024;
const MAX_PAGES = 10;
const CLOSE_MS = 3_000;

export interface McpOptions {
  /** The whole of the exchange, the call included. */
  timeoutMs: number;
  /** For a call, time spent preparing it comes out of the same budget. */
  deadline?: number;
  onDispatch?: () => void;
  signal?: AbortSignal;
}

interface Session {
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Clean decoded values and property names without altering JSON syntax or the fields used to interpret the result. */
function cleanedResult(result: Record<string, unknown>, secret: string): Record<string, unknown> {
  const fields = new Set(['protocolVersion', 'isError', 'tools', 'nextCursor', 'content', 'structuredContent', 'type', 'text', 'name', 'title', 'description', 'inputSchema', 'annotations']);
  const clean = (value: unknown, field?: string): unknown => {
    if (typeof value === 'string') {
      if (field === 'protocolVersion' && KNOWN_VERSIONS.has(value)) return value;
      if (field === 'type' && ['text', 'image', 'audio', 'resource', 'resource_link'].includes(value)) return value;
      return withoutSecrets(value, [secret]);
    }
    if (Array.isArray(value)) return value.map((v) => clean(v));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [fields.has(key) ? key : withoutSecrets(key, [secret]), clean(item, key)]));
    return value;
  };
  return clean(result) as Record<string, unknown>;
}

/** Also bounds body parsing and cleanup when a transport does not settle promptly on abort. */
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new McpCallError('unreached'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Opens a session, runs `work` in it and closes it. */
export async function withAppServer<T>(server: AppServer, options: McpOptions, work: (session: Session) => Promise<T>): Promise<T> {
  if (!isAllowedServerUrl(server.url) || new URL(server.url).protocol !== 'https:') throw new McpCallError('unreached');
  const origin = new URL(server.url).origin;
  const deadline = options.deadline ?? Date.now() + options.timeoutMs;
  const remaining = deadline - Date.now();
  if (remaining <= 0 || options.signal?.aborted) throw new McpCallError('unreached');
  const timeout = AbortSignal.timeout(remaining);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (server.key && server.authType === 'bearer') headers.Authorization = `Bearer ${server.key}`;
  if (server.key && server.authType === 'api-key') headers['X-API-Key'] = server.key;
  let address = server.url;
  let next = 0;

  const post = async (body: string, action = false): Promise<Response> => {
    for (let hop = 0; hop <= 3; hop++) {
      let response: Response;
      try {
        if (signal.aborted || Date.now() >= deadline) throw new McpCallError('unreached');
        if (action && hop === 0) options.onDispatch?.();
        response = await bounded(pinnedFetch(address, { method: 'POST', headers, body, signal }), signal);
      } catch {
        throw new McpCallError('unreached');
      }
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get('location');
      if (response.body) await bounded(response.body.cancel().catch(() => undefined), signal);
      const target = location ? new URL(location, address) : null;
      // Only on the same origin: the key never follows a redirect anywhere else
      if (!target || target.origin !== origin) throw new McpCallError('not_mcp');
      address = target.toString();
    }
    throw new McpCallError('not_mcp');
  };

  const refuse = async (response: Response): Promise<never> => {
    if (response.body) await bounded(response.body.cancel().catch(() => undefined), signal);
    throw new McpCallError(response.status === 401 || response.status === 403 ? 'unauthorized' : response.status === 404 || response.status === 405 ? 'not_mcp' : 'error');
  };

  const read = async (response: Response, id: string): Promise<Record<string, unknown>> => {
    let message: Record<string, unknown>;
    try {
      message = await bounded(parseMcpResponseBody(response, id, MAX_ANSWER_BYTES), signal);
    } catch {
      // Cut off or too large after the request was sent: it may have run, which only the caller can decide about
      throw new McpCallError(signal.aborted ? 'unreached' : 'not_mcp');
    }
    if (message.error !== undefined) throw new McpCallError('error');
    if (!isRecord(message.result)) throw new McpCallError('not_mcp');
    return server.key ? cleanedResult(message.result, server.key) : message.result;
  };

  const request: Session['request'] = async (method, params) => {
    const id = `orbit-${++next}`;
    const response = await post(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }), method === 'tools/call');
    if (!response.ok) return refuse(response);
    return read(response, id);
  };

  // Initialize first (required by the protocol); the session id and the version it answers with go on every later request
  const opening = await post(
    JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'universe-orbit', version: '1.0.0' } } }),
  );
  const sessionId = opening.headers.get('mcp-session-id');
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  try {
    if (!opening.ok) await refuse(opening);
    const opened = await read(opening, 'init');
    if (typeof opened.protocolVersion === 'string' && KNOWN_VERSIONS.has(opened.protocolVersion)) headers['MCP-Protocol-Version'] = opened.protocolVersion;
    const notified = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    if (!notified.ok) await refuse(notified);
    if (notified.body) await bounded(notified.body.cancel().catch(() => undefined), signal);
    if (signal.aborted || Date.now() >= deadline) throw new McpCallError('unreached');
    return await work({ request });
  } finally {
    const left = Math.min(CLOSE_MS, deadline - Date.now());
    if (sessionId && left > 0) {
      // Cleanup is best effort and does not get another budget after the call.
      const close = AbortSignal.timeout(left);
      const remove = pinnedFetch(address, { method: 'DELETE', headers, signal: close }).then((response) => response.body?.cancel());
      await bounded(remove, close).catch(() => undefined);
    }
  }
}

/** Everything the server says it can do. */
export async function listAppTools(server: AppServer, options: McpOptions): Promise<ListedTool[]> {
  return withAppServer(server, options, async (session) => {
    const found = new Map<string, ListedTool>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await session.request('tools/list', cursor ? { cursor } : undefined);
      if (!Array.isArray(result.tools)) throw new McpCallError('not_mcp');
      for (const item of result.tools) {
        if (!isRecord(item) || typeof item.name !== 'string' || !item.name || item.name.length > 255) continue;
        const annotations = isRecord(item.annotations) ? item.annotations : undefined;
        const title = typeof item.title === 'string' ? item.title : typeof annotations?.title === 'string' ? annotations.title : null;
        found.set(item.name, {
          name: item.name,
          title: title?.trim().slice(0, 200) || null,
          description: typeof item.description === 'string' ? item.description.slice(0, 2_000) : null,
          inputSchema: isRecord(item.inputSchema) ? item.inputSchema : { type: 'object', properties: {} },
          ...(annotations ? { annotations } : {}),
        });
      }
      const following = result.nextCursor;
      if (typeof following !== 'string' || !following || following === cursor) break;
      cursor = following;
    }
    return [...found.values()];
  });
}
