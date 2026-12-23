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
  accept?: (match: string, head: string, code: boolean, next: string) => boolean;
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
/** The words a query parameter is named with when it carries a credential ("key", "access_token", "X-Amz-Signature", "apiKey"). Whole words only: "keyword" is not "key". */
const CREDENTIAL_WORDS = new Set(['key', 'apikey', 'accesskey', 'accesstoken', 'authtoken', 'token', 'secret', 'password', 'passwd', 'pwd', 'auth', 'authorization', 'sig', 'signature', 'credential', 'credentials']);
/** The value of a link's query parameter that is named like a credential ("?key=", "&access_token=", "&sig="): that one is a key, not an address. */
const afterCredentialParam = (head: string) => {
  const name = /[?&;]([A-Za-z0-9_.-]*)=$/.exec(head)?.[1];
  if (name === undefined) return false;
  // Split at separators and where a capital follows a small letter ("apiKey"), then every word is looked at on its own
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_.-]+/)
    .some((word) => CREDENTIAL_WORDS.has(word));
};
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
  { kind: 'secret', what: 'a link with a password in it', pattern: /\b[a-z][a-z0-9+.-]{0,40}:\/\/[^\s:@/]{1,256}:[^\s@/]{1,512}@/gi },
  {
    kind: 'secret',
    what: 'a password or key written out',
    pattern: /\b(?:password|passwd|passcode|secret|token|api[ _-]?key|access[ _-]?key)\b["']?\s*(?:is(?:\s*[=:])?|=|:)\s*["'`]?[A-Za-z0-9_\-/+=.!@#$%^&*]{8,}/gi,
    // "the password is something you give it" is a sentence, so after "is" a password has a digit in it. Written as "password: x" or
    // "password = x" it is an assignment and looks like a password without needing a digit: a symbol, mixed case or a long run counts
    // too. A plain word ("password: required", "token: confidential") is prose and is left alone
    accept: (match, head, code, next) => {
      const value = match.replace(/^[^=:]*?(?:\bis\b(?:\s*[=:])?|=|:)\s*["'`]?/i, '');
      // In code, `const token = this.nextToken()` is not a key written out: an unquoted value that is a call, a lookup or a name is
      // worked out. In a comment or inside a longer string it is words, read as written
      if (code && !/["'`]/.test(match.charAt(match.length - value.length - 1)) &&
        (next === '(' || next === '[' || /^(?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*;?$|^[A-Za-z_$]+;?$/.test(value)) && !inWords(head, match)) return false;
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
export function findInText(text: string | null | undefined, where: string, { code = false } = {}): Finding[] {
  if (!text) return [];
  const found: Finding[] = [];
  const taken: [number, number][] = [];
  for (const { kind, what, pattern, accept } of PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      if (accept && !accept(match[0], text.slice(Math.max(0, start - HEAD_CHARS), start), code, text.charAt(start + match[0].length))) continue;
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
