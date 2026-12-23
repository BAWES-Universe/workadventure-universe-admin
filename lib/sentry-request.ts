/**
 * What an error report or a trace may say about a request: its method, its address without the query, and a short list
 * of harmless headers. Cookies, bodies, queries, every other header and the visitor's address are not sent.
 *
 * It is a list of what is kept, not of what is removed, so a header the app or a proxy adds later is left out too.
 */

const KEPT_HEADERS = new Set(['user-agent', 'content-type', 'content-length', 'accept', 'host']);

// Span and breadcrumb attributes (and anything somebody logged) that are a header, a body, a query or a visitor's address
const DROPPED_KEY =
  /^(?:http\.(?:request|response)\.(?:header|body)(?:\..*)?|(?:url|http)\.(?:query|fragment)|http\.client_ip|client\.(?:address|port)|user\.ip_address|(?:net|network)(?:\.sock)?\.peer\.(?:addr|address|ip)|ip_address|cookies?|set-cookie|authorization|proxy-authorization|x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip|forwarded|x-hub-signature(?:-256)?|query_string|request_body|response_body)$/i;

// Attributes whose whole value is one address
const ADDRESS_KEY = /^(?:url|url\.full|http\.url|http\.target|request_path)$/;

// An address inside a longer text (a span's name, an error's message): a full one, or a path that starts with a slash
const ADDRESS_IN_TEXT = /((?:\b[a-z][a-z0-9+.-]*:\/\/|(?:^|[^\w.])\/)[^\s?#"'`<>]*)[?#][^\s"'`<>]*/gi;

// Not read: the SDK's own working notes (they hold the live request), and code positions, which are not addresses
const NOT_READ = new Set(['sdkProcessingMetadata', 'stacktrace', 'debug_meta', 'sdk', 'modules']);

/** How deep a record is read. What is deeper is not sent. */
const MAX_DEPTH = 12;

/** The same text with the query and fragment cut from every address in it. */
export function withoutQueries(value: string): string {
  return value.replace(ADDRESS_IN_TEXT, '$1');
}

/** One address, cut at its first ? or #. */
function bareAddress(value: string): string {
  return value.split(/[?#]/, 1)[0];
}

function keptHeaders(headers: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => KEPT_HEADERS.has(name.toLowerCase())));
}

function clean(holder: Record<string, unknown>, depth: number, seen: WeakSet<object>): void {
  if (seen.has(holder)) return;
  seen.add(holder);
  for (const [key, value] of Object.entries(holder)) {
    if (depth === 0 && NOT_READ.has(key)) continue;
    if (key === 'stacktrace') continue;
    if (DROPPED_KEY.test(key)) {
      delete holder[key];
    } else if (typeof value === 'string' || value instanceof String) {
      // A log's message can be a String object. Only a changed text is written back
      const text = String(value);
      const cleaned = ADDRESS_KEY.test(key) ? bareAddress(text) : withoutQueries(text);
      if (cleaned !== text) holder[key] = cleaned;
    } else if (value !== null && typeof value === 'object') {
      // A copy: the same headers object can still be in use by the request being served
      const next = key === 'headers' && !Array.isArray(value) ? (holder[key] = keptHeaders(value)) : value;
      if (depth + 1 > MAX_DEPTH) holder[key] = '[too deep to read]';
      else clean(next as Record<string, unknown>, depth + 1, seen);
    }
  }
}

type Sent = {
  request?: { method?: string; url?: string; headers?: object };
  user?: { ip_address?: unknown };
  sdkProcessingMetadata?: { dynamicSamplingContext?: { transaction?: string } };
};

/**
 * For Sentry's beforeSend AND beforeSendTransaction: an event with a request's private parts left out, wherever they
 * are written. Error text, stack traces and route names stay.
 */
export function cleanSentryRequest<E extends object>(event: E): E {
  const record = event as Sent;
  if (record.request) {
    const { method, url, headers } = record.request;
    record.request = {
      ...(method === undefined ? {} : { method }),
      ...(url === undefined ? {} : { url: bareAddress(url) }),
      ...(headers === undefined ? {} : { headers: keptHeaders(headers) }),
    };
  }
  // The trace's name also travels in the envelope's header, which is written from here
  const trace = record.sdkProcessingMetadata?.dynamicSamplingContext;
  if (trace?.transaction) trace.transaction = withoutQueries(trace.transaction);
  clean(record as Record<string, unknown>, 0, new WeakSet());
  return event;
}
