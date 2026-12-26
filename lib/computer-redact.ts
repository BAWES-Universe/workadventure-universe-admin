/**
 * What a computer job may say about the step it is on, made safe to store and show. A label is the agent's own words (or a line the runner took from it), and a runner that
 * could not name the step may have sent a raw machine command instead: `T=cjt_… + 7 commands`, a curl with its Authorization header, a git URL with a login in it. None of
 * that may be kept or shown: a secret in a label would be in the person's view, in anything that copies it, and in the database.
 *
 * A label that carries anything shaped like a secret is replaced WHOLE by a plain phrase (the rest of such a line cannot be trusted either); the check is made on the label as written
 * (where each of its lines begins) and again on the one line it makes. A clean one is returned as it is, on one line and short. Applied when a label is written and again when one is read, so a row stored before this rule never shows one.
 */

/** What is said when a step's own words cannot be shown. */
export const STEP_LABEL_FALLBACK = 'Working on it';
const STEP_LABEL_MAX = 200;

const CONTROL = /[\u0000-\u001f\u007f]/g;

const SECRET_SHAPES: readonly RegExp[] = [
  // A shell assignment where a command begins (the start, after ; && || | or a bracket, or after export/env/sudo/nohup/set): NAME=value, an environment variable the line sets (the job's key, a password, anything).
  // A query string (`?a=1&b=2`) or a word like width=10 in a sentence is not one
  /(?:^|;\s*|&&\s*|\|\|?\s*|\(\s*|\b(?:export|env|sudo|nohup|set)\s+)[A-Za-z_][A-Za-z0-9_]*=\S/,
  // Orbit's own job keys, and the shapes of other services' keys and tokens
  /\bcjt_[A-Za-z0-9_-]+/,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/,
  /\bAKIA[0-9A-Z]{12,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/,
  // A header or flag that carries a credential
  // The key may be quoted (`{"Authorization": "…"}`, `'x-api-key': …`): an optional closing quote before the separator, or the Bearer rule alone would decide and show the single lowercase word (CodeRabbit on #1025, d522f4b3 pass, N8)
  /\b(?:authorization|proxy-authorization|x-api-key|api-key|apikey|x-auth-token)["']?\s*[:=]/i,
  // A cookie header carries a value: "Cookie:" with nothing after it is just a word (Sentry on #1025, S1)
  /\b(?:cookie|set-cookie)\s*[:=]\s*\S/i,
  // "Bearer x" hides any run that is not ONE plain word, however short (RFC 6750 sets no minimum length: "Bearer a1_b2" is a credential; "Bearer 2FA" is hidden too, and shows the fallback phrase): a lowercase word or a Capitalised one, with no digit or credential character after it ("Bearer authentication, then", "bearer bonds" are prose; "Bearer abc-def-ghi",
  // "Bearer ABCDEFGHIJKL", "Bearer tok/en.ab-cd", "Bearer dXNlcjpwYXNz" are not). A single all-lowercase word cannot be told from prose, so it is shown (Sentry on #1025, S1; Opus's ruling on acfe2a2e, R2)
  /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+(?!(?:[a-z]+|[A-Z][a-z]+)(?![A-Za-z0-9_~+=]|[.\/-][A-Za-z0-9._~+\/=-]))[A-Za-z0-9._~+\/=-]+/,
  // "Basic x" followed by something that LOOKS like a credential: a digit, one of + = _ ~, or (8 or more characters) a capital inside the run (base64 of "user:pass" is mixed case). Plain words after it
  // ("Basic information", "Basic Instructions", "basic input/output") are common prose and are not. Spelled letter by letter because the flag-free form is needed for the capital test
  /\b[Bb][Aa][Ss][Ii][Cc]\s+(?=[A-Za-z0-9._~+/=-]*(?:\d|[+=_~])|(?=[A-Za-z0-9._~+/=-]{8})[A-Za-z0-9._~+/=-]*[a-z][A-Z])[A-Za-z0-9._~+/=-]{6,}/,
  // A flag that carries a credential, with no letter, digit or underscore right before its dash (so "pre-auth login" and "non-secret value" are words, while a flag after a quote, backtick, comma, bracket, | or & is still one)
  /(?<![A-Za-z0-9_])--?(?:password|passwd|token|secret|api-key|apikey|auth)\b(?:[=\s]+)\S/i,
  // curl -u name:password
  /(?:--user|-u)\s+\S+:\S/i,
  // A login in an address: scheme://user:password@host. Read from where the scheme's run of characters begins only, so a long word is walked once, not once from each of its letters
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+(?::[^\s/@]*)?@/i,
];

/** A long unbroken run of letters and digits with both: what keys and tokens look like, and also some file names, so only the run is hidden, never the whole label. */
const TOKEN_LIKE = /(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}/g;

/**
 * An assignment that begins a line (after any indent): the start of a command in text that has more than one line. Looked for in the text as the agent wrote it, BEFORE its lines are joined: once
 * "Checking service\nPASSWORD=hunter2 curl …" is on one line the assignment sits after plain words and is no longer where a command begins. A tab counts as a line break here (it separates, it is never prose).
 */
const LINE_ASSIGNMENT = /(?:^|\n)[ \t]*[A-Za-z_][A-Za-z0-9_]*=\S/;
const LINE_BREAKS = /\r\n?|[\u000b\u000c\u0085\u2028\u2029\t]/g;

/**
 * "Basic x" where x is valid Base64 that DECODES to text holding a colon: a user-id and password pair (RFC 7617), however short ("Basic YTpi" is `a:b`). Decoded because the look of the characters cannot tell a short pair from
 * a word; an ordinary word after "Basic" is nearly never padded Base64 of readable text with a colon, so "Basic information" and "Basic data" stay visible (CodeRabbit on #1025, d522f4b3 pass, N16).
 */
const BASIC_RUN = /\bbasic\s+([A-Za-z0-9+/_-]+={0,2})(?![A-Za-z0-9+/=_-])/gi;
// A registry login kept as "auth": "..." or _auth=..., also with its value on the next line; often written without its padding
const AUTH_RUN = /(?<![A-Za-z0-9])_?auth["']?\s*[:=]\s*["']?([A-Za-z0-9+/_-]+={0,2})(?![A-Za-z0-9+/=_-])/gi;
const AUTH_OPEN = /(?<![A-Za-z0-9])_?auth["']?\s*[:=]\s*["']?\s*$/i;

function login(found: string, unpadded: boolean): boolean {
  let run = found.replace(/-/g, '+').replace(/_/g, '/');
  if (unpadded && !run.includes('=')) run += '='.repeat((4 - (run.length % 4)) % 4);
  const bare = run.replace(/=+$/, '');
  // Valid Base64: whole groups of four, with the padding the length needs (a run that is not is a word)
  if (!/^[A-Za-z0-9+/]+$/.test(bare) || run.length % 4 !== 0 || run.length - bare.length > 2) return false;
  try {
    const bytes = Buffer.from(run, 'base64');
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Canonical: the run is exactly what that text encodes to (a word whose last character carries stray bits is not an encoding of anything, and "Basic Zm9v" style words are not mistaken for one)
    if (bytes.toString('base64') !== run) return false;
    return decoded.includes(':') && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(decoded);
  } catch {
    // Not text: a word that happens to be made of Base64 characters
    return false;
  }
}

function basicCredential(text: string): boolean {
  return [...text.matchAll(BASIC_RUN)].some((found) => login(found[1], false)) || [...text.matchAll(AUTH_RUN)].some((found) => login(found[1], true));
}

/** True when the text carries a shape that is a secret whatever else is around it (a key, a token, a credential in a header, flag or address, or a shell assignment, at the start of any of its lines). */
export function hasSecretShape(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text)) || LINE_ASSIGNMENT.test(text.replace(LINE_BREAKS, '\n')) || basicCredential(text);
}

// Commands, local paths and environment references can be machine output without containing a key.
// Keep ordinary links and prose such as "Checking the Git repository" intact.
export function hasMachineDetail(text: string): boolean {
  const path = /(?:^|[\s("'=:`])(?:[a-z]:[\\/]|\\\\|(?:~|\.\.?)?\/(?!\/)\S)/i;
  const variable = /\$\{?[A-Za-z_][A-Za-z_0-9]*\b/;
  const command = /(?:^|[\s;|`])(?:(?:curl|wget|sudo|bash|sh|powershell|python3?|node)\s+(?:-|\S+\.)|git\s+(?:clone|push|pull|fetch|checkout|status|commit)\b)/i;
  return path.test(text) || variable.test(text) || command.test(text);
}

/**
 * The label a job may show for its step: null when there is none, the plain phrase when the words carry a secret shape, and otherwise the words on one line, with only a long key-like run hidden
 * (as `…`) and cut between whole characters at 200.
 */
export function cleanStepLabel(label: string | null | undefined): string | null {
  if (label === null || label === undefined) return null;
  const oneLine = label.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (!oneLine) return null;
  // Judged on the words as they were written (a command begins where a line does) AND on the one line they make (a command after `;` or `&&` on a line)
  if (hasSecretShape(label) || hasSecretShape(oneLine) || hasMachineDetail(oneLine)) return STEP_LABEL_FALLBACK;
  const shown = oneLine.replace(TOKEN_LIKE, '…');
  const letters = Array.from(shown);
  return letters.length > STEP_LABEL_MAX ? `${letters.slice(0, STEP_LABEL_MAX - 1).join('').trimEnd()}…` : shown;
}

/** A secret's name, one definition for every rule here (lib/computer-look-script says the same). Every repeat has a limit, so a very long line stays quick. */
const NAMES_SOURCE = String.raw`(?:(?:(?:password|passwd|passphrase|passcode|secret|credential|api[_-]?key|private[_-]?key|access[_-]?key)s?|token|authorization|x-auth-token|(?<![a-z])auth_config|(?:docker|registry)[_-]?auth[_-]?config|dockerconfigjson|dockercfg)\d{0,4}(?![a-z0-9])[A-Za-z0-9_-]{0,200}|(?<![a-z])(?:pass|pwd|pin|pw)(?![a-z0-9]))`;

/** A password or key written as a setting in a file (`password: x`, `API_KEY = "x"`, `"token": "x"`, `PIN: 4821`), which the shapes above do not catch outside a command. */
const NAMED_SECRET = new RegExp(NAMES_SOURCE + String.raw`["']?\s*(?::|=>|=)\s*["']?[^\s"']`, 'i');
/** Keys of services the label shapes above do not name. */
const MORE_KEYS = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|\bglpat-[A-Za-z0-9_-]{8,}|\bAIza[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{20,}/;
const PRIVATE_KEY_BLOCK = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|$)/g;

/** A secret written over several lines: after a line that names one, what its value leaves open is hidden to its end. */
const ASSIGNED = new RegExp(NAMES_SOURCE + String.raw`["']?\]?\s*(?::=|=>|=(?!=))`, 'gi');
const MAPPED_AT = new RegExp(NAMES_SOURCE + String.raw`["']?\s*:(?!=)`, 'gi');
const FLAG_AT = /(?<![a-z0-9_])--?(?:password|passwd|token|secret|api-key|apikey|auth)\b(?:\s*=|\s)/gi;
const CODE_LINE = /^\s*(?:if|elif|while|for|with|else|def|class|return|except|match|case)\b/;
/** A value that starts on a later line: nothing, or only what opens one (asked of a value with no space around it). */
const NO_VALUE = /^(?:[|>][0-9+-]{0,4}|"""|'''|["'`([{]|\\)?\s*(?:(?:#|\/\/).*)?$/;
/** A setting written at the start of its line can run on to deeper lines. */
const SETTING = new RegExp(String.raw`^\s*(?:-\s+)?["']?[A-Za-z0-9_.-]{0,200}` + NAMES_SOURCE + String.raw`["']?\s*[:=]`, 'i');
const STRING_PREFIX = /(?<![A-Za-z0-9_])(?:[rbfu]|rb|br|fr|rf)$/i;
/** What may follow a quote that only ends the text a name stands in, as in input("Password: "). */
const CLEAN_END = /^(?:$|[\s)\],;}+.%:|&<>\\])/;

/** What is still open of a secret's value, and which later lines belong to it. */
interface Held {
  indent: number;
  quote: string | null;
  depth: number;
  next: boolean;
  deeper: boolean;
  items: boolean;
}

/** Reads on through a value: the quote still open, how many brackets are and where it stopped. It ends at a comma or a closing bracket that is not its own. With `until`, only the quotes are followed, up to there. */
function leftOpen(text: string, quote: string | null, depth: number, at = 0, until?: number): { quote: string | null; depth: number; at: number } {
  const end = until ?? text.length;
  while (at < end) {
    const mark = text[at];
    if (quote) {
      if (mark === '\\') at += 2;
      else if (text.startsWith(quote, at)) {
        at += quote.length;
        quote = null;
      } else at += 1;
      continue;
    }
    // A quote inside a word is an apostrophe, unless the word is a string's prefix
    if (`"'\``.includes(mark) && (at === 0 || !/[A-Za-z0-9]/.test(text[at - 1]) || STRING_PREFIX.test(text.slice(Math.max(0, at - 3), at)))) {
      quote = text.startsWith(mark.repeat(3), at) ? mark.repeat(3) : mark;
      at += quote.length;
      continue;
    }
    if (until === undefined) {
      if ((mark === '#' || text.startsWith('//', at)) && (at === 0 || /\s/.test(text[at - 1]))) break;
      if ('([{'.includes(mark)) depth += 1;
      else if (')]}'.includes(mark)) {
        if (!depth) break;
        depth -= 1;
      } else if (mark === ',' && !depth) break;
    }
    at += 1;
  }
  return { quote, depth, at };
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** What one more line does to a secret being held: whether it is part of the secret, and what is held after it. */
function carriedOn(held: Held, line: string): { part: boolean; held: Held | null } {
  const slash = line.trimEnd().endsWith('\\');
  if (held.quote || held.depth) {
    const { quote, depth } = leftOpen(line, held.quote, held.depth);
    return { part: true, held: { ...held, quote, depth, next: slash } };
  }
  if (!line.trim()) return { part: false, held };
  const indent = indentOf(line);
  const item = line.trimStart().startsWith('-') && indent === held.indent;
  if (held.next || (held.deeper && indent > held.indent) || (held.items && item)) {
    const { quote, depth } = leftOpen(line.trim(), null, 0);
    return { part: true, held: { ...held, quote, depth, next: slash, items: held.items || (held.next && item) } };
  }
  return { part: false, held: null };
}

/** Where each secret's name on a line, with its separator, ends. */
function namedEnds(line: string): number[] {
  const ends = [ASSIGNED, FLAG_AT].flatMap((shape) => [...line.matchAll(shape)].map((found) => found.index + found[0].length));
  if (!CODE_LINE.test(line)) {
    const equals = line.indexOf('=');
    ends.push(...[...line.matchAll(MAPPED_AT)].filter((found) => equals < 0 || found.index < equals).map((found) => found.index + found[0].length));
  }
  return ends.sort((a, b) => a - b);
}

/** A line that names a secret: whether it already holds part of a value that runs on, and what is left to hide after it. Every name on the line counts. */
function opened(line: string): { part: boolean; held: Held | null } {
  const ends = namedEnds(line);
  if (ends.length === 0) return { part: false, held: null };
  const last = ends[ends.length - 1];
  let open: { quote: string | null; depth: number } = { quote: null, depth: 0 };
  let begun = last;
  let around: string | null = null;
  let followed = 0;
  let readTo = 0;
  for (const end of ends) {
    if (end < readTo) continue;
    ({ quote: around, at: followed } = leftOpen(line, around, 0, followed, end));
    let value = leftOpen(line, around, 0, end);
    // A quote that does not end cleanly may as well open the value: read it both ways
    const closer: number = around ? line.indexOf(around, end) : -1;
    if (!(value.quote || value.depth) && around && closer >= 0 && !CLEAN_END.test(line.slice(closer + around.length, closer + around.length + 1))) value = leftOpen(line, null, 0, end);
    open = { quote: value.quote, depth: value.depth };
    readTo = value.at;
    if (value.quote || value.depth) {
      begun = end;
      break;
    }
  }
  const empty = NO_VALUE.test(line.slice(last).trim());
  const slash = line.trimEnd().endsWith('\\');
  const part = Boolean(open.quote || open.depth || slash) && !NO_VALUE.test(line.slice(begun).trim());
  return { part, held: { indent: indentOf(line), ...open, next: slash || (empty && !open.quote && !open.depth), deeper: empty || SETTING.test(line), items: false } };
}

/** A setting written as two entries of one record, as `- name: DB_PASSWORD` then `value: x`, or in JSON: the value is hidden, whichever of the two comes first. */
const PAIR_NAME = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?(?:name|key)["']?\s*[:=]\s*["']?([^"'\n,{}]{1,200})/gi;
const PAIR_VALUE = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?value["']?\s*[:=]/i;
const RECORD_LINES = 8;

function pairLines(lines: string[]): Set<number> {
  const hidden = new Set<number>();
  // The line of the value, and the lines it runs on to
  const valueAt = (at: number, end: number) => {
    if (hidden.has(at)) return;
    hidden.add(at);
    const rest = lines[at].slice(end);
    let { quote, depth } = leftOpen(rest, null, 0);
    const deeper = NO_VALUE.test(rest.trim());
    const indent = indentOf(lines[at]);
    for (let after = at + 1; after < lines.length && !hidden.has(after) && (quote || depth || (deeper && (!lines[after].trim() || indentOf(lines[after]) > indent))); after++) {
      if (quote || depth) ({ quote, depth } = leftOpen(lines[after], quote, depth));
      hidden.add(after);
    }
  };
  lines.forEach((line, at) => {
    if (![...line.matchAll(PAIR_NAME)].some((found) => namesSecret(found[1]))) return;
    const beside = PAIR_VALUE.exec(line);
    if (beside) valueAt(at, beside.index + beside[0].length);
    for (const step of [1, -1]) {
      if (step === -1 && line.trimStart().startsWith('-')) continue;
      for (let other = at + step, read = 0; read < RECORD_LINES && other >= 0 && other < lines.length; other += step, read++) {
        const text = lines[other].trim();
        if (!text || /^[}\]{]/.test(text) || lines[other].search(PAIR_NAME) >= 0) break;
        if (step === 1 && (indentOf(lines[other]) < indentOf(line) || (text.startsWith('-') && indentOf(lines[other]) <= indentOf(line)))) break;
        const value = PAIR_VALUE.exec(lines[other]);
        if (value) valueAt(other, value.index + value[0].length);
        if (step === -1 && text.startsWith('-')) break;
      }
    }
  });
  return hidden;
}

/**
 * Secrets written as markup are found in the text as a whole, never line by line: a tag or an element is one unit, and an element reaches past its line only to its own closing tag
 * (lib/computer-look-script says the same).
 */
// The name is taken whole before anything after it is tried, so a long run that never closes is read once
const MARKUP = /<(\/?)([\p{L}_][\p{L}\p{N}_.:-]*)(?![\p{L}\p{N}_.:-])([^<>"']*(?:(?:"[^"<]*"|'[^'<]*')[^<>"']*)*)>/gu;
const ATTRIBUTE = /(?<![\p{L}\p{N}_.:-])([\p{L}\p{N}_.:-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>]+)/gu;
/** A closed comment; one that never closes is only text, and each try stops at the next one, so many of them stay quick. */
const COMMENT = /<!--[^<-]*(?:(?:<(?!!--)|-(?!->))[^<-]*)*-->/g;
const ENTITY = /&(?:(lt|#0{0,6}60|#x0{0,6}3c)|(gt|#0{0,6}62|#x0{0,6}3e)|(quot|#0{0,6}34|#x0{0,6}22));/gi;
const QUOTED = /=\s*(?:"[^"\n]*"|'[^'\n]*')/g;
const SECRET_WORD = new RegExp(NAMES_SOURCE, 'i');
const CAMEL = /(?<=[a-z])(?=[A-Z])/g;
const ONE_WORD_LINE = /[^\s<]+[ \t\r]*(?=\n|$)/y;
/** Parts of a web page: one of these named for a password box holds the page's words, not the password. */
/** Elements that are a value: named by their id for a secret, their own words are it. And those inside such a one that carry its value. */
const DATA_TAGS = ['add', 'constant', 'data', 'entry', 'env', 'field', 'item', 'param', 'parameter', 'prop', 'property', 'secret', 'setting', 'string', 'value', 'var', 'variable'];
const CARRIERS = ['constructor-arg', 'string', 'value'];
const PAGE_TAGS = ['a', 'article', 'aside', 'body', 'br', 'button', 'dialog', 'div', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'html', 'img', 'input', 'label', 'li', 'link', 'main', 'meta',
  'nav', 'ol', 'p', 'section', 'select', 'span', 'svg', 'table', 'tbody', 'td', 'textarea', 'tr', 'ul'];

interface Tag {
  kind: 'open' | 'close' | 'self';
  start: number;
  end: number;
  name: string;
  attributes: string;
}

/** Also when the word is joined on in camel case, as passwordHash. */
const namesSecret = (word: string): boolean => SECRET_WORD.test(word) || SECRET_WORD.test(word.replace(CAMEL, '_'));
const localName = (name: string): string => name.slice(name.lastIndexOf(':') + 1).toLowerCase();

function lineBreaks(text: string): number[] {
  const ends: number[] = [];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) ends.push(at);
  return ends;
}

/** The line a place is on. */
function lineOf(ends: number[], place: number): number {
  let low = 0;
  let high = ends.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ends[middle] < place) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The stretches of a text that hold a secret written as markup. It is read as it is, with escaped markup read as markup, and with signs inside quoted values set aside (every place
 * stays where it was).
 */
function markupSpans(text: string): [number, number][] {
  const readings = [text];
  const unescaped = text.replace(ENTITY, (whole: string, less?: string, more?: string) => {
    const pad = ' '.repeat(whole.length - 1);
    return `${pad}${less ? '<' : more ? '>' : '"'}`;
  });
  if (unescaped !== text) readings.push(unescaped);
  for (const reading of [...readings]) {
    const plain = reading.replace(QUOTED, (value) => value.replace(/[<>]/g, '_'));
    if (plain !== reading) readings.push(plain);
  }
  const ends = lineBreaks(text);
  const spans: [number, number][] = [];
  for (const reading of readings) {
    for (const span of tagSpans(reading.replace(COMMENT, (comment) => ' '.repeat(comment.length)), ends)) spans.push(span);
    // What was commented out is read too, on its own
    for (const comment of reading.matchAll(COMMENT)) {
      const at = comment.index + 4;
      const inner = comment[0].slice(4, -3);
      for (const [start, end] of tagSpans(inner, lineBreaks(inner))) spans.push([at + start, at + end]);
    }
  }
  return spans;
}

function tagSpans(flat: string, ends: number[]): [number, number][] {
  const tags: Tag[] = [];
  for (const found of flat.matchAll(MARKUP)) {
    const [all, slash, name, attributes] = found;
    tags.push({ kind: slash ? 'close' : attributes.trimEnd().endsWith('/') ? 'self' : 'open', start: found.index, end: found.index + all.length, name, attributes });
  }
  const waiting = new Map<string, number[]>();
  const partner = new Map<number, number>();
  tags.forEach((tag, at) => {
    if (tag.kind === 'open') {
      const same = waiting.get(tag.name);
      if (same) same.push(at);
      else waiting.set(tag.name, [at]);
    } else if (tag.kind === 'close') {
      const open = waiting.get(tag.name)?.pop();
      if (open !== undefined) partner.set(open, at);
    }
  });
  const parent = new Map<number, number>();
  const values = new Map<number, number[]>();
  const around: number[] = [];
  tags.forEach((tag, at) => {
    while (around.length && partner.get(around[around.length - 1])! <= at) around.pop();
    if (tag.kind === 'close') return;
    const holder = around[around.length - 1];
    if (holder !== undefined) {
      parent.set(at, holder);
      if (localName(tag.name) === 'value') {
        const same = values.get(holder);
        if (same) same.push(at);
        else values.set(holder, [at]);
      }
    }
    if (partner.has(at)) around.push(at);
  });
  const whole = (at: number): [number, number] => {
    const closing = partner.get(at);
    return [tags[at].start, closing === undefined ? tags[at].end : tags[closing].end];
  };
  const spans: [number, number][] = [];
  const seen = new Set<number>();
  // The elements named by their id for a secret, and the tags inside one
  const byId = new Set<number>();
  const under = new Set<number>();
  tags.forEach(({ kind, start, end, name, attributes }, at) => {
    if (kind === 'close') return;
    const closing = partner.get(at);
    const last = closing === undefined ? null : tags[closing].end;
    const leaf = closing === at + 1;
    const inner = leaf ? flat.slice(end, tags[at + 1].start) : '';
    const oneWord = inner.trim().length > 0 && !/\s/.test(inner.trim());
    const local = localName(name);
    const pairs = [...attributes.matchAll(ATTRIBUTE)].map((found) => ({ key: localName(found[1]), written: found[1], value: found[2].replace(/^["']+|["']+$/g, '') }));
    // An element named for a secret, as <password>...</password>
    if (SECRET_WORD.test(name)) {
      if (last !== null) spans.push([start, last]);
      else {
        // Never closed: the one word written straight after it, when the tag begins its line
        const line = lineOf(ends, start);
        ONE_WORD_LINE.lastIndex = end;
        if (ONE_WORD_LINE.test(flat) && !flat.slice(line ? ends[line - 1] + 1 : 0, start).trim()) spans.push([start, ONE_WORD_LINE.lastIndex]);
      }
      if (pairs.length) spans.push([start, end]);
    } else if (oneWord && last !== null && namesSecret(name)) spans.push([start, last]);
    // A tag that carries one: password="x", or a password box with its value
    const holds = pairs.some((pair) => pair.key === 'value' && pair.value);
    const boxed = holds && pairs.some((pair) => pair.key === 'type' && pair.value.toLowerCase() === 'password');
    if (boxed || pairs.some((pair) => pair.value && namesSecret(pair.written))) spans.push([start, end]);
    // A tag that says it is one: key="password", with the value beside it or inside it. An id says less: what is hidden for it is a value, not whatever the element happens to hold
    const called = pairs.some((pair) => (pair.key === 'name' || pair.key === 'key') && namesSecret(pair.value));
    // A value beginning with @ or { only points at one
    const known = pairs.some((pair) => pair.key === 'id' && !pair.value.startsWith('@') && namesSecret(pair.value));
    const carries = pairs.some((pair) => (pair.key === 'value' || pair.key === 'text') && pair.value && !/^[@{]/.test(pair.value));
    const holder = parent.get(at);
    if (holder !== undefined && (byId.has(holder) || under.has(holder))) {
      under.add(at);
      if (carries) spans.push([start, end]);
      if (CARRIERS.includes(local)) spans.push(whole(at));
    }
    if (known) byId.add(at);
    if (called || (known && carries)) spans.push([start, end]);
    if (last !== null && ((called && (!PAGE_TAGS.includes(local) || oneWord)) || (known && (oneWord || (leaf && inner.trim().length > 0 && DATA_TAGS.includes(local)))))) spans.push([start, last]);
    // A name and then its value, as <key>password</key><string>x</string>; also a <value> anywhere beside it
    if ((local === 'key' || local === 'name') && leaf && last !== null && namesSecret(inner)) {
      spans.push([start, last]);
      const next = tags[at + 2];
      if (next && next.kind !== 'close' && !flat.slice(last, next.start).trim()) {
        if (partner.has(at + 2)) spans.push(whole(at + 2));
        else {
          const value = /\S/g;
          value.lastIndex = next.end;
          if (value.test(flat)) {
            const line = lineOf(ends, value.lastIndex - 1);
            spans.push([next.start, line < ends.length ? ends[line] : flat.length]);
          } else spans.push(whole(at + 2));
        }
      }
      if (holder !== undefined && !seen.has(holder) && !PAGE_TAGS.includes(localName(tags[holder].name))) {
        seen.add(holder);
        for (const one of values.get(holder) ?? []) spans.push(whole(one));
      }
    }
  });
  return spans;
}

/** The numbers of the lines of a text that hold a secret written as markup. */
function markupLines(text: string): Set<number> {
  const ends = lineBreaks(text);
  const lines = new Set<number>();
  let done = 0;
  for (const [start, end] of markupSpans(text).sort((a, b) => a[0] - b[0])) {
    const last = lineOf(ends, Math.max(start, end - 1));
    for (let line = Math.max(lineOf(ends, start), done); line <= last; line++) lines.add(line);
    done = Math.max(done, last + 1);
  }
  return lines;
}

/** What stands in place of a line that is not shown. */
export const HIDDEN_LINE = '[a line with a password or key is not shown]';

/**
 * Text read from a file on a Brick's computer, with every line that carries a password or a key left out. Unlike a step's label, one such line never hides the rest:
 * this is the owner's own file, and code full of plain assignments (`total=5`) stays readable. A secret written over several lines is left out to its end.
 */
export function redactFileText(text: string): string {
  let held: Held | null = null;
  const readable = text.replace(PRIVATE_KEY_BLOCK, HIDDEN_LINE);
  const markup = markupLines(readable);
  for (const number of pairLines(readable.split('\n'))) markup.add(number);
  // The line after an "auth": that holds its login
  let authOpen = false;
  return readable
    .split('\n')
    .map((line, number) => {
      // A line may end the Windows way: it is judged without that
      const ending = line.endsWith('\r') ? '\r' : '';
      const bare = line.slice(0, line.length - ending.length);
      let carried = false;
      if (authOpen && bare.trim()) {
        carried = basicCredential(`auth: ${bare.trim().replace(/^["']+/, '')}`);
        authOpen = false;
      }
      if (AUTH_OPEN.test(bare)) authOpen = true;
      if (held) {
        const on = carriedOn(held, bare);
        carried ||= on.part;
        held = on.held;
      }
      if (!held?.quote && !held?.depth) {
        const start = opened(bare);
        if (start.held) {
          carried ||= start.part;
          held = held ? { ...start.held, indent: Math.min(start.held.indent, held.indent), next: start.held.next || held.next, deeper: start.held.deeper || held.deeper, items: held.items } : start.held;
        }
      }
      return markup.has(number) || carried || SECRET_SHAPES.slice(1).some((shape) => shape.test(bare)) || NAMED_SECRET.test(bare) || MORE_KEYS.test(bare) || basicCredential(bare) ? HIDDEN_LINE + ending : line;
    })
    .join('\n');
}
