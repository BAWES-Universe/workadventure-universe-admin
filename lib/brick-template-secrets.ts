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
  accept?: (match: string, head: string) => boolean;
}

const hasDigit = (value: string) => /\d/.test(value);
/** The text before a match ends inside a link (https://...): what follows is an address, not a key. */
const insideLink = (head: string) => /(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/\S*$/i.test(head);
/** The words a query parameter is named with when it carries a credential ("key", "access_token", "X-Amz-Signature", "apiKey"). Whole words only: "keyword" is not "key". */
const CREDENTIAL_WORDS = new Set(['key', 'apikey', 'accesskey', 'accesstoken', 'authtoken', 'token', 'secret', 'password', 'passwd', 'pwd', 'auth', 'authorization', 'sig', 'signature', 'credential', 'credentials']);
/** The value of a link's query parameter that is named like a credential ("?key=", "&access_token=", "&sig="): that one is a key, not an address. */
const afterCredentialParam = (head: string) => {
  const name = /[?&;]([A-Za-z0-9_.-]*)=$/.exec(head)?.[1];
  return name !== undefined && namesCredential(name);
};
/** Split at separators and where a capital follows a small letter ("apiKey"), then every word is looked at on its own */
const namesCredential = (name: string, words: ReadonlySet<string> = CREDENTIAL_WORDS) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_.\-[\]]+/)
    .some((word) => words.has(word));
const mixesCases = (value: string) => /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);

const PATTERNS: Pattern[] = [
  { kind: 'secret', what: 'a private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { kind: 'secret', what: 'an AI or API key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { kind: 'secret', what: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g },
  { kind: 'secret', what: 'a Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'secret', what: 'an AWS key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'secret', what: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'secret', what: 'a payment key', pattern: /\b[sr]k_(?:live|test)_[0-9a-zA-Z]{16,}/g },
  { kind: 'secret', what: 'a sign-in token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'secret', what: 'a bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { kind: 'secret', what: 'a link with a password in it', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi },
  {
    kind: 'secret',
    what: 'a password or key written out',
    pattern: /\b(?:password|passwd|passcode|secret|token|api[ _-]?key|access[ _-]?key)\b["']?\s*(?:is\s*[=:]?|=|:)\s*["']?[A-Za-z0-9_\-/+=.!@#$%^&*]{8,}/gi,
    // "the password is something you give it" is a sentence, so after "is" a password has a digit in it. Written as "password: x" or
    // "password = x" it is an assignment and looks like a password without needing a digit: a symbol, mixed case or a long run counts
    // too. A plain word ("password: required", "token: confidential") is prose and is left alone
    accept: (match) => {
      const value = match.replace(/^[^=:]*?(?:\bis\b\s*[=:]?|=|:)\s*["']?/i, '');
      if (!/^[^=:]*?[=:]/.test(match)) return hasDigit(value);
      const bare = value.replace(/[.!,;]+$/, '');
      return hasDigit(bare) || /[^A-Za-z0-9]/.test(bare) || (/[a-z]/.test(bare) && /[A-Z]/.test(bare)) || bare.length >= 20;
    },
  },
  // A long run inside a link's path ("/recipes/ChickenAndVegetableSoup2026") is an address, not a key; the value of a credential-named query parameter still is one, in any letters (a hex key has no capitals)
  { kind: 'secret', what: 'a long key-like string', pattern: /\b[A-Za-z0-9+/_-]{40,}={0,2}/g, accept: (match, head) => afterCredentialParam(head) || (mixesCases(match) && !insideLink(head)) },
  { kind: 'detail', what: 'an email address', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: 'detail', what: 'a phone number', pattern: /(?<![\w.])\+?\d[\d\s().-]{8,}\d(?!\w)/g, accept: (match) => match.replace(/\D/g, '').length >= 9 },
];

/** The first characters of a match, enough to find it and never enough to use it. */
function sampleOf(match: string): string {
  const trimmed = match.trim();
  return trimmed.length <= 6 ? `${trimmed.slice(0, 2)}…` : `${trimmed.slice(0, 6)}…`;
}

/** What looks like a secret or a personal detail in one piece of text; the caller names the part it came from. */
export function findInText(text: string | null | undefined, where: string): Finding[] {
  if (!text) return [];
  const found: Finding[] = [];
  const taken: [number, number][] = [];
  for (const { kind, what, pattern, accept } of PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      if (accept && !accept(match[0], text.slice(0, start))) continue;
      const end = start + match[0].length;
      // The same text is reported once, under the first and most serious name it matches
      if (taken.some(([from, to]) => start < to && from < end)) continue;
      taken.push([start, end]);
      found.push({ kind, where, what, sample: sampleOf(match[0]) });
    }
  }
  return found;
}

/** Whether anything found must be taken out before sharing. */
export const blocksSharing = (findings: Finding[]): boolean => findings.some((finding) => finding.kind === 'secret');

/** A link is held to more names than words are: any value of one of these is a way in. */
const LINK_CREDENTIAL_WORDS: ReadonlySet<string> = new Set([...CREDENTIAL_WORDS, 'pass', 'passcode', 'jwt', 'session', 'sessionid', 'code', 'tokens', 'hapikey']);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const LONG_HEX = /[0-9a-f]{32,}/i;
/** After one of these a long hex run names a version of a page ("/commit/1a2b..."), not a key. */
const BEFORE_A_VERSION = new Set(['blob', 'tree', 'commit', 'raw']);
const digitsIn = (value: string) => value.replace(/\D/g, '').length;

/** Whether one part of a link, between its separators, looks like a key and not like the name of a page. */
function looksLikeKey(part: string, before: string | undefined): boolean {
  if (UUID.test(part)) return true;
  if (LONG_HEX.test(part) && !BEFORE_A_VERSION.has(before ?? '')) return true;
  // 20 or more with small letters, capitals and several digits, whether or not "-" and "_" cut it up
  if (part.match(/[A-Za-z0-9_-]{20,}/g)?.some((run) => mixesCases(run) && digitsIn(run) >= 3)) return true;
  // 32 or more letters and digits with nothing between them, in any case (hex is judged above)
  return !!part.match(/[A-Za-z0-9]{32,}/g)?.some((run) => !/^[0-9a-f]+$/i.test(run) && /[A-Za-z]/.test(run) && digitsIn(run) >= 4);
}

/** A link as a browser reads it: what is written as %2D is the same character. A broken escape is left as it is. */
const decoded = (text: string) =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/** Where a link leads, as host and path: how an example is told apart from an app's own address. Null for what is no link. */
export function addressOf(link: string): string | null {
  try {
    const url = new URL(link);
    return `${url.host}${decoded(url.pathname).replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The example link a maker adds for an app people must run themselves. It goes out with the template, so it is held to more
 * than words are: https only, no sign-in in it, and nothing in it that looks like a key (in its host, its path, its query
 * or what follows a #). Says what is wrong with it in words, or null when it may be shared.
 */
export function exampleRefusal(link: string): string | null {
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
      if (namesCredential(name, LINK_CREDENTIAL_WORDS)) return 'a link with a key in it';
    }
  }
  const parts = decoded(`${url.pathname}${url.search}${url.hash}`).split(/[/?&#=;:,]+/).filter(Boolean);
  if (parts.some((part, index) => looksLikeKey(part, parts[index - 1]))) return 'a link with a key in it';
  if (url.hostname.split('.').some((label) => UUID.test(label) || LONG_HEX.test(label))) return 'a link with a key in it';
  return null;
}
