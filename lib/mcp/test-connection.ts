import { decryptApiKey } from '@/lib/encryption';
import { extractErrorCode, readBodyWithLimit, truncateDetail, MAX_ERROR_BODY_BYTES, MAX_TOOL_PAGES, MCP_REQUEST_MS } from '@/lib/mcp/test-result';
import { isAllowedServerUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { headerProblem } from '@/lib/mcp/header-text';
import { keyHeaderFor } from '@/lib/mcp/key-header';
import { DOWN, readsAsRefusal, refusedAtTheDoor, refusedOnFailure, saysOnlyDown } from '@/lib/mcp/refusal';

interface McpToolDescriptor {
  name?: string;
  function?: { name?: string; description?: string };
  [key: string]: unknown;
}

/**
 * What one tool takes and gives back, by field name only (game #2006): the names of its inputs and which are required, and the
 * names of the fields of its structured answer when it declares them (`outputSchema`), else null. Never a default, an example or
 * a description of a field: the owner picks what other people may ask for from these names.
 */
export interface McpToolShape {
  name: string;
  description: string | null;
  inputs: { name: string; required: boolean }[];
  outputs: string[] | null;
}

export const MAX_SHAPE_FIELDS = 100;

/** The protocol headers of every request, and the only ones a request to another origin carries. */
const FIXED_HEADERS: Readonly<Record<string, string>> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

/** The version asked for, and the versions this check can speak: the one the app answers with is sent on every later request. */
const REQUESTED_PROTOCOL_VERSION = '2025-06-18';
const KNOWN_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

const allPropertyNames = (schema: unknown): string[] => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
  return Object.keys(properties);
};

const propertyNames = (schema: unknown): string[] | null => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return null;
  return Object.keys(properties).slice(0, MAX_SHAPE_FIELDS);
};

export function shapeOfTool(tool: McpToolDescriptor, name: string): McpToolShape {
  const input = (tool.inputSchema ?? (tool.function as { parameters?: unknown } | undefined)?.parameters) as { required?: unknown } | undefined;
  const required = Array.isArray(input?.required) ? input.required.filter((entry): entry is string => typeof entry === 'string') : [];
  const description = typeof tool.description === 'string' ? tool.description : typeof tool.function?.description === 'string' ? tool.function.description : null;
  // The size cut never drops a required input: a job that cannot be given what it must have could never be asked for. The required
  // ones come first, then as many of the others as fit.
  // A schema may require a field it does not declare in its properties: it is still an input the job must be given
  const declared = allPropertyNames(input);
  const all = [...declared, ...required.filter((field) => !declared.includes(field))];
  const mustHave = all.filter((field) => required.includes(field));
  const rest = all.filter((field) => !required.includes(field)).slice(0, Math.max(0, MAX_SHAPE_FIELDS - mustHave.length));
  const kept = new Set([...mustHave, ...rest]);
  return {
    name,
    description: description ? description.slice(0, 300) : null,
    inputs: all.filter((field) => kept.has(field)).map((field) => ({ name: field, required: required.includes(field) })),
    outputs: propertyNames(tool.outputSchema),
  };
}

/** The most of an event stream read while waiting for the answer: a server that never stops sending is cut off here. */
const MAX_STREAM_BYTES = 2 * 1024 * 1024;

/** The data of one event of an event stream: its `data:` lines joined with newlines (per the SSE spec), or null when it has none. */
function eventData(frame: string): string | null {
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  return dataLines.length > 0 ? dataLines.join('\n') : null;
}

/** The message in one event that answers the request with this id: notifications and answers to other requests are skipped. */
function answerIn(frame: string, expectedId: string): Record<string, unknown> | null {
  const data = eventData(frame);
  if (data === null) return null;
  try {
    const message = JSON.parse(data) as unknown;
    if (message && typeof message === 'object' && !Array.isArray(message) && (message as { id?: unknown }).id === expectedId) {
      return message as Record<string, unknown>;
    }
  } catch {
    // Not JSON: not an answer
  }
  return null;
}

/** Line endings of an event stream are \n, \r\n or \r: all read as \n, so events split the same way whichever a server sends. */
const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, '\n');

/**
 * What a person is told when the address they typed for a custom App is not an MCP server. This is the one screen where "MCP" is said (the
 * Advanced path, "Add a custom App"); plain short words, and never the answer of the address itself.
 */
