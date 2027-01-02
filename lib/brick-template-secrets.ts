/**
 * The secret check of the look before sharing a Brick as a template (game #2008, Brick 17). No database here.
 *
 * What is shared is words the maker wrote: the Brick's instructions, its one line, its first thing to try and the routines
 * they chose to add. Words are where a key, a password or a private address ends up by accident ("use this token: ..."),
 * so the look says so before anything leaves. A secret blocks sharing until the maker takes it out; a personal detail (an
 * email address, a phone number) is shown as a warning only, because a template about "writing to my team" can honestly
 * name a public contact, and the maker has just read it in the look.
 *
 * The check says where it found something and shows the first characters only, never the whole value.
 */

export type FindingKind = 'secret' | 'detail';

export interface Finding {
  kind: FindingKind;
  /** The part of the template it was found in: description, instructions, firstThing or a routine ("routine 2"). */
  where: string;
  /** What it looks like, in words ("a private key", "an email address"). */
  what: string;
  /** The first characters, so the maker can find it. Never the whole value. */
  sample: string;
}

interface Pattern {
  kind: FindingKind;
  what: string;
  pattern: RegExp;
  /** A further test on the match (and the text before it), to keep ordinary words out. */
  accept?: (match: string, head: string, code: boolean, next: string, inLongWords: () => boolean) => boolean;
}

const hasDigit = (value: string) => /\d/.test(value);
/**
 * How much of the text before a match is looked at. The same text can hold thousands of matches, and reading all that came
 * before each one would let one long text hold the whole server.
 */
const HEAD_CHARS = 2000;
/** The text before a match ends inside a link (https://...): what follows is an address, not a key. */
const insideLink = (head: string) => {
  // Only the last run without a space can be that link
  let at = head.length;
  while (at > 0 && !/\s/.test(head[at - 1])) at -= 1;
  return /(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//i.test(head.slice(at));
};
/**
 * Whether a match in a program stands in a comment or inside a string, where it is words a person wrote and not code. Read from
 * what comes before it, a character at a time: a pattern over quotes would slow badly on a long line.
 */
function inWords(head: string, match: string): boolean {
  if (head.lastIndexOf('/*') > head.lastIndexOf('*/')) return true;
  const start = head.lastIndexOf('\n') + 1;
  let line = head.slice(start);
  // In `"password": x` the quote before the name opens the name, not a string around it
  if (/["'`]$/.test(line) && /^[A-Za-z][A-Za-z _-]*["'`]/.test(match)) line = line.slice(0, -1);
  let quote = '';
  // A string in backticks can have started on an earlier line
  for (let at = 0; at < start; at++) if (head[at] === '`' && head[at - 1] !== '\\') quote = quote ? '' : '`';
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (quote) {
      if (char === '\\') at += 1;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '/' && line[at + 1] === '/') return true;
    else if (char === '<' && line.startsWith('<!--', at)) return true;
  }
  return !!quote;
}
/** What a program is inside of at some point: nothing, a string or a comment. */
export type Lexical = '' | '"' | "'" | '`' | '//' | '/*';

/** Reads on from `at`, where the program stood at `open`, up to `target`: where it got to (a mark of two letters can pass it) and what it is in. */
function readOn(text: string, at: number, target: number, open: Lexical): { at: number; open: Lexical } {
  for (; at < target; at++) {
    const char = text[at];
    if (open === '') {
      if (char === '"' || char === "'" || char === '`') open = char;
      else if (char === '/' && (text[at + 1] === '/' || text[at + 1] === '*')) {
        open = text[at + 1] === '/' ? '//' : '/*';
        at += 1;
      } else if (char === '<' && text.startsWith('<!--', at)) open = '//';
    } else if (open === '/*') {
      if (char === '*' && text[at + 1] === '/') {
        open = '';
        at += 1;
      }
    } else if (char === '\n' && open !== '`') open = '';
    else if (open !== '//') {
      if (char === '\\') at += 1;
      else if (char === open) open = '';
    }
  }
  return { at, open };
}

/**
 * What a long program is in at `to`, read on from `from`: for a caller that looks through it a piece at a time. `at` is where the
 * reading got to, one past `to` when a mark of two letters stood across it: the next piece starts there, or it reads the second
 * letter again as a mark of its own.
 */
export const lexicalAt = (text: string, from: number, to: number, open: Lexical): { at: number; open: Lexical } => readOn(text, from, to, open);

/**
 * The same question over the whole text, however far back the comment or string opened: one pass, read forward only, so the
 * positions asked about must not go back. What `inWords` sees in the text just before a match is still counted too.
 */
function writtenThrough(text: string, open: Lexical = ''): (target: number) => boolean {
  let state = { at: 0, open };
  return (target) => {
    state = readOn(text, state.at, target, state.open);
    return state.open !== '';
  };
}
/** The words a query parameter is named with when it carries a credential ("key", "access_token", "X-Amz-Signature", "apiKey"). Whole words only: "keyword" is not "key". */
const CREDENTIAL_WORDS = new Set(['key', 'apikey', 'accesskey', 'accesstoken', 'authtoken', 'token', 'secret', 'password', 'passwd', 'pwd', 'auth', 'authorization', 'sig', 'signature', 'credential', 'credentials']);
/** The value of a link's query parameter that is named like a credential ("?key=", "&access_token=", "&sig="): that one is a key, not an address. */
const afterCredentialParam = (head: string) => {
  const name = /[?&;]([A-Za-z0-9_.-]*)=$/.exec(head)?.[1];
  return name !== undefined && wordsOf(name).some((word) => CREDENTIAL_WORDS.has(word));
};
/** Split at separators and where a capital follows a small letter ("apiKey"), then every word is looked at on its own */
const wordsOf = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_.\-[\]]+/);
const mixesCases = (value: string) => /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);

