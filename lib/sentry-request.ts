/**
 * What an error report or a trace may say about a request: its method, its address without the query, and a short list
 * of harmless headers. Cookies, bodies, queries, every other header and the visitor's address are not sent.
 *
 * It is a list of what is kept, not of what is removed, so a header the app or a proxy adds later is left out too.
 */
import { withoutCredentialText, withoutQuotedSecrets } from './sentry-credentials';

const KEPT_HEADERS = new Set(['user-agent', 'content-type', 'content-length', 'accept', 'host']);

// Span and breadcrumb attributes (and anything somebody logged) that are a header, a body, a query or a visitor's address
const DROPPED_KEY =
  /^(?:http\.(?:request|response)\.(?:header|body)(?:\..*)?|(?:url|http)\.(?:query|fragment)|http\.client_ip|client\.(?:address|port)|user\.ip_address|(?:net|network)(?:\.sock)?\.peer\.(?:addr|address|ip)|ip_address|cookies?|set-cookie|authorization|proxy-authorization|x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip|forwarded|x-hub-signature(?:-256)?|query_string|body|request_?body|response_?body)$/i;

// Attributes whose whole value is one address
const ADDRESS_KEY = /^(?:url|url\.full|http\.url|http\.target|request_path)$/;

// An address inside a longer text is looked for one run at a time (up to a space, a double quote or an angle bracket),
// so a long text costs the same per letter as a short one. A header is sent by anyone, signed in or not
const PIECE = /[^\s"`<>]+/g;

// The name and password written into an address
const SIGN_IN = /\/\/[^\s/?#"`<>]*@/g;
// A line of source or a JSON text writes slashes and letters as escapes: \/ \u002f \x2f p\x41ss, escaped once or more
const SOURCE_ESCAPE = /\\{1,8}(?:u([0-9a-f]{4})|x([0-9a-f]{2})|([^\s\\]))/gi;

// A query or fragment that names a value (?key=). Linear: one try stops at the next mark
const NAMED_VALUE = /[?#][^?#=]*=/;

// Who a person is, written into any text, addresses included: an email address, or a chat id
// (@sara_example.test:chat.example.test), plain, encoded or encoded twice. A chat id is made from the email; its server is
// a host name, an IPv4 address or a bracketed IPv6 address. An email needs a domain that ends in letters, so pkg@1.2.3 is
// left alone. The domain and its ending may be in any script (مثال.موقع), encoded more than once too. The name in front may
// hold any letter and signs like ' (o'neil), but nothing that ends a word in an address or a log line. Every part has a
// longest length, so a long text stays cheap. The chat id's name can be long: each try stops at the next @, so no letter
// is read twice
const CHAT_ID =
  /(?:@|%(?:25){0,3}40)(?:[^\s:@%"<>()[\]{}\\,;?#/]|%(?!(?:25){0,3}(?:3A|40))[0-9A-F]{2}){1,2048}(?::|%(?:25){0,3}3A)(?:(?:\[|%(?:25){0,3}5B)(?:[0-9A-F.:]|%(?:25){0,3}3A){2,45}(?:\]|%(?:25){0,3}5D)|(?:[\p{L}\p{M}\p{N}-]|%(?:25){0,3}[89A-F][0-9A-F]){1,63}(?:\.(?:[\p{L}\p{M}\p{N}-]|%(?:25){0,3}[89A-F][0-9A-F]){1,63}){0,8})(?:(?::|%(?:25){0,3}3A)\d{1,5})?/giu;
const EMAIL =
  /[^\s:@"<>()[\]{}\\,;?#/=]{1,64}(?:@|%(?:25){0,3}40)(?:[\p{L}\p{M}\p{N}-]|%(?:25){0,3}[89A-F][0-9A-F]){1,63}(?:\.(?:[\p{L}\p{M}\p{N}-]|%(?:25){0,3}[89A-F][0-9A-F]){1,63}){0,8}\.(?:[\p{L}\p{M}]|%(?:25){0,3}[89A-F][0-9A-F]){2,72}/giu;

// What the name in front of an email may hold. An encoded letter takes three characters or more, so a name can be longer
// than EMAIL reads at once, and the rest of it is picked up from here
const NAME_CHAR = /[^\s:@"<>()[\]{}\\,;?#/=]/;

// An escaped letter, digit, - . _ or ~ means the same written out, encoded once or several times over, so
// sara%40%65xample.test and sara%2540%2565xample.test are emails too
const PLAIN_ESCAPE = /%(?:25){0,3}(2[DE]|3[0-9]|4[1-9A-F]|5[0-9AF]|6[1-9A-F]|7[0-9AE])/gi;

/** The longest a kept header is sent. */
const MAX_HEADER = 500;

// Not read: the SDK's own working notes (they hold the live request) and its lists of builds and packages
const NOT_READ = new Set(['sdkProcessingMetadata', 'debug_meta', 'sdk', 'modules']);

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

// What an escape stands for. \n is read as an n: it may be a password's own backslash, and an address written with plain
// slashes is cut across it too
function readEscape(_escape: string, four?: string, two?: string, one = ''): string {
  const code = four ?? two;
  if (code) return String.fromCharCode(parseInt(code, 16));
  return one;
}

// Takes the name and password out of every address, then looks again with the escapes read. Run by run: the rest of
// the text keeps its escapes, or a quote inside a token's value would seem to end it
function withoutSignIn(text: string): string {
  const cut = text.replace(SIGN_IN, '//');
  if (!cut.includes('\\')) return cut;
  return cut.replace(PIECE, (piece) => {
    if (!piece.includes('\\')) return piece;
    const plain = piece.replace(SOURCE_ESCAPE, readEscape);
    const hidden = plain.replace(SIGN_IN, '//');
    return hidden === plain ? piece : hidden;
  });
}

/** The same text with the query, fragment and any name and password cut from every address in it. */
export function withoutQueries(value: string): string {
  return withoutQuotedSecrets(withoutSignIn(value)).replace(PIECE, withoutTail);
}

/**
 * Both are looked for in the same text and the places they cover are joined: in sara@example.test:443 the chat id rule
 * finds @example.test:443, and masking that first would leave sara behind.
 */
function masked(text: string): string {
  const found: [number, number, string][] = [];
  let taken = 0;
  for (const match of text.matchAll(CHAT_ID)) {
    let start = match.index ?? 0;
    const end = start + match[0].length;
    // A name written against it goes too: sara@localhost:443 is no chat id, and sara must not be left behind
    while (start > taken && NAME_CHAR.test(text[start - 1])) start--;
    found.push([start, end, '[chat id]']);
    taken = end;
  }
  let read = 0;
  for (const match of text.matchAll(EMAIL)) {
    let start = match.index ?? 0;
    const end = start + match[0].length;
    // Back to where the name begins, never past the address before, so the text is walked once
    while (start > read && NAME_CHAR.test(text[start - 1])) start--;
    found.push([start, end, '[email]']);
    read = end;
  }
  if (found.length === 0) return text;
  // Where both begin together it is an email, and is named one
  found.sort((a, b) => a[0] - b[0] || Number(a[2] === '[chat id]') - Number(b[2] === '[chat id]'));
  let out = '';
  let done = 0;
  for (const [start, end, mask] of found) {
    if (start >= done) out += text.slice(done, start) + mask;
    done = Math.max(done, end);
  }
  return out + text.slice(done);
}

/** The same text with every email address and chat id in it masked. */
export function withoutPeople(value: string): string {
  const plain = value.includes('%')
    ? value.replace(PLAIN_ESCAPE, (_escape, code: string) => String.fromCharCode(parseInt(code, 16)))
    : value;
  const hidden = masked(plain);
  // A text that names nobody stays as it was written
  return hidden === plain ? value : hidden;
}

/** One address, cut at its first ? or #, without any name and password. */
function bareAddress(value: string): string {
  return withoutSignIn(value).split(/[?#]/, 1)[0];
}

// Masked before it is cut: a cut can leave the front of an email or a token with too little after it to be known as one
function cutHeader(value: string): string {
  return withoutCredentialText(withoutPeople(withoutQueries(value))).slice(0, MAX_HEADER);
}

function keptHeaders(headers: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => KEPT_HEADERS.has(name.toLowerCase()))
      .map(([name, value]) => [name, typeof value === 'string' ? cutHeader(value) : value]),
  );
}

// The SDK writes a package's file as @prisma.client.runtime:library (its folders with dots, then the file's name), which
// reads like a chat id, and Sentry groups errors by it. Only a name that ends in the frame's own file is read that way
function namesTheFile(module: string, filename: unknown): boolean {
  const colon = module.lastIndexOf(':');
  if (colon < 0 || typeof filename !== 'string') return false;
  const file = filename.slice(Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1);
  const name = module.slice(colon + 1);
  return name === file || name === file.replace(/\.[cm]?js$/, '');
}

// In a stack frame a ? is code, not a query: only who a person is, and a name and password in an address, are taken out
function clean(holder: Record<string, unknown>, depth: number, seen: WeakSet<object>, inStack = false): void {
  if (seen.has(holder)) return;
  seen.add(holder);
  for (const [key, value] of Object.entries(holder)) {
    if (depth === 0 && NOT_READ.has(key)) continue;
    if (DROPPED_KEY.test(key)) {
      delete holder[key];
    } else if (typeof value === 'string' || value instanceof String) {
      // A log's message can be a String object. Only a changed text is written back
      const text = String(value);
      let cleaned: string;
      if (inStack && key === 'module' && namesTheFile(text, holder.filename)) {
        cleaned = withoutSignIn(text).split(':').map(withoutPeople).join(':');
      } else if (inStack) {
        cleaned = withoutPeople(withoutSignIn(text));
      } else {
        cleaned = withoutPeople(ADDRESS_KEY.test(key) ? bareAddress(text) : withoutQueries(text));
      }
      if (cleaned !== text) holder[key] = cleaned;
    } else if (value !== null && typeof value === 'object') {
      // A copy: the same headers object can still be in use by the request being served
      const next = key === 'headers' && !Array.isArray(value) ? (holder[key] = keptHeaders(value)) : value;
      if (depth + 1 > MAX_DEPTH) holder[key] = '[too deep to read]';
      else clean(next as Record<string, unknown>, depth + 1, seen, inStack || key === 'stacktrace');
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
  // The trace's name also travels in the envelope's header, which is written from here. A copy: the SDK still holds the other
  const metadata = record.sdkProcessingMetadata;
  const trace = metadata?.dynamicSamplingContext;
  if (trace?.transaction) {
    const transaction = withoutCredentialText(withoutPeople(withoutQueries(trace.transaction)));
    record.sdkProcessingMetadata = { ...metadata, dynamicSamplingContext: { ...trace, transaction } };
  }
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
