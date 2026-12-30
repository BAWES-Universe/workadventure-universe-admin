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
  signal?: AbortSignal;
}

interface Session {
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Opens a session, runs `work` in it and closes it. */
export async function withAppServer<T>(server: AppServer, options: McpOptions, work: (session: Session) => Promise<T>): Promise<T> {
  if (!isAllowedServerUrl(server.url) || new URL(server.url).protocol !== 'https:') throw new McpCallError('unreached');
  const origin = new URL(server.url).origin;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (server.key && server.authType === 'bearer') headers.Authorization = `Bearer ${server.key}`;
  if (server.key && server.authType === 'api-key') headers['X-API-Key'] = server.key;
  let address = server.url;
  let next = 0;

  const post = async (body: string): Promise<Response> => {
    for (let hop = 0; hop <= 3; hop++) {
      let response: Response;
      try {
        response = await pinnedFetch(address, { method: 'POST', headers, body, signal });
      } catch {
        throw new McpCallError('unreached');
      }
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      const target = location ? new URL(location, address) : null;
      // Only on the same origin: the key never follows a redirect anywhere else
      if (!target || target.origin !== origin) throw new McpCallError('not_mcp');
      address = target.toString();
    }
    throw new McpCallError('not_mcp');
  };

  const refuse = async (response: Response): Promise<never> => {
    await response.body?.cancel().catch(() => undefined);
    throw new McpCallError(response.status === 401 || response.status === 403 ? 'unauthorized' : response.status === 404 || response.status === 405 ? 'not_mcp' : 'error');
  };

  const read = async (response: Response, id: string): Promise<Record<string, unknown>> => {
    let message: Record<string, unknown>;
    try {
      message = await parseMcpResponseBody(response, id, MAX_ANSWER_BYTES);
    } catch {
      // Cut off or too large after the request was sent: it may have run, which only the caller can decide about
      throw new McpCallError(signal.aborted ? 'unreached' : 'not_mcp');
    }
    if (message.error !== undefined) throw new McpCallError('error');
    if (!isRecord(message.result)) throw new McpCallError('not_mcp');
    return server.key ? (JSON.parse(withoutSecrets(JSON.stringify(message.result), [server.key])) as Record<string, unknown>) : message.result;
  };

  const request: Session['request'] = async (method, params) => {
    const id = `orbit-${++next}`;
    const response = await post(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    if (!response.ok) return refuse(response);
    return read(response, id);
  };

  // Initialize first (required by the protocol); the session id and the version it answers with go on every later request
  const opening = await post(
    JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'universe-orbit', version: '1.0.0' } } }),
  );
  if (!opening.ok) await refuse(opening);
  const sessionId = opening.headers.get('mcp-session-id');
  const opened = await read(opening, 'init');
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (typeof opened.protocolVersion === 'string' && KNOWN_VERSIONS.has(opened.protocolVersion)) headers['MCP-Protocol-Version'] = opened.protocolVersion;
  const notified = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await notified.body?.cancel().catch(() => undefined);

  try {
    return await work({ request });
  } finally {
    if (sessionId) {
      // Best effort: a finished call is never held up by it
      await pinnedFetch(address, { method: 'DELETE', headers, signal: AbortSignal.timeout(CLOSE_MS) }).then(
        (response) => response.body?.cancel().catch(() => undefined),
        () => undefined,
      );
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