export const NOT_AN_MCP_SERVER = {
  website: 'That’s a website, not an MCP server URL.',
  notReached: 'We couldn’t reach this MCP server. Check the URL is complete.',
  notMcp: 'This address answered, but it isn’t an MCP server.',
} as const;

/** Errors that mean the address could not be reached at all (no such name, refused, cut off, a certificate that does not fit), not that it answered. */
const UNREACHED_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'ERR_INVALID_URL']);
const UNREACHED_CERT = /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|HOSTNAME_MISMATCH)/;

function wasNotReached(error: Record<string, unknown>): boolean {
  const code = typeof error.code === 'string' ? error.code : '';
  if (UNREACHED_CODES.has(code) || UNREACHED_CERT.test(code)) return true;
  const message = typeof error.message === 'string' ? error.message : '';
  // The guard's own words for a name that does not resolve, and the platform's for an address that is not one
  return /^DNS resolution failed/.test(message) || (error.name === 'TypeError' && /Invalid URL/i.test(message));
}

const isWebPage = (contentType: string | null, text?: string): boolean => /text\/html|application\/xhtml/i.test(contentType ?? '') || (text !== undefined && /^\s*<(!doctype html|html|head|body)\b/i.test(text));

/**
 * Parse an MCP server HTTP response, handling both standard JSON-RPC and Streamable HTTP (SSE via text/event-stream) response
 * formats (Linear's MCP endpoint needs the second). In an event stream the answer is the message with the id of the request: a
 * notification the server sends first is not mistaken for it. An event stream is read as it arrives and closed once the answer is
 * in, so a server that keeps the stream open after answering does not hold the test until it times out.
 */
async function parseMcpResponseBody(response: Response, expectedId: string): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('text/event-stream') && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let read = 0;
    // A \r ends a line at once; a \n that follows it (in this chunk or the next) is the second half of \r\n and is dropped
    let afterCr = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        let piece = '';
        if (value) {
          read += value.byteLength;
          // The limit is kept before a chunk is decoded or split: a chunk that crosses it is not read at all
          if (read > MAX_STREAM_BYTES) break;
          piece = decoder.decode(value, { stream: true });
        }
        if (done) piece += decoder.decode();
        if (afterCr && piece.startsWith('\n')) {
          piece = piece.slice(1);
          afterCr = false;
        }
        if (piece) {
          afterCr = piece.endsWith('\r');
          buffer += normalizeNewlines(piece);
        }
        const frames = buffer.split('\n\n');
        // The last piece is an event not finished yet (or, at the end of the stream, the last one)
        const tail = frames.pop() ?? '';
        for (const frame of frames) {
          const answer = answerIn(frame, expectedId);
          if (answer) return answer;
        }
        if (done) {
          const last = answerIn(tail, expectedId);
          if (last) return last;
          break;
        }
        buffer = tail;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    throw new Error('No answer to the request found in the event stream');
  }

  // Read through the byte limit, not in full: an answer larger than it is refused, not parsed
  const text = await readBodyWithLimit(response, MAX_STREAM_BYTES + 1);
  if (Buffer.byteLength(text) > MAX_STREAM_BYTES) throw new Error('The answer of the app is larger than this check reads');
  // An event stream sent without its content type
  if (text.trimStart().startsWith('event:') || text.trimStart().startsWith('data:')) {
    for (const frame of normalizeNewlines(text).split('\n\n')) {
      const answer = answerIn(frame, expectedId);
      if (answer) return answer;
    }
    throw new Error('No answer to the request found in the event stream');
  }
  // A web page is said to be one; anything else that is not the answer to this request has fixed words too: the body of a reply that is not JSON is never quoted back
  if (isWebPage(contentType, text)) throw new Error(NOT_AN_MCP_SERVER.website);
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    throw new Error(NOT_AN_MCP_SERVER.notMcp);
  }
  if (!message || typeof message !== 'object' || Array.isArray(message) || (message as { id?: unknown }).id !== expectedId) {
    throw new Error(NOT_AN_MCP_SERVER.notMcp);
  }
  return message as Record<string, unknown>;
}

/** The credentials this test sends: the sign-in and the values of the custom headers. Whatever an app sends back is cleaned of them before anything is read from it, kept or cut. */
type Secrets = readonly string[];

