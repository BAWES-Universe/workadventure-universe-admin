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

// An address inside a longer text is looked for one run at a time (up to a space, a double quote or an angle bracket),
// so a long text costs the same per letter as a short one. A header is sent by anyone, signed in or not
const PIECE = /[^\s"`<>]+/g;

// The name and password written into an address
const SIGN_IN = /\/\/[^\s/?#"`<>]*@/g;

// A query or fragment that names a value (?key=). Linear: one try stops at the next mark
const NAMED_VALUE = /[?#][^?#=]*=/;

// Who a person is, written into any text, addresses included: an email address, or a chat id
// (@sara_example.test:chat.example.test), plain or encoded. A chat id is made from the email. Both need a domain that
// ends in letters, so @scope/pkg@1.2.3 is left alone; every part has a longest length, so a long text stays cheap
const CHAT_ID =
  /(?:@|%40)[\w.=+-]{1,128}(?::|%3A)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?::\d{1,5}|%3A\d{1,5})?/gi;
const EMAIL = /[\w.+%-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/gi;

/** The longest a kept header is sent. */
const MAX_HEADER = 500;

// Not read: the SDK's own working notes (they hold the live request), and code positions, which are not addresses
const NOT_READ = new Set(['sdkProcessingMetadata', 'stacktrace', 'debug_meta', 'sdk', 'modules']);

/** How deep a record is read. What is deeper is not sent. */
const MAX_DEPTH = 12;

/**
 * A run of text without its tail: from the first ? or # after a slash, or from one that names a value, slash or not. A
 * mark with nothing after it ends a sentence, and stays.
 */
function withoutTail(piece: string): string {
  const slash = piece.indexOf('/');
  const afterSlash = slash < 0 ? -1 : piece.slice(slash).search(/[?#]/);
  const marks = [afterSlash < 0 ? -1 : slash + afterSlash, piece.search(NAMED_VALUE)];
  const cut = Math.min(...marks.filter((mark) => mark >= 0 && mark < piece.length - 1));
  return cut === Infinity ? piece : piece.slice(0, cut);
}

/** The same text with the query, fragment and any name and password cut from every address in it. */
export function withoutQueries(value: string): string {
  return value.replace(SIGN_IN, '//').replace(PIECE, withoutTail);
}

/** The same text with every email address and chat id in it masked. */
export function withoutPeople(value: string): string {
  return value.replace(CHAT_ID, '[chat id]').replace(EMAIL, '[email]');
}

/** One address, cut at its first ? or #, without any name and password. */
function bareAddress(value: string): string {
  return value.replace(SIGN_IN, '//').split(/[?#]/, 1)[0];
}

function keptHeaders(headers: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => KEPT_HEADERS.has(name.toLowerCase()))
      .map(([name, value]) => [name, typeof value === 'string' ? value.slice(0, MAX_HEADER) : value]),
  );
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
      const cleaned = withoutPeople(ADDRESS_KEY.test(key) ? bareAddress(text) : withoutQueries(text));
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
  if (trace?.transaction) trace.transaction = withoutPeople(withoutQueries(trace.transaction));
  clean(record as Record<string, unknown>, 0, new WeakSet());
  return event;
}

/**
 * Sentry keeps the last console lines as breadcrumbs and sends them with every error. A line can hold what somebody
 * wrote, an email or a token, so none are kept: errors still carry their stack.
 */
export function withoutConsoleLines<Breadcrumb extends { category?: string }>(breadcrumb: Breadcrumb): Breadcrumb | null {
  return breadcrumb.category === 'console' ? null : breadcrumb;
}
