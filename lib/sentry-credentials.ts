/**
 * What an error report or a trace never carries, in the browser and on the server: sign-in tokens and keys, cookies,
 * and email addresses. Sentry's SDK attaches headers, cookies, bodies and addresses with their query strings, and any
 * text in an event can quote one.
 */
const FILTERED = '[Filtered]';
const EMAIL_FILTERED = '[email]';

/** The name of a header, field or query parameter whose value is a credential. */
const SECRET_NAME = /authorization|cookie|password|secret|token|api[-_]?key|sec[-_]websocket[-_](key|protocol)/i;

/** A number is kept under such a name only when it counts tokens (`input_tokens`): a password can be all digits. */
const TOKEN_COUNT = /tokens|token[-_.]?count/i;

/**
 * `token=…` in an address or a query string, encoded or not; `code` is the one-time code of a sign-in. A `%26` is part of the
 * value, except where the pair was itself written in codes (`token%3D…`) and another such pair follows it (`%26page%3D2`).
 */
const SECRET_PARAM =
  /((?:^|[?&;#]|%3F|%26|%23)(?:[\w.[\]-]{0,64}(?:token|secret|password|api[-_]?key)[\w.[\]-]{0,64}|code|key)=)(?:(?!\\{1,8}["'])[^&#;\s"'])+/gi;
const ENCODED_SECRET_PARAM =
  /((?:^|[?&;#]|%3F|%26|%23)(?:[\w.[\]-]{0,64}(?:token|secret|password|api[-_]?key)[\w.[\]-]{0,64}|code|key)%3D)(?:(?!%26(?:[\w.[\]-]|%(?!3[DF]|2[36])[0-9a-f]{2}){1,64}%3D|\\{1,8}["'])[^&#;\s"'])+/gi;

/** `"token":"…"` in a body that is kept as text. */
const SECRET_JSON_FIELD = /("[\w.-]{0,64}(?:token|secret|password|api[-_]?key|authorization)[\w.-]{0,64}"\s*:\s*")(?:[^"\\]|\\.)*/gi;

/** The same written another way: `authorization: 'value'`, `token="value"`, or JSON with its quotes escaped. */
const SECRET_QUOTED =
  /((?:authorization|cookie|password|secret|token|api[-_]?key)[\w.-]{0,64}\\{0,3}['"]?\s{0,8}(?:[:=]|%3D)\s{0,8}\\{0,3}['"])(?:[^'"\\]|\\(?!\\{0,3}['"]))+/gi;

/**
 * The same value read on to a quote of the kind that opened it (`"it's secret"`), or to the end of a text cut off before
 * it. After the rule above, never instead of it: with quotes that do not pair up, that one takes out what this would leave.
 * A quote right after a `=` or a `:` opens the next value and ends none, so it is read past.
 */
const SECRET_CLOSED =
  /((?:authorization|cookie|password|secret|token|api[-_]?key)[\w.-]{0,64}\\{0,3}['"]?\s{0,8}(?:[:=]|%3D)\s{0,8}\\{0,3}(['"]))(?:(?!\2)[^\\]|\\(?!\\{0,3}\2)|(?<=(?:[:=]|%3D)\s{0,8})\\{0,3}\2)+(?=\\{0,3}\2|$)/gi;

const BEARER = /\b(Bearer\s+)[\w.~+/=-]{8,}/gi;

/** `"password":1234`: a number under a secret name in such a body, escaped quotes too. */
const SECRET_JSON_NUMBER =
    /(\\{0,3}"([\w.-]{0,64}(?:token|secret|password|api[-_]?key|authorization|cookie)[\w.-]{0,64})\\{0,3}"\s{0,8}:\s{0,8})-?\d[\d.eE+-]*/gi;

/** A header quoted in a message with no quotes of its own: `Authorization: Basic …` or a bare token, `cookie: a=b; c=d`. */
const AUTHORIZATION_TEXT =
    /(authorization\s{0,8}[:=]\s{0,8})(?:(?:digest|hawk|oauth|aws4-hmac-sha256)\s+[^\r\n]+|(?:basic|bearer|bot|token|apikey|negotiate|ntlm)\s+[\w.~+/=-]+|[\w.~+/=-]{8,})/gi;

const COOKIE_TEXT = /(cookie\s{0,8}:\s{0,8})[^\s;="'\\]{1,128}=(?:[^\r\n"'\\]|(?<==)"[^"\r\n\\,;]*")*/gi;

/** An address needs a domain that ends in letters, so `package@1.2.3` is left alone. */
const EMAIL = /[\w.+%-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;

/** How deep an event is read. What is deeper is not sent, rather than sent unread. */
const MAX_DEPTH = 12;

/** A parameter's name may be written in `%` codes (`access%5Ftoken=`): found up to its value, then read as the plain one. */
const ENCODED_NAME =
  /(?:^|[?&;#]|%3F|%26|%23)([\w.[\]-]{0,64}%(?!3[DF]|2[36])[0-9a-f]{2}(?:[\w.[\]-]|%(?!3[DF]|2[36])[0-9a-f]{2}){0,64})(?:=|%3D)/gi;
const NAMES_A_SECRET = /token|secret|password|api[-_]?key|^code$|^key$/i;
/** A value, from where its name ends: the same two ways as above, by how its `=` was written. */
const PARAM_VALUE = /(?:(?!\\{1,8}["'])[^&#;\s"'])+/y;
const ENCODED_PARAM_VALUE = /(?:(?!%26(?:[\w.[\]-]|%(?!3[DF]|2[36])[0-9a-f]{2}){1,64}%3D|\\{1,8}["'])[^&#;\s"'])+/y;
/** The same value written in quotes (`pass%77ord="…"`): its opening quote, then what `SECRET_QUOTED` takes. */
const OPENING_QUOTE = /\s{0,8}\\{0,3}['"]/y;
const QUOTED_VALUE = /(?:[^'"\\]|\\(?!\\{0,3}['"]))+/y;
const CLOSED_VALUE = /(?<=(['"]))(?:(?!\1)[^\\]|\\(?!\\{0,3}\1)|(?<=(?:[:=]|%3D)\s{0,8})\\{0,3}\1)+(?=\\{0,3}\1|$)/iy;

/** A name written in `%` codes, as it reads. */
const readName = (name: string) =>
  name.replace(/%([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));

/** `pass%77ord="…"`, by `QUOTED_VALUE` and then by `CLOSED_VALUE`: with the other quoted secrets, before a parameter's value can take the name in front of the quote. */
function withoutEncodedQuoted(text: string, quoted: RegExp): string {
  if (!text.includes('%')) return text;
  let out = '';
  let from = 0;
  for (const found of text.matchAll(ENCODED_NAME)) {
    OPENING_QUOTE.lastIndex = (found.index ?? 0) + found[0].length;
    if (OPENING_QUOTE.lastIndex < from || !NAMES_A_SECRET.test(readName(found[1])) || !OPENING_QUOTE.test(text)) continue;
    const start = (quoted.lastIndex = OPENING_QUOTE.lastIndex);
    if (!quoted.test(text)) continue;
    out += text.slice(from, start) + FILTERED;
    from = quoted.lastIndex;
  }
  return out + text.slice(from);
}

function withoutEncodedSecrets(text: string): string {
  if (!text.includes('%')) return text;
  let out = '';
  let from = 0;
  for (const found of text.matchAll(ENCODED_NAME)) {
    const start = (found.index ?? 0) + found[0].length;
    const name = readName(found[1]);
    const value = found[0].endsWith('=') ? PARAM_VALUE : ENCODED_PARAM_VALUE;
    value.lastIndex = start;
    if (start < from || !NAMES_A_SECRET.test(name) || !value.test(text)) continue;
    out += text.slice(from, start) + FILTERED;
    from = value.lastIndex;
  }
  return out + text.slice(from);
}

/** The secrets that end at a quote or a space. Before anything cuts or replaces the address in front: it holds the name they go by. */
export function withoutQuotedSecrets(value: string): string {
  // Every quoted value up to the first quote, before any is read on to its own: reading on can take the name of the next one
  const text = withoutEncodedQuoted(value, QUOTED_VALUE)
    .replace(SECRET_JSON_FIELD, `$1${FILTERED}`)
    .replace(SECRET_QUOTED, `$1${FILTERED}`);
  return withoutEncodedQuoted(text, CLOSED_VALUE)
    .replace(SECRET_CLOSED, `$1${FILTERED}`)
    .replace(SECRET_JSON_NUMBER, (all, before: string, name: string) => (TOKEN_COUNT.test(name) ? all : `${before}${FILTERED}`))
    .replace(BEARER, `$1${FILTERED}`)
    .replace(AUTHORIZATION_TEXT, `$1${FILTERED}`)
    .replace(COOKIE_TEXT, `$1${FILTERED}`);
}

export function withoutCredentialText(value: string): string {
  return withoutEncodedSecrets(withoutQuotedSecrets(value))
    .replace(SECRET_PARAM, `$1${FILTERED}`)
    .replace(ENCODED_SECRET_PARAM, `$1${FILTERED}`)
    .replace(EMAIL, EMAIL_FILTERED);
}

function clean(holder: Record<string, unknown>, depth: number, seen: WeakSet<object>): void {
  if (seen.has(holder)) return;
  seen.add(holder);
  for (const [key, value] of Object.entries(holder)) {
    // The SDK's own working notes: it removes them itself and never sends them
    if (depth === 0 && key === 'sdkProcessingMetadata') continue;
    if (value === null || value === undefined) continue;
    if (SECRET_NAME.test(key) && typeof value !== 'boolean' && !(typeof value === 'number' && TOKEN_COUNT.test(key))) {
      holder[key] = FILTERED;
    } else if (typeof value === 'string' || value instanceof String) {
      // A String object is text too: its letters cannot be written one by one
      holder[key] = withoutCredentialText(String(value));
    } else if (typeof value === 'object') {
      if (depth >= MAX_DEPTH) holder[key] = '[too deep to read]';
      else clean(value as Record<string, unknown>, depth + 1, seen);
    }
  }
}

/** For Sentry's beforeSend and beforeSendTransaction: the event with all of the above taken out. */
export function withoutCredentials<E extends object>(event: E): E {
  clean(event as Record<string, unknown>, 0, new WeakSet());
  return event;
}