function withoutSecrets(text: string, secrets: Secrets): string {
  let out = text;
  // A secret with a quote, a backslash or a slash is written differently inside a JSON answer (\" \\ \/), so those spellings go too
  const spellings = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    const json = JSON.stringify(secret).slice(1, -1);
    spellings.add(secret);
    spellings.add(json);
    spellings.add(json.replace(/\//g, '\\/'));
  }
  // Longest first, so a secret that holds another is removed whole
  for (const spelling of [...spellings].sort((a, b) => b.length - a.length)) out = out.split(spelling).join('[removed]');
  return out;
}

/**
 * The body of a failing answer, cleaned of the secrets before anything is read from it. A JSON body is cleaned in what it SAYS (its decoded text
 * values and names), not only in what it is written as: a secret with a quote in it is `abc\"def` in the written body, and is found again in the
 * decoded value the error code is taken from. What is kept is the cleaned body written out again; a body that is not JSON is cleaned as text.
 */
function cleanedBody(text: string, secrets: Secrets): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return withoutSecrets(text, secrets);
  }
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return withoutSecrets(value, secrets);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, inner]) => [withoutSecrets(name, secrets), clean(inner)]));
    return value;
  };
  return withoutSecrets(JSON.stringify(clean(parsed)), secrets);
}

/** Diagnostic fields carried from a failing HTTP response into the stored result. */
interface McpTestFailureDetail {
  status?: number;
  statusText?: string;
  errorCode?: string | null;
  wwwAuthenticate?: string | null;
  errorBody?: string | null;
  /** For a busy or gateway code only: whether the whole answer says nothing but that (see saysOnlyDown). Not stored. */
  downOnly?: boolean;
  /** Read from the whole body before it was cut: a call, or the door (opening and list), turned the caller away. Not stored. */
  refusedOnCall?: boolean;
  refusedAtDoor?: boolean;
}

/**
 * Normalise captured failure detail for storage. Nullable rather than absent so a
 * result stored before this change still renders (see lib/mcp/test-result).
 */
function failureFields(source: McpTestFailureDetail) {
  return {
    status: source.status ?? null,
    statusText: source.statusText ?? null,
    errorCode: source.errorCode ?? null,
    wwwAuthenticate: source.wwwAuthenticate ?? null,
    errorBody: source.errorBody ?? null,
    ...(source.downOnly === undefined ? {} : { downOnly: source.downOnly }),
    ...(source.refusedAtDoor ? { refusedAtDoor: true } : {}),
  };
}

/**
 * Build the failure payload for a response we could not use.
 *
 * A status text alone ("Unauthorized") never names the cause. The response body
 * carries the error code (e.g. `invalid_token`) and the WWW-Authenticate header
 * points at the resource-metadata document that explains the rejection. Both are
 * captured here — redacted and truncated — so the stored result can be diagnosed
 * later without reproducing the failure.
 */
async function describeFailure(
  response: Response,
  secrets: Secrets,
  responseBody?: string
): Promise<{
  success: false;
  error: string;
  status: number;
  statusText: string;
  errorCode: string | null;
  wwwAuthenticate: string | null;
  errorBody: string | null;
  downOnly?: boolean;
  refusedOnCall?: boolean;
  refusedAtDoor?: boolean;
}> {
  // Read through a byte cap: this is a server the operator configured but does not
  // control, and a failing endpoint that streams megabytes would otherwise be buffered
  // in full before truncateDetail ever sees it. Covers both failure call sites, the
  // direct response and the followed redirect, which both land here without a body.
  let whole = true;
  const read = responseBody ?? (await readBodyWithLimit(response, undefined, () => (whole = false)));
  const rawBody = withoutSecrets(read, secrets);
  // What is read out of the body is cleaned again: a secret written in JSON's own spelling is plain text once it is read out
  const readCode = extractErrorCode(rawBody);
  const errorCode = readCode === null ? null : withoutSecrets(readCode, secrets);
  // The reason phrase is chosen by the server, so it is stored text like any other and
  // goes through the same redact-then-truncate as the body and the challenge header: an
  // endpoint can echo credential material there, and it can be arbitrarily long. This
  // also sanitises the value embedded in `error`, which is what the panel displays.
  const statusText = truncateDetail(withoutSecrets(response.statusText, secrets)) || '';
  const error = `HTTP ${response.status}${statusText ? `: ${statusText}` : ''}${errorCode ? ` \u2014 ${errorCode}` : ''}`;
  return {
    success: false,
    error,
    // Judged here, before the body is cut to what is kept
    // Never for an answer that was not read to its end: what was left out may be about the caller
    // Read from the words as they came: taking a short secret out of "Invalid API key" can leave nothing that reads as a refusal.
    // Only the yes or no is kept
    ...(DOWN.has(response.status) ? { downOnly: whole && saysOnlyDown(error, read) } : {}),
    ...(refusedOnFailure(read, response.status) ? { refusedOnCall: true } : {}),
    ...(refusedAtTheDoor(read, response.status) ? { refusedAtDoor: true } : {}),
    status: response.status,
    statusText,
    errorCode,
    // Redact-then-truncate, like the body: the stored field is documented as redacted
    // and, unlike the body, it previously had no length cap either.
    wwwAuthenticate: truncateDetail(withoutSecrets(response.headers.get('www-authenticate') ?? '', secrets) || null),
    errorBody: truncateDetail(rawBody),
  };
}

