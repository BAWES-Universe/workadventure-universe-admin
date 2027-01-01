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
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@:]+(?::[^\s/@]*)?|:[^\s/@]+)@/i,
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
const AUTH_OPEN = /(?<![A-Za-z0-9])_?auth["']?\s*[:=]\s*(?:(?:["']|[|>][0-9+-]{0,4})\s*)?(?:(?:#|\/\/|\/\*|<!--).*)?$/i;
// Comment lines may stand between such a name and its value, so they do not end the wait for it; nor do a few other lines, as those inside a block comment
const AUTH_ASIDE = /^\s*(?:#|\/\/|\/\*|\*|<!--|--|;)/;
// What may stand before the value on its own line: the end of a comment, a list's dash, a quote
const AUTH_LEAD = /^(?:\s*(?:\/\*.*?\*\/|<!--.*?-->|\*\/|-->|-(?=\s)))*\s*["']?/;
const AUTH_LINES = 12;

function login(found: string, unpadded: boolean): boolean {
  let run = found.replace(/-/g, '+').replace(/_/g, '/');
  if (unpadded && !run.includes('=')) run += '='.repeat((4 - (run.length % 4)) % 4);
  const bare = run.replace(/=+$/, '');
  // Valid Base64: whole groups of four, with the padding the length needs (a run that is not is a word)
  if (!/^[A-Za-z0-9+/]+$/.test(bare) || run.length % 4 !== 0 || run.length - bare.length > 2) return false;
  try {
    const bytes = Buffer.from(run, 'base64');
    // Canonical: the run is exactly what that text encodes to (a word whose last character carries stray bits is not an encoding of anything, and "Basic Zm9v" style words are not mistaken for one)
    if (bytes.toString('base64') !== run) return false;
    // Any encoding that keeps ASCII as it is: a login need not be UTF-8
    return bytes.includes(0x3a) && !bytes.some((byte) => byte <= 0x08 || (byte >= 0x0b && byte <= 0x1f) || byte === 0x7f);
  } catch {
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
const NAMES_SOURCE = String.raw`(?:(?:(?:password|passwd|passphrase|passcode|secret|credential|api[_-]?key|private[_-]?key|access[_-]?key|(?:encryption|signing|master|session|jwt|stripe|client)[_-]?key)s?|token|authorization|x-auth-token|(?<![a-z])auth_config|(?:docker|registry)[_-]?auth[_-]?config|dockerconfigjson|dockercfg)\d{0,4}(?![a-z0-9])[A-Za-z0-9_-]{0,200}|(?<![a-z])(?:pass|pwd|pin|pw)(?![a-z0-9]))`;

/** A password or key written as a setting in a file (`password: x`, `API_KEY = "x"`, `"token": "x"`, `PIN: 4821`), which the shapes above do not catch outside a command. */
const NAMED_SECRET = new RegExp(NAMES_SOURCE + String.raw`["']?(?:\s{0,20}\])?\s*(?::|=>|=)\s*["']?[^\s"']`, 'i');
/** Other ways a file writes one: a quoted name with its value after a comma, a Dockerfile setting, an environment variable such as STRIPE_KEY, a netrc login (lib/computer-look-script says the same). */
const OTHER_SHAPES: readonly RegExp[] = [
  new RegExp(NAMES_SOURCE + String.raw`["']\s{0,20},\s{0,20}["'][^\s"']`, 'i'),
  new RegExp(String.raw`^\s{0,20}(?:ENV|ARG)\s+[A-Za-z0-9_.-]{0,80}?(?:` + NAMES_SOURCE + String.raw`|_key)\s+[^\s=]`, 'i'),
  /[A-Z0-9]_KEY["']?(?:\s{0,20}\])?\s{0,20}[:=]\s{0,20}["']?[^\s"'=]/,
  /^\s*password\s+\S+\s*$|\b(?:machine|login)\s+\S{1,200}\s+password\s+\S/i,
];
/** The header of an exported list of passwords: every line under it holds one. */
const PASSWORD_LIST = /^\ufeff?(?:"?[A-Za-z0-9_ .-]{0,40}"?[,;\t]){0,30}"?(?:login[_ ]?)?password"?(?:[,;\t]"?[A-Za-z0-9_ .-]{0,40}"?){0,30}\s*$/i;
/** Keys of services the label shapes above do not name. */
const MORE_KEYS = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|\bglpat-[A-Za-z0-9_-]{8,}|\bAIza[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{20,}/;
const PRIVATE_KEY_BLOCK = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|$)/g;

/** A secret written over several lines: after a line that names one, what its value leaves open is hidden to its end. */
const ASSIGNED = new RegExp(NAMES_SOURCE + String.raw`["']?\]?\s*(?::=|=>|=(?!=))`, 'gi');
const MAPPED_AT = new RegExp(NAMES_SOURCE + String.raw`["']?(?:\s{0,20}\])?\s*:(?!=)`, 'gi');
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
const PAIR_NAME = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?[A-Za-z0-9_-]{0,40}?(name|key|label)["']?\s*[:=]\s*["']?([^"'\n,{}]{1,200})/gi;
const PAIR_VALUE = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?[A-Za-z0-9_-]{0,40}?value["']?\s*[:=]/gi;
/** Lines that say nothing about where a record ends: comments, and the lines of a template. */
const ASIDE = /^\s*(?:#|\/\/|\/\*|\*|<!--|--(?!\S)|;|\{\{)/;
/** A line that opens a record of its own with a bracket. */
const OPENS = /^\s*(?:\},?\s*)?\{/;
/** Request headers that carry a login, written as such a pair. */
const HEADER_NAME = /^(?:(?:set-)?cookie2?|(?:proxy-)?authorization)$/i;
/** How far a record is followed from its name, each way, and how many lines are walked that way in all: past either, where the record ends is not known, so every value written as a pair is hidden. */
const RECORD_LINES = 200;
const WALKED_LINES = 200_000;

const secretNamed = (word: string): boolean => namesSecret(word.trim()) || HEADER_NAME.test(word.trim());

type Line = { indent: number; aside: boolean; names: Set<string>; value: number | null; braces: number };

const braces = (text: string): number => text.split('{').length - text.split('}').length;

/**
 * A character written by its number, as \u0061 in JSON, \x61, &#97; in markup or %61 in a web address, says the letter it stands for: every rule reads the text that way too. A quote, a backslash or an
 * unprintable one stays as written, and so does a sign of markup written as a reference (markup reads those itself), so strings, tags and lines end where they did
 * (lib/computer-look-script says the same).
 */
const ESCAPED = /(?<!\\)\\+(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2}))|&#(?:[xX]0*([0-9a-fA-F]{1,6})|0*([0-9]{1,7}));?|%([0-9a-fA-F]{2})/g;

function spelled(text: string): string {
  if (!text.includes('\\') && !text.includes('&#') && !text.includes('%')) return text;
  return text.replace(ESCAPED, (whole: string, braced?: string, four?: string, eight?: string, two?: string, hexed?: string, counted?: string, percent?: string) => {
    const point = typeof counted === 'string' ? parseInt(counted, 10) : parseInt(braced || four || eight || two || hexed || percent || '', 16);
    const mark = point < 0x110000 ? String.fromCodePoint(point) : '';
    // A web address writes plain ASCII this way; a sign of markup or another "%" stays as written
    if (!mark || /[\p{C}\p{Zl}\p{Zp}"'\\`]/u.test(mark) || (whole[0] === '&' && '<>&'.includes(mark)) || (whole[0] === '%' && (point > 126 || '<>&%'.includes(mark)))) return whole;
    return mark;
  });
}

/** JSON, and what is written like it, is also read as what it is: brackets and strings say where a record begins and ends, never the indent, and a string is the text it decodes to. */
const JSON_LIKE = /^\ufeff?(?:\s|\/\/[^\n]*\n|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*[[{]/;
const JSON_TOKEN = /"(?:[^"\\\n]|\\.)*\\?"?|'(?:[^'\\\n]|\\.)*\\?'?|\/\/[^\n]*|\/\*|[{}[\]:,\n]|[^\s{}[\]:,"'/]+|\S/g;
const NAME_KEY = /^[A-Za-z0-9_-]{0,40}?(?:name|key|label)$/i;
const VALUE_KEY = /^[A-Za-z0-9_-]{0,40}?value$/i;

function decoded(token: string): string {
  if (token[0] !== '"' && token[0] !== "'") return token;
  if (token[0] === "'") return spelled(token.slice(1, -1));
  try {
    return spelled(JSON.parse(token) as string);
  } catch {
    return spelled(token.replace(/^"+|"+$/g, ''));
  }
}

interface Member {
  key: string;
  first: number;
  last: number;
  said: string | null;
}

interface Frame {
  members: Member[];
  current: Member | null;
  word: { said: string; line: number } | null;
  awaited: boolean;
}

const frameOf = (): Frame => ({ members: [], current: null, word: null, awaited: false });

/**
 * The lines of each value that is a secret by its own name, or by the name written beside it in the same record. A value is one string or one bracket: what comes after it is not part
 * of it, so text that only looks like JSON hides no more than the value.
 */
function recordLines(text: string): Set<number> {
  const spans: [number, number][] = [];
  const judge = ({ members }: Frame) => {
    const named = members.some((member) => member.said !== null && NAME_KEY.test(member.key) && secretNamed(member.said));
    for (const { key, first, last } of members) {
      if (secretNamed(key) || (named && VALUE_KEY.test(key))) spans.push([first, last]);
    }
  };
  const stack: Frame[] = [];
  let frame = frameOf();
  let line = 0;
  let comments = true;
  const reader = new RegExp(JSON_TOKEN);
  for (let found = reader.exec(text); found; found = reader.exec(text)) {
    const token = found[0];
    if (token === '\n') line++;
    else if (token === '/*') {
      const end: number = comments ? text.indexOf('*/', reader.lastIndex) : -1;
      comments = end >= 0;
      if (comments) {
        for (let at = reader.lastIndex; at < end; at++) if (text[at] === '\n') line++;
        reader.lastIndex = end + 2;
      }
    } else if (token === '{' || token === '[') {
      stack.push(frame);
      frame = frameOf();
    } else if (token === '}' || token === ']') {
      judge(frame);
      frame = stack.pop() ?? frameOf();
      frame.word = null;
      if (frame.awaited && frame.current) {
        frame.current.last = line;
        frame.awaited = false;
      }
    } else if (token === ',') {
      Object.assign(frame, { current: null, word: null, awaited: false });
    } else if (token === ':') {
      if (frame.word) {
        frame.current = { key: frame.word.said, first: frame.word.line, last: line, said: null };
        frame.members.push(frame.current);
        frame.word = null;
        frame.awaited = true;
      }
    } else if (!token.startsWith('//')) {
      const said = decoded(token);
      if (frame.awaited && frame.current) {
        Object.assign(frame.current, { last: line, said });
        frame.awaited = false;
      }
      frame.word = { said, line };
    }
  }
  // Still open where the text ends: what was read of it counts, and a bracket that is a value runs on to there
  while (stack.length) {
    judge(frame);
    frame = stack.pop() as Frame;
    if (frame.awaited && frame.current) frame.current.last = line;
  }
  // Records inside records say the same lines many times over: each is added once
  const hidden = new Set<number>();
  let done = 0;
  for (const [first, last] of spans.sort((a, b) => a[0] - b[0])) {
    for (let at = Math.max(first, done); at <= last; at++) hidden.add(at);
    done = Math.max(done, last + 1);
  }
  return hidden;
}
const contentOf = (line: string): number => line.length - line.replace(/^[ \t-]+/, '').length;

// The kinds of name written at a record's own level. One inside what is the value of a field, as "meta": {"name": "x"}, is not the next record's
function topNames(line: string): Set<string> {
  const kinds = new Set<string>();
  const stack: boolean[] = [];
  let fields = 0;
  let last = ' ';
  let at = 0;
  for (const found of line.matchAll(PAIR_NAME)) {
    const start = found.index + found[0].toLowerCase().indexOf(found[1].toLowerCase());
    for (; at < start; at++) {
      const mark = line[at];
      if (mark === '{' || mark === '[') {
        const field = last === ':' || last === '=';
        stack.push(field);
        if (field) fields++;
      } else if ((mark === '}' || mark === ']') && stack.length) {
        if (stack.pop()) fields--;
      }
      if (mark.trim()) last = mark;
    }
    if (!fields) kinds.add(found[1].toLowerCase());
  }
  return kinds;
}

// Where the last value written on a line as such a pair begins: only that one can run on to later lines. One inside another's brackets is part of that one, and passed over
function lastValue(line: string): number | null {
  let end: number | null = null;
  let stop = 0;
  for (const found of line.matchAll(PAIR_VALUE)) {
    if (found.index < stop) continue;
    end = found.index + found[0].length;
    stop = leftOpen(line, null, 0, end).at;
    if (stop >= line.length) break;
  }
  return end;
}

function pairLines(lines: string[]): Set<number> {
  const hidden = new Set<number>();
  const seen = new Map<number, Line>();
  const done = new Set<number>();
  let walked = 0;
  let lost = false;
  // Lines followed again that another value had hidden, and the line from which all is hidden once that has cost too much
  let trodden = 0;
  let restFrom = lines.length;
  // The line of the value, and the lines it runs on to, also where the line is already hidden for another
  const valueAt = (at: number, end: number) => {
    if (done.has(at)) return;
    done.add(at);
    hidden.add(at);
    const rest = lines[at].slice(end);
    let { quote, depth } = leftOpen(rest, null, 0);
    const deeper = NO_VALUE.test(rest.trim());
    const indent = indentOf(lines[at]);
    let after = at + 1;
    if (!rest.trim()) {
      // Nothing beside it: a quoted value or a bracket on the next line is it, however far that is indented
      let next = after;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next < lines.length && /^["'`[{]/.test(lines[next].trim())) {
        ({ quote, depth } = leftOpen(lines[next].trim(), null, 0));
        for (; after <= next; after++) hidden.add(after);
      }
    }
    for (; after < restFrom && (quote || depth || (deeper && (!lines[after].trim() || indentOf(lines[after]) > indent))); after++) {
      if (hidden.has(after) && ++trodden > WALKED_LINES) {
        for (let rest = after; rest < restFrom; rest++) hidden.add(rest);
        restFrom = after;
        break;
      }
      if (quote || depth) ({ quote, depth } = leftOpen(lines[after], quote, depth));
      hidden.add(after);
    }
  };
  // A line's indent, whether it is aside, the kinds of name at its own level and the last value written on it, and how many more brackets it opens than it closes
  const read = (at: number): Line => {
    let found = seen.get(at);
    if (!found) {
      const line = lines[at];
      found = {
        indent: indentOf(line),
        aside: ASIDE.test(line),
        names: /name|key|label/i.test(line) ? topNames(line) : new Set<string>(),
        value: /value/i.test(line) ? lastValue(line) : null,
        braces: braces(line),
      };
      seen.set(at, found);
    }
    return found;
  };
  // From a name, through the lines of its record one way. Brackets only ever make a record longer: while more are open than closed, a name of the same kind is one inside it
  const walk = (at: number, word: string, step: 1 | -1, open: number) => {
    const column = contentOf(lines[at]);
    let depth = open;
    for (let other = at + step, far = 0; far < RECORD_LINES && other >= 0 && other < lines.length; other += step, far++) {
      walked++;
      const text = lines[other].trim();
      if (!text) continue;
      const line = read(other);
      // Going back, the item's own first line is the last of it
      const first = step < 0 && text.startsWith('-') && contentOf(lines[other]) === column;
      if (!line.aside && !first) {
        if (line.indent < column) return;
        if (depth <= 0 && line.indent <= column && line.names.has(word)) return;
      }
      if (line.value !== null) valueAt(other, line.value);
      if (first) return;
      depth = Math.max(0, depth + step * line.braces);
    }
    // Out of reach with more of the text still to go: the end of the record was never found
    const beyond = at + step * (RECORD_LINES + 1);
    if (beyond >= 0 && beyond < lines.length) lost = true;
  };
  for (const [at, line] of lines.entries()) {
    if (!/name|key|label/i.test(line)) continue;
    const named = [...line.matchAll(PAIR_NAME)].filter((found) => secretNamed(found[2]));
    if (!named.length) continue;
    const beside = lastValue(line);
    if (beside !== null) valueAt(at, beside);
    for (const found of named.length > 1 ? [named[0], named[named.length - 1]] : named) {
      const word = found[1].toLowerCase();
      const before = line.slice(0, found.index + found[0].toLowerCase().indexOf(word));
      walk(at, word, 1, Math.max(0, braces(line.slice(found.index + found[0].length))));
      if (!line.trimStart().startsWith('-') && !OPENS.test(line)) walk(at, word, -1, Math.max(0, -braces(before)));
    }
    if (lost || walked > WALKED_LINES) {
      lines.forEach((one, other) => {
        const end = lastValue(one);
        if (end !== null) valueAt(other, end);
      });
      break;
    }
  }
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

/** What an id can name without what is inside being a setting's value: parts of a page, of a drawing or of a written work. */
const PAGE_PARTS = new Set([...PAGE_TAGS, ...('abbr blockquote canvas caption chapter circle defs desc details em figcaption figure g head iframe legend line marker mask menu meter noscript optgroup output path pattern progress rect '
  + 'small strong summary symbol tbody template tfoot th thead title tspan use video audio').split(' ')]);
/** A value that only names another: a resource or a template's variable; unquoted, an expression in page code. */
const REFERENCE = /^(?:@\+?(?:[\w.]+:)?[a-z]+\/[\w.]+|\{\{\s*[\w.]*\s*\}\}|\$\{[A-Za-z_][\w.]*\})$/;
const EXPRESSION = /^\{[A-Za-z_$][\w$.?]*\}$/;
const points = (value: string, quoted: boolean): boolean => REFERENCE.test(value) || (!quoted && EXPRESSION.test(value.replace(/\/+$/, '')));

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
    for (const span of tagReadings(reading.replace(COMMENT, (comment) => ' '.repeat(comment.length)), ends)) spans.push(span);
    // What was commented out is read too, on its own
    for (const comment of reading.matchAll(COMMENT)) {
      const at = comment.index + 4;
      const inner = comment[0].slice(4, -3);
      for (const [start, end] of tagReadings(inner, lineBreaks(inner))) spans.push([at + start, at + end]);
    }
  }
  return spans;
}

/** A web page takes no notice of the case of a tag's name: where names differ in case alone, the tags are paired that way as well, and what either reading hides is hidden. */
function tagReadings(flat: string, ends: number[]): [number, number][] {
  const names = new Set([...flat.matchAll(MARKUP)].map((found) => found[2]));
  const spans = tagSpans(flat, ends);
  if (new Set([...names].map((name) => name.toLowerCase())).size === names.size) return spans;
  return spans.concat(tagSpans(flat, ends, true));
}

function tagSpans(flat: string, ends: number[], anyCase = false): [number, number][] {
  const tags: Tag[] = [];
  for (const found of flat.matchAll(MARKUP)) {
    const [all, slash, name, attributes] = found;
    tags.push({ kind: slash ? 'close' : attributes.trimEnd().endsWith('/') ? 'self' : 'open', start: found.index, end: found.index + all.length, name, attributes });
  }
  const waiting = new Map<string, number[]>();
  const partner = new Map<number, number>();
  tags.forEach((tag, at) => {
    const name = anyCase ? tag.name.toLowerCase() : tag.name;
    if (tag.kind === 'open') {
      const same = waiting.get(name);
      if (same) same.push(at);
      else waiting.set(name, [at]);
    } else if (tag.kind === 'close') {
      const open = waiting.get(name)?.pop();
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
  // How many stretches of bare words lie before each tag
  const words = [0];
  tags.forEach((tag, at) => {
    const gap = at + 1 < tags.length ? flat.slice(tag.end, tags[at + 1].start) : '';
    words.push(words[at] + (gap.trim() && gap.replace(COMMENT, '').replace(/\{\s*[A-Za-z_$][\w$.?]*\s*\}/g, '').trim() ? 1 : 0));
  });
  // How many parts of a page lie before each tag
  const pages = [0];
  tags.forEach((tag) => pages.push(pages[pages.length - 1] + (PAGE_PARTS.has(localName(tag.name)) ? 1 : 0)));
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
    const pairs = [...attributes.matchAll(ATTRIBUTE)].map((found) => ({ key: localName(found[1]), written: found[1], value: found[2].replace(/^["']+|["']+$/g, ''), quoted: /^["']/.test(found[2]) }));
    const literal = pairs.filter((pair) => pair.value && !points(pair.value, pair.quoted));
    // One named for a secret in camel case that holds others, as <dbPassword>: all of it is the value, unless it is a component made of parts of a page
    const secretData = last !== null && !leaf && !PAGE_PARTS.has(local) && namesSecret(name) && (/^\p{Ll}/u.test(name.slice(name.lastIndexOf(':') + 1)) || pages[closing!] === pages[at + 1]);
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
    } else if (last !== null && (secretData || (leaf && inner.trim() && namesSecret(name)))) spans.push([start, last]);
    // A tag that carries one: password="x", or a password box with its value
    const holds = pairs.some((pair) => pair.key === 'value' && pair.value);
    const boxed = holds && pairs.some((pair) => pair.key === 'type' && pair.value.toLowerCase() === 'password');
    if (boxed || pairs.some((pair) => pair.value && namesSecret(pair.written))) spans.push([start, end]);
    // A tag that says it is one: key="password", with the value beside it or inside it. An id names what it is on: a value beside it is hidden, and so is all that a data element holds.
    // An id that only points at a resource names a control, so it hides a value written beside it and no more
    const called = pairs.some((pair) => (pair.key === 'name' || pair.key === 'key') && namesSecret(pair.value));
    const named = pairs.some((pair) => pair.key === 'id' && namesSecret(pair.value));
    const known = literal.some((pair) => pair.key === 'id' && namesSecret(pair.value));
    const carries = literal.some((pair) => pair.key === 'value' || pair.key === 'text');
    const holder = parent.get(at);
    if (holder !== undefined && (byId.has(holder) || under.has(holder))) {
      under.add(at);
      if (carries) spans.push([start, end]);
      if (CARRIERS.includes(local)) spans.push(whole(at));
    }
    if (known) byId.add(at);
    if (called || (named && carries)) spans.push([start, end]);
    // A part of a page or of a picture, and a component that holds no words of its own, stay readable
    const part = (PAGE_PARTS.has(local) && !(local === 'template' && leaf && inner.trim())) || (/^\p{Lu}/u.test(name) && closing !== undefined && words[closing] === words[at]);
    if (last !== null && ((called && (!PAGE_TAGS.includes(local) || oneWord)) || (known && (oneWord || !part)))) spans.push([start, last]);
    // A text box named for a secret holds it as its own words, however many
    if (local === 'textarea' && kind === 'open' && (called || named)) spans.push([start, last ?? flat.length]);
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
  const lines = new Set<number>();
  const plain = spelled(text);
  // Read as written and as spelled
  for (const read of plain === text ? [text] : [text, plain]) {
    const ends = lineBreaks(read);
    let done = 0;
    for (const [start, end] of markupSpans(read).sort((a, b) => a[0] - b[0])) {
      const last = lineOf(ends, Math.max(start, end - 1));
      for (let line = Math.max(lineOf(ends, start), done); line <= last; line++) lines.add(line);
      done = Math.max(done, last + 1);
    }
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
  for (const number of pairLines(spelled(readable).split('\n'))) markup.add(number);
  if (JSON_LIKE.test(readable)) for (const number of recordLines(readable)) markup.add(number);
  // The line after an "auth": that holds its login
  let authOpen = 0;
  let listed = false;
  return readable
    .split('\n')
    .map((line, number) => {
      // A line may end the Windows way: it is judged without that
      const ending = line.endsWith('\r') ? '\r' : '';
      const written = line.slice(0, line.length - ending.length);
      const bare = spelled(written);
      let carried = false;
      if (authOpen && bare.trim()) {
        carried = basicCredential(`auth: ${bare.replace(AUTH_LEAD, '')}`);
        if (!AUTH_ASIDE.test(bare)) authOpen--;
      }
      if (AUTH_OPEN.test(bare)) authOpen = AUTH_LINES;
      if (held) {
        const on = carriedOn(held, bare);
        carried ||= on.part;
        held = on.held;
      }
      if (!held?.quote && !held?.depth) {
        const start = opened(bare.replace(CAMEL, '-'));
        if (start.held) {
          carried ||= start.part;
          held = held ? { ...start.held, indent: Math.min(start.held.indent, held.indent), next: start.held.next || held.next, deeper: start.held.deeper || held.deeper, items: held.items } : start.held;
        }
      }
      // A name joined on in camel case, as secretKey, is read as its words as well
      const words = bare.replace(CAMEL, '-');
      const shaped = SECRET_SHAPES.slice(1).some((shape) => shape.test(bare)) || [bare, words].some((one) => NAMED_SECRET.test(one) || OTHER_SHAPES.some((shape) => shape.test(one))) || MORE_KEYS.test(bare) || basicCredential(bare)
        || (written !== bare && (SECRET_SHAPES.slice(1).some((shape) => shape.test(written)) || MORE_KEYS.test(written)));
      const hide = listed || markup.has(number) || carried || shaped;
      if (number === 0 && /[,;\t]/.test(bare) && PASSWORD_LIST.test(bare)) listed = true;
      return hide ? HIDDEN_LINE + ending : line;
    })
    .join('\n');
}