const PATTERNS: Pattern[] = [
  { kind: 'secret', what: 'a private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: 'secret', what: 'an AI or API key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { kind: 'secret', what: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g },
  { kind: 'secret', what: 'a Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'secret', what: 'an AWS key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'secret', what: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'secret', what: 'a payment key', pattern: /\b[sr]k_(?:live|test)_[0-9a-zA-Z]{16,}/g },
  { kind: 'secret', what: 'a sign-in token', pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'secret', what: 'a bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { kind: 'secret', what: 'a link with a password in it', pattern: /\b[a-z][a-z0-9+.-]{0,40}:\/\/[^\s:@/]+:[^\s@/]+@/gi },
  {
    kind: 'secret',
    what: 'a password or key written out',
    pattern: /\b(?:password|passwd|passcode|secret|token|api[ _-]?key|access[ _-]?key)\b["']?\s*(?:is(?:\s*[=:])?|=|:)\s*["'`]?[A-Za-z0-9_\-/+=.!@#$%^&*]{8,}/gi,
    // "the password is something you give it" is a sentence, so after "is" a password has a digit in it. Written as "password: x" or
    // "password = x" it is an assignment and looks like a password without needing a digit: a symbol, mixed case or a long run counts
    // too. A plain word ("password: required", "token: confidential") is prose and is left alone
    accept: (match, head, code, next, inLongWords) => {
      const value = match.replace(/^[^=:]*?(?:\bis\b(?:\s*[=:])?|=|:)\s*["'`]?/i, '');
      // In code, `const token = this.nextToken()` is not a key written out: an unquoted value that is a call, a lookup or a name is
      // worked out. In a comment or inside a longer string it is words, read as written
      if (code && !/["'`]/.test(match.charAt(match.length - value.length - 1)) &&
        (next === '(' || next === '[' || /^(?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*;?$|^[A-Za-z_$]+;?$/.test(value)) && !inWords(head, match) && !inLongWords()) return false;
      if (!/^[^=:]*?[=:]/.test(match)) return hasDigit(value);
      const bare = value.replace(/[.!,;]+$/, '');
      return hasDigit(bare) || /[^A-Za-z0-9]/.test(bare) || (/[a-z]/.test(bare) && /[A-Z]/.test(bare)) || bare.length >= 20;
    },
  },
  // A long run inside a link's path ("/recipes/ChickenAndVegetableSoup2026") is an address, not a key; the value of a credential-named query parameter still is one, in any letters (a hex key has no capitals)
  { kind: 'secret', what: 'a long key-like string', pattern: /\b[A-Za-z0-9+/_-]{40,}={0,2}/g, accept: (match, head) => afterCredentialParam(head) || (mixesCases(match) && !insideLink(head)) },
  { kind: 'detail', what: 'an email address', pattern: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g },
  { kind: 'detail', what: 'a phone number', pattern: /(?<![\w.])\+?\d[\d\s().-]{8,40}\d(?!\w)/g, accept: (match) => match.replace(/\D/g, '').length >= 9 },
];

/** The first characters of a match, enough to find it and never enough to use it. */
function sampleOf(match: string): string {
  const trimmed = match.trim();
  return trimmed.length <= 6 ? `${trimmed.slice(0, 2)}…` : `${trimmed.slice(0, 6)}…`;
}

/**
 * What looks like a secret or a personal detail in one piece of text; the caller names the part it came from. With `code`, the
 * text is a program: a name like "token" set to something worked out is not a key, only a quoted value is.
 */
export function findInText(text: string | null | undefined, where: string, { code = false, open = '', secretsOnly = false }: { code?: boolean; /** What the program is already in where `text` starts. */ open?: Lexical; /** Stop at the first secret and look for nothing else: for a caller that only asks whether there is one. */ secretsOnly?: boolean } = {}): Finding[] {
  if (!text) return [];
  const found: Finding[] = [];
  const taken: [number, number][] = [];
  for (const { kind, what, pattern, accept } of PATTERNS) {
    if (secretsOnly && kind !== 'secret') continue;
    pattern.lastIndex = 0;
    const written = writtenThrough(text, open);
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      // In `"password": x` the quote before the name opens the name, not a string around it
      const from = () => (/["'`]/.test(text.charAt(start - 1)) && /^[A-Za-z][A-Za-z _-]*["'`]/.test(match[0]) ? start - 1 : start);
      if (accept && !accept(match[0], text.slice(Math.max(0, start - HEAD_CHARS), start), code, text.charAt(start + match[0].length), () => written(from()))) continue;
      const end = start + match[0].length;
      // The same text is reported once, under the first and most serious name it matches
      if (taken.some(([from, to]) => start < to && from < end)) continue;
      taken.push([start, end]);
      found.push({ kind, where, what, sample: sampleOf(match[0]) });
      if (secretsOnly) return found;
    }
  }
  return found;
}

/** Whether anything found must be taken out before sharing. */
export const blocksSharing = (findings: Finding[]): boolean => findings.some((finding) => finding.kind === 'secret');

/** A link is held to more names than words are: any value of one of these is a way in. */
const LINK_CREDENTIAL_WORDS: ReadonlySet<string> = new Set([...CREDENTIAL_WORDS, 'pass', 'passcode', 'passphrase', 'jwt', 'bearer', 'session', 'sessionid', 'sid', 'otp', 'creds', 'code', 'hapikey']);
/** "authkey", "apitoken", "clientsecret", "PHPSESSID": a parameter's word that ends like one of these is one too. */
const ENDS_LIKE_A_CREDENTIAL = /(?:key|keys|token|tokens|secret|secrets|password|sessid)$/;
const namesLinkCredential = (name: string) => wordsOf(name).some((word) => LINK_CREDENTIAL_WORDS.has(word) || ENDS_LIKE_A_CREDENTIAL.test(word));

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LONG_HEX = /[0-9a-f]{32,}/i;
/** Sites that hold code, where a whole commit hash after one of these words names a version of a page, not a key. */
const CODE_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'huggingface.co']);
const BEFORE_A_VERSION = new Set(['blob', 'tree', 'commit', 'commits', 'blame', 'raw']);
const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** GitHub's own mark for a file in a change ("#diff-<hash>L10"). */
const GITHUB_DIFF = /^#diff-[0-9a-f]{64}(?:[LR]\d+(?:-[LR]\d+)?)?$/i;
const digitsIn = (value: string) => value.replace(/\D/g, '').length;

const kindOf = (char: string) => (/[a-z]/.test(char) ? 'small' : /[A-Z]/.test(char) ? 'capital' : /\d/.test(char) ? 'digit' : null);

/**
 * How often a run changes between small letters, capitals and digits. A key changes all the time; a name seldom does. A
 * capital starting a word ("Soup") and a change across "-" or "_" are how names are written, so they are not counted.
 */
function kindChanges(run: string): number {
  let changes = 0;
  for (let index = 1; index < run.length; index += 1) {
    const before = kindOf(run[index - 1]);
    const after = kindOf(run[index]);
    if (before && after && before !== after && !(before === 'capital' && after === 'small')) changes += 1;
  }
  return changes;
}

/** Letters and digits with nothing between them that are a key by themselves: a shorter hex one, small letters and digits, or capitals and digits. */
const unbrokenKey = (run: string) =>
  (/^[0-9a-f]{20,31}$/i.test(run) && /[a-f]/i.test(run) && /\d/.test(run)) ||
  (/^[a-z0-9]{20,}$/.test(run) && /[a-z]/.test(run) && digitsIn(run) >= 4) ||
  (/^[A-Z0-9]{20,}$/.test(run) && /[A-Z]/.test(run) && digitsIn(run) >= 2);

/** The 12 hex characters an article's address ends in after its words or a year ("...-your-own-server-1a2b3c4d5e6f"). */
const ARTICLE_ID = /(?<=(?:^|-)(?:[A-Za-z]+|(?:19|20)\d{2}))-[0-9a-f]{12}$/;
/** Words joined with "-" with a real word among them ("getting-started-2026"): a page's name. */
const namesAPage = (part: string) => part.includes('-') && part.split(/[-_]/).some((piece) => /^\p{L}[\p{L}\p{M}]{3,}$/u.test(piece));

/** Whether one part of a link, between its separators, looks like a key and not like the name of a page. */
function looksLikeKey(part: string, before: string | undefined): boolean {
  // "/token/abc12345": what follows such a word is one, however short
  if (before && LINK_CREDENTIAL_WORDS.has(before.toLowerCase().replace(/[-_]/g, '')) && part.length >= 8 && /\d/.test(part) && !namesAPage(part)) return true;
  if (UUID.test(part) || LONG_HEX.test(part)) return true;
  const words = part.replace(ARTICLE_ID, '');
  if (words.match(/[A-Za-z0-9]+/g)?.some(unbrokenKey)) return true;
  return !!words.match(/[A-Za-z0-9_-]{20,}/g)?.some((run) => kindChanges(run) >= 5);
}

const partsOf = (text: string) => decoded(text).split(/[/?&#=;:,]+/).filter(Boolean);

/** Addresses that are themselves the key: whoever has one can use it. */
function isHookAddress(host: string, path: string): boolean {
  if (['hooks.slack.com', 'hooks.zapier.com', 'maker.ifttt.com'].includes(host)) return true;
  if (host === 'api.telegram.org') return /\/bot/i.test(path);
  return /(?:^|\.)discord(?:app)?\.com$/.test(host) && /\/api(?:\/v\d+)?\/webhooks\//i.test(path);
}

/** Addresses that stand for someone's own machine or hook for a while: never a page that shows how, and often the way in. */
const TEMPORARY_HOSTS = ['.m.pipedream.net', '.trycloudflare.com', '.ngrok.io', '.ngrok.app', '.ngrok.dev', '.ngrok-free.app', '.ngrok-free.dev'];

/** A YouTube playlist's id looks like a key and is not one. */
const YOUTUBE_PLAYLIST = /([?&])list=(?:PL|UU|FL|RD|OLAK5uy_)[A-Za-z0-9_-]+(?=&|$)/;

/** A link as a browser reads it: what is written as %2D is the same character. A broken escape is left as it is. */
const decoded = (text: string) =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

const hostOf = (url: URL) => url.hostname.replace(/\.+$/, '');

/** Where a link leads, as host and path: how an example is told apart from an app's own address. Null for what is no link. */
export function addressOf(link: string): string | null {
  try {
    const url = new URL(link);
    return `${hostOf(url)}${url.port ? `:${url.port}` : ''}${decoded(url.pathname).replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return null;
  }
}

/** The same place, or one inside the other: "/s/abc" gives away as much as "/s/abc/mcp". A bare host is not "inside". */
export function sameWayIn(one: string, other: string): boolean {
  const inside = (path: string, start: string) => start.includes('/') && path.startsWith(`${start}/`);
  return one === other || inside(one, other) || inside(other, one);
}

/**
 * The example link a maker adds for an app people must run themselves. It goes out with the template, so it is held to more
 * than words are: https only, no sign-in in it, and nothing in it that looks like a key (in its host, its path, its query
 * or what follows a #). Says what is wrong with it in words, or null when it may be shared.
 */
export function exampleRefusal(link: string): string | null {
  const key = 'a link with a key in it';
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return 'a link that does not start with https://';
  }
  if (url.protocol !== 'https:') return 'a link that does not start with https://';
  if (url.username || url.password) return 'a link with a sign-in in it';
  // As it is written and as a browser would read it
  for (const text of [url.href, decoded(url.href)]) {
    const secret = findInText(text, 'example').find((finding) => finding.kind === 'secret');
    if (secret) return secret.what;
    // Any value of a parameter named like a credential ("?key=", "#access_token=", "?user[token]="), however short
    for (const [, name] of text.matchAll(/[?&#;]([A-Za-z0-9_.\-[\]]+)=[^&#;]/g)) {
      if (namesLinkCredential(name)) return key;
    }
  }
  const host = hostOf(url);
  if (isHookAddress(host, decoded(url.pathname))) return key;
  if (TEMPORARY_HOSTS.some((end) => host.endsWith(end))) return 'a temporary private address';
  // A name in Arabic or another script arrives as "xn--" and letters and digits that only look like a key
  if (host.split('.').some((label) => (label.startsWith('xn--') ? UUID.test(label) || LONG_HEX.test(label) : looksLikeKey(label, undefined)))) return key;
  const path = partsOf(url.pathname);
  const version = (part: string, before: string | undefined) => CODE_HOSTS.has(host) && BEFORE_A_VERSION.has(before ?? '') && COMMIT_HASH.test(part);
  if (path.some((part, index) => !version(part, path[index - 1]) && looksLikeKey(part, path[index - 1]))) return key;
  const query = /(?:^|\.)youtube\.com$|^youtu\.be$/.test(host) ? url.search.replace(YOUTUBE_PLAYLIST, '$1') : url.search;
  const rest = partsOf(`${query}${host === 'github.com' && GITHUB_DIFF.test(url.hash) ? '' : url.hash}`);
  if (rest.some((part, index) => looksLikeKey(part, rest[index - 1]))) return key;
  return null;
}