/**
 * What a server's error answer says, as it came, bounded. Only for reading whether it is a refusal: it can hold the credentials, so it
 * is never kept or returned (rpcErrorText is).
 */
function rpcErrorHeard(error: unknown): string {
  const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined;
  return (typeof message === 'string' && message ? message : (JSON.stringify(error) ?? '')).slice(0, MAX_ERROR_BODY_BYTES);
}

/** The same, redacted and cut like every other text a server sends back: it may echo the credentials it was sent. */
function rpcErrorText(error: unknown, secrets: Secrets): string {
  const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined;
  // The message is cleaned as it reads; the JSON of the whole error is cleaned in its own spelling (the secret's JSON form), then again as text
  const text = typeof message === 'string' && message ? message : withoutSecrets(JSON.stringify(error), secrets);
  return truncateDetail(withoutSecrets(text, secrets).slice(0, MAX_ERROR_BODY_BYTES)) ?? 'unknown error';
}

/** Marks a list or opening that answered with an error whose words, in whole, turn the caller away. */
const doorMark = (error: unknown): { refusedAtDoor?: boolean } => (refusedAtTheDoor(rpcErrorHeard(error), undefined) ? { refusedAtDoor: true } : {});

/** Reads the answer of one tool call for whether the app accepted who asked. Its words are cleaned of the secrets like every other. */
function outcomeOfCall(answer: { success: boolean; data?: Record<string, unknown>; status?: number; errorBody?: string | null; refusedOnCall?: boolean }, secrets: Secrets): McpCallOutcome {
  if (!answer.success) {
    // 401 says who asked was not accepted. A 403 may be a permission for that one thing, so it counts only when the words say the key is wrong
    const refused = answer.status === 401 || !!answer.refusedOnCall || refusedOnFailure(answer.errorBody ?? '', answer.status);
    return { result: refused ? 'refused' : 'other', status: answer.status ?? null, errorBody: answer.errorBody ?? null };
  }
  const data = answer.data;
  if (data?.error) {
    return { result: readsAsRefusal(rpcErrorHeard(data.error)) ? 'refused' : 'other', errorBody: rpcErrorText(data.error, secrets) };
  }
  const result = data?.result as { isError?: unknown; content?: unknown } | undefined;
  if (!result || typeof result !== 'object') return { result: 'other' };
  if (result.isError !== true) return { result: 'ok' };
  const words = (Array.isArray(result.content) ? result.content : [])
    .map((item) => (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string' ? (item as { text: string }).text : ''))
    .join(' ')
    .trim();
  const cleaned = truncateDetail(withoutSecrets(words, secrets));
  return { result: readsAsRefusal(words) ? 'refused' : 'other', errorBody: cleaned };
}

/** How long closing a session may take, the whole of it: the check of the address, the name lookup and the request. */
const CLOSE_MS = 3000;

/** Closes the session a test opened. Never fails and never takes longer than CLOSE_MS, so a finished test is not held up by it. */
async function closeSession(session: { id: string; origin: string; url: string }, configuredUrl: string, headers: Record<string, string>, protocolVersion: string | null): Promise<void> {
  if (!isAllowedServerUrl(session.url)) return;
  const sameOrigin = new URL(configuredUrl).origin === session.origin;
  const closing = { ...(sameOrigin ? headers : FIXED_HEADERS), 'Mcp-Session-Id': session.id, ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}) };
  const control = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      control.abort();
      resolve();
    }, CLOSE_MS);
  });
  const closed = pinnedFetch(session.url, { method: 'DELETE', headers: closing, signal: control.signal }).then(
    (res) => res.body?.cancel().catch(() => undefined),
    () => undefined,
  );
  try {
    await Promise.race([closed.then(() => undefined), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** What one real call to the app came to. `refused`: the app did not accept who asked. `other`: it says nothing about that. */
export interface McpCallOutcome {
  result: 'ok' | 'refused' | 'other';
  status?: number | null;
  errorBody?: string | null;
}

// The app's label alone is its own word for itself: the name has to say reading too, and name nothing that changes things
const READING = new Set(['whoami', 'who', 'me', 'get', 'list', 'search', 'read', 'find', 'describe', 'show', 'fetch', 'count', 'view', 'lookup', 'ping']);
const CHANGING = new Set(['create', 'delete', 'remove', 'update', 'send', 'add', 'set', 'write', 'insert', 'upsert', 'execute', 'run', 'publish', 'generate', 'start', 'stop', 'cancel', 'reset', 'rotate', 'revoke', 'clear', 'purge', 'destroy', 'drop']);

/** Whether the name is a reading one: a reading word first (or second, after the app's own prefix) and no changing word. */
function namedAsReading(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.slice(0, 2).some((word) => READING.has(word)) && !words.some((word) => CHANGING.has(word));
}

/** A tool that only reads and needs nothing typed in: safe to call to see whether a key is accepted. */
function onlyReads(tool: McpToolDescriptor, shape: McpToolShape): boolean {
  const notes = tool.annotations as { readOnlyHint?: unknown; destructiveHint?: unknown } | undefined;
  return notes?.readOnlyHint === true && notes.destructiveHint !== true && namedAsReading(shape.name) && !shape.inputs.some((input) => input.required);
}

/** The tool to call among those that only read: one that asks who or what there is, when the app has one. */
const probeOf = (names: readonly string[]): string | undefined => names.find((name) => /^(whoami|who_am_i|me|get_me|get_current\w*|list[_-]\w*)$/i.test(name)) ?? names[0];

/**
 * Calls initialize and tools/list on an app's link with its stored sign-in (decrypted here only), through the same address guards at
 * every hop. With `call`, that tool is also called once, with nothing typed in, and `called` says whether the app accepted who asked.
 */
export async function testMcpConnection(
  server: { serverUrl: string; authType: string; authConfig: string | null; headers?: Record<string, string> | null; keyHeader?: string | null },
  options: { call?: string } = {},
): Promise<{
  success: boolean;
  toolCount: number;
  toolNames: string[];
  /** What each tool takes and gives back, by field name (see McpToolShape). */
  tools?: McpToolShape[];
  /** A tool that only reads and takes no input, when the app lists one (see onlyReads). */
  probe?: string;
  /** The words of the failed answer, read whole, turn the caller away (see refusedAtTheDoor). Not stored. */
  refusedAtDoor?: boolean;
  /** What the call asked for with `call` came to. */
  called?: McpCallOutcome;
  /** True when the app has more pages of tools than are read: the list is the first pages, not everything. */
  incomplete?: boolean;
  /** Something to say beside a result that worked (an app that names a protocol version this check does not know). */
  note?: string;
  error?: string;
  status?: number | null;
  statusText?: string | null;
  errorCode?: string | null;
  wwwAuthenticate?: string | null;
  errorBody?: string | null;
  downOnly?: boolean;
}> {
  // Decrypt authConfig if present
  let authValue: string | null = null;
  if (server.authConfig) {
    try {
      const decrypted = decryptApiKey(server.authConfig);
      if (server.authType === 'oauth') {
        // OAuth authConfig is JSON with an accessToken field
        try {
          const oauthConfig = JSON.parse(decrypted);
          // Reject OAuth configs without a usable access token
          if (!oauthConfig.accessToken) {
            return {
              success: false,
              toolCount: 0,
              toolNames: [],
              error: 'Reconnect required: no OAuth access token is stored for this connection.',
            };
          }
          authValue = oauthConfig.accessToken || null;
        } catch {
          return {
            success: false,
            toolCount: 0,
            toolNames: [],
            error: 'Invalid OAuth config — expected JSON with accessToken',
          };
        }
      } else {
        authValue = decrypted;
      }
    } catch (error) {
      return {
        success: false,
        toolCount: 0,
        toolNames: [],
        error: 'Failed to decrypt credentials — encryption key may be misconfigured',
      };
    }
  }

  // Build headers
  const headers: Record<string, string> = { ...FIXED_HEADERS };
  if ((server.authType === 'bearer' || server.authType === 'oauth') && authValue) {
    headers['Authorization'] = `Bearer ${authValue}`;
  }

  // Merge user-configured custom headers (e.g., multi-tenancy, versioning, Cloudflare bypass)
  if (server.headers) {
    for (const [key, value] of Object.entries(server.headers)) {
      if (typeof value === 'string') {
        headers[key] = value;
      }
    }
  }

  // The key goes under the App's own header name. An extra header of that name (any capitals) is what the person set for it, and stays.
  if (server.authType === 'api-key' && authValue) {
    const name = keyHeaderFor(server.serverUrl, server.keyHeader);
    if (!Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())) headers[name] = authValue;
  }

  const secrets: string[] = [authValue, ...Object.values(server.headers ?? {})].filter((value): value is string => typeof value === 'string' && value.length > 0);

  // Something saved earlier (or pasted before this check) with text that cannot be sent names the field, instead of the raw fetch error
  const unsendable = headerProblem({ authType: server.authType === 'oauth' ? 'bearer' : server.authType, authValue, headers: server.headers });
  if (unsendable) {
    return { success: false, toolCount: 0, toolNames: [], error: unsendable };
  }

  let session: { id: string; origin: string; url: string } | null = null;
  let protocolVersion: string | null = null;
  let unknownVersion: string | null = null;
  try {
    // SSRF guard: reject internal/private addresses before making network request
    if (!isAllowedServerUrl(server.serverUrl)) {
      return {
        success: false,
        toolCount: 0,
        toolNames: [],
        error: 'Server URL points to an internal or private address',
      };
    }

    // The DNS-level guard is part of every request (pinnedFetch): the name is resolved once, the addresses are checked, and the connection
    // is made to the checked address, so a name that changes its answer between a check and the request reaches nothing internal

    // The headers a redirect gets: all of them on the same origin (an authenticated /mcp that redirects to /mcp/ still needs its
    // sign-in), only the two that carry no secret and no session on any other origin (prevents leaking bearer tokens, API keys,
    // session ids and custom credential headers such as a Cloudflare service token to a redirect target)
    // The two that go everywhere are the fixed protocol values, not whatever a custom header replaced them with
    function headersForRedirect(from: string, to: string, h: Record<string, string>): Record<string, string> {
      if (new URL(from).origin === new URL(to).origin) return { ...h };
      return { ...FIXED_HEADERS };
    }

    // The session id goes only to the origin that issued it (the origin the answer to the first request came from), the negotiated
    // protocol version to every request: it carries nothing secret
    function withSession(url: string, h: Record<string, string>): Record<string, string> {
      const out = { ...h };
      for (const key of Object.keys(out)) {
        if (key.toLowerCase() === 'mcp-session-id' || key.toLowerCase() === 'mcp-protocol-version') delete out[key];
      }
      if (protocolVersion) out['MCP-Protocol-Version'] = protocolVersion;
      if (session && new URL(url).origin === session.origin) out['Mcp-Session-Id'] = session.id;
      return out;
    }

    // Helper to follow a redirect manually with SSRF validation before each hop
    async function followRedirect(url: string, headers: Record<string, string>, body: string, redirectCount = 0): Promise<{ response: Response; url: string }> {
      if (redirectCount > 5) {
        throw new Error('Too many redirects');
      }
      // Validate redirect target before following (prevents redirect-based SSRF)
      if (!isAllowedServerUrl(url)) {
        throw new Error('Server redirected to an internal or private address');
      }
      const res = await pinnedFetch(url, {
        method: 'POST',
        headers: withSession(url, headers),
        body,
        signal: AbortSignal.timeout(MCP_REQUEST_MS),
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          throw new Error('Redirect response missing Location header');
        }
        // Resolve relative redirects against the current URL
        const redirectUrl = new URL(location, url).toString();
        return followRedirect(redirectUrl, headersForRedirect(url, redirectUrl, headers), body, redirectCount + 1);
      }
      return { response: res, url };
    }

    // Helper to send a single MCP JSON-RPC POST request to the server URL,
    // handling redirects with SSRF-safe redirect validation.
    // A failed answer in words; a web page that has nothing at this address (not found, or no POST here) is a website, not a server that refused.
    // The same for the address asked and the one a redirect led to.
    async function describeStatusFailure(res: Response) {
      const failure = await describeFailure(res, secrets);
      return [404, 405, 410].includes(res.status) && isWebPage(res.headers.get('content-type'), failure.errorBody ?? '') ? { ...failure, error: NOT_AN_MCP_SERVER.website, plain: true } : failure;
    }

    async function sendMcpRequest(body: string, expectedId: string | null): Promise<{
      success: boolean;
      data?: Record<string, unknown>;
      headers?: Record<string, string>;
      /** The address the answer came from: after a redirect, not the address that was asked. */
      from?: string;
      error?: string;
      status?: number;
      statusText?: string;
      errorCode?: string | null;
      wwwAuthenticate?: string | null;
      errorBody?: string | null;
      /** `error` is words for the person as they are (no "Initialize failed" before them). */
      plain?: boolean;
    }> {
      const res = await pinnedFetch(server.serverUrl, {
        method: 'POST',
        headers: withSession(server.serverUrl, headers),
        body,
        signal: AbortSignal.timeout(MCP_REQUEST_MS),
      });

      // Handle redirect via the same SSRF-safe followRedirect
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          return {
            success: false,
            error: 'Redirect response missing Location header',
            status: res.status,
            // Second write site for this field, and the one that does not pass through
            // describeFailure: sanitise it here too rather than storing the raw phrase.
            statusText: truncateDetail(withoutSecrets(res.statusText, secrets)) ?? undefined,
            errorCode: null,
            wwwAuthenticate: null,
            errorBody: null,
          };
        }
        const redirectUrl = new URL(location, server.serverUrl).toString();
        // A redirect that cannot be followed (refused address, no answer) throws to the catch below, which words it and tells "not reached" apart
        const reached = await followRedirect(redirectUrl, headersForRedirect(server.serverUrl, redirectUrl, headers), body);
        const followed = reached.response;
        if (!followed.ok) return await describeStatusFailure(followed);
        const resHeaders: Record<string, string> = {};
        followed.headers.forEach((v: string, k: string) => { resHeaders[k] = v; });
        if (expectedId === null) await followed.body?.cancel().catch(() => undefined);
        return { success: true, data: expectedId === null ? {} : await parseMcpResponseBody(followed, expectedId), headers: resHeaders, from: reached.url };
      }

      if (!res.ok) {
        return await describeStatusFailure(res);
      }

      const resHeaders: Record<string, string> = {};
      res.headers.forEach((v: string, k: string) => { resHeaders[k] = v; });
      if (expectedId === null) await res.body?.cancel().catch(() => undefined);
      return { success: true, data: expectedId === null ? {} : await parseMcpResponseBody(res, expectedId), headers: resHeaders, from: server.serverUrl };
    }

    // Step 1: Initialize MCP session (required by MCP Streamable HTTP spec)
    const initResult = await sendMcpRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: REQUESTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: 'workadventure-mcp-test',
            version: '1.0.0',
          },
        },
      }),
      'init'
    );

    if (!initResult.success) {
      return {
        success: false,
        toolCount: 0,
        toolNames: [],
        error: initResult.plain ? initResult.error ?? NOT_AN_MCP_SERVER.website : `Initialize failed: ${initResult.error}`,
        ...failureFields(initResult),
      };
    }

    if (initResult.data?.error) {
      return {
        success: false,
        toolCount: 0,
        toolNames: [],
        error: `Initialize error: ${rpcErrorText(initResult.data.error, secrets)}`,
        ...failureFields(initResult),
        ...doorMark(initResult.data.error),
      };
    }

    // Per MCP Streamable HTTP spec, session ID is transmitted in the Mcp-Session-Id HTTP response header, not in the JSON body.
    // Check header first, then fall back to body for non-spec servers. It belongs to the origin the answer came from.
    const initResultBody = initResult.data?.result && typeof initResult.data.result === 'object' ? (initResult.data.result as { sessionId?: unknown; protocolVersion?: unknown }) : undefined;
    const sessionId = initResult.headers?.['mcp-session-id'] || (typeof initResultBody?.sessionId === 'string' ? initResultBody.sessionId : undefined);
    if (sessionId) session = { id: sessionId, origin: new URL(initResult.from ?? server.serverUrl).origin, url: initResult.from ?? server.serverUrl };
    // The version the app chose, when it is one this check knows; else none is sent and the app applies its own default. A version this check does
    // not know does not stop the check (the Test button is not what lets a Brick use the app, and what the app can do is still read): it is said
    // plainly beside the result, never passed over
    if (typeof initResultBody?.protocolVersion === 'string') {
      if (KNOWN_PROTOCOL_VERSIONS.has(initResultBody.protocolVersion)) protocolVersion = initResultBody.protocolVersion;
      else unknownVersion = truncateDetail(withoutSecrets(initResultBody.protocolVersion, secrets), 40) ?? 'unknown';
    }

    // The session is open: the server is told so (a server may wait for this before it lists anything). Its answer is empty
    // (202); one that refuses it is left to the list below, which shows any real refusal.
    await sendMcpRequest(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), null).catch(() => undefined);

    // Step 2: Call tools/list, every page of it
    const toolNames: string[] = [];
    const shapes: McpToolShape[] = [];
    const readers: string[] = [];
    const seenNames = new Set<string>();
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    let incomplete = false;
    for (let page = 1; page <= MAX_TOOL_PAGES; page += 1) {
      const resultResponse = await sendMcpRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          id: String(page),
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        }),
        String(page)
      );

      if (!resultResponse.success) {
        return {
          success: false,
          toolCount: 0,
          toolNames: [],
          error: resultResponse.error,
          ...failureFields(resultResponse),
        };
      }

      const data = resultResponse.data!;

      if (data?.error) {
        return {
          success: false,
          toolCount: 0,
          toolNames: [],
          error: `MCP error: ${rpcErrorText(data.error, secrets)}`,
          ...failureFields(resultResponse),
          ...doorMark(data.error),
        };
      }

      // The answer to the list has the list (an empty one is an app with no tools; no list is not), and each tool a name
      const result = data?.result;
      const tools = result && typeof result === 'object' ? (result as { tools?: unknown }).tools : undefined;
      if (!Array.isArray(tools)) {
        return { success: false, toolCount: 0, toolNames: [], error: 'The app did not answer the list of what it can do' };
      }
      for (const tool of tools as McpToolDescriptor[]) {
        const named = tool && typeof tool === 'object' ? (tool.name ?? tool.function?.name) : undefined;
        if (typeof named !== 'string' || !named.trim()) {
          return { success: false, toolCount: 0, toolNames: [], error: 'The app sent a tool without a name' };
        }
        if (!seenNames.has(named)) {
          seenNames.add(named);
          toolNames.push(named);
          const shape = shapeOfTool(tool, named);
          shapes.push(shape);
          if (onlyReads(tool, shape)) readers.push(named);
        }
      }
      const next = (result as { nextCursor?: unknown }).nextCursor;
      if (typeof next !== 'string' || !next) break;
      // A page is still offered but is not read (a cursor already followed, or past the last page that is read): the list says so
      // rather than pass for everything
      if (seenCursors.has(next) || page === MAX_TOOL_PAGES) {
        incomplete = true;
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }
    // One real call, when asked: what the list alone cannot show is whether the app accepts who is asking
    let called: McpCallOutcome | undefined;
    // Only a tool that still only reads is called: the list is read anew, and the tool may have changed since it was picked
    if (options.call && !readers.includes(options.call)) called = { result: 'other' };
    else if (options.call) {
      try {
        const answer = await sendMcpRequest(JSON.stringify({ jsonrpc: '2.0', id: 'call', method: 'tools/call', params: { name: options.call, arguments: {} } }), 'call');
        called = outcomeOfCall(answer, secrets);
      } catch {
        called = { result: 'other' };
      }
    }
    const probe = probeOf(readers);
    return {
      success: true,
      toolCount: toolNames.length,
      toolNames,
      tools: shapes,
      ...(probe ? { probe } : {}),
      ...(called ? { called } : {}),
      ...(incomplete ? { incomplete: true } : {}),
      ...(unknownVersion ? { note: `The app answered with protocol version ${unknownVersion}, which this check does not know. What it can do was read anyway.` } : {}),
    };
  } catch (error: unknown) {
    const err = error as Record<string, unknown>;
    if (err.name === 'AbortError' || err.name === 'TimeoutError') {
      return {
        success: false,
        toolCount: 0,
        toolNames: [],
        error: 'Connection timed out after 10 seconds',
      };
    }
    if (wasNotReached(err)) return { success: false, toolCount: 0, toolNames: [], error: NOT_AN_MCP_SERVER.notReached };
    return {
      success: false,
      toolCount: 0,
      toolNames: [],
      error: typeof err.message === 'string' ? truncateDetail(withoutSecrets(err.message, secrets)) ?? 'Connection failed' : 'Connection failed',
    };
  } finally {
    // The session that was opened is closed, so an app that keeps sessions until they expire does not keep one for every test. It is closed at the
    // address that opened it (after a redirect that is not the one configured). The sign-in goes only when that address is on the origin the app was
    // configured with; any other origin gets its own session id and the version, nothing else.
    if (session) await closeSession(session, server.serverUrl, headers, protocolVersion);
  }
}
