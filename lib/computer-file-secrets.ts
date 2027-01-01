/**
 * What is left out of the list and the downloads of a Brick computer's files (item 55, approved 23 Dec: "leave out sign-ins and keys").
 * Pure: paths and bytes in, yes or no out. Three layers, because none is enough alone:
 *
 *  1. **Where the computer keeps them.** Everything hidden (a name that starts with a dot): the agent's settings and keys (`.hermes`), the browser's
 *     profile with its sign-ins (`.config`), the job keys (`.universe`), `.ssh`, `.aws`, `.netrc`, `.git-credentials`, `.env`, `.git`.
 *  2. **What they are called.** Key files, cookie and password stores, credential files, and a browser profile wherever it was put.
 *  3. **What is in them.** A private key, a service's key or token, a signed-in cookie, or a written-down password, under any name. A tar, a zip
 *     and a gzip file are known by their first bytes and opened; one of these that cannot be checked is left out. A Word file's text is read as
 *     notes.
 *
 * What this cannot see, said plainly: a secret inside a format it does not open (7z, rar, bzip2, xz, zstd, the text of a PDF or a picture), one
 * written in words this does not know, and a random string with nothing about it that says it is a key. So the screen tells the person to check a
 * file before they share it.
 */
import { setImmediate as otherWork } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createGunzip, inflateRaw } from 'node:zlib';
import { looksLikeTar, readTar } from '@/lib/tar-reader';

/** Folders that are built again by their tools and are never the person's own files: left out, as the list of files already does. */
const REBUILT = new Set(['node_modules', '__pycache__']);
/** Folders that by convention hold nothing but keys. */
const SECRET_FOLDERS = new Set(['secrets', 'private_keys', 'private-keys', 'privatekeys']);

const SECRET_NAMES: readonly RegExp[] = [
  // Keys and key stores
  /^(id_(rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk))([._-].*)?$/,
  /\.(pem|p12|pfx|p8|jks|keystore|ppk|kdbx|kdb|ovpn|tfvars|mobileprovision|session|keychain|keychain-db|gpg|pgp)$/,
  /\.tfstate(\.backup)?$/,
  /^(secring|trustdb)(\..*)?$/,
  /^wallet\.dat$/,
  // Environment files
  /(^|\.)env$/,
  /(^|\.)env\.(local|prod|production|dev|development|test|staging|secret|secrets)(\..*)?$/,
  // Credential files
  /(^|[._ -])credentials?(\.(json|ya?ml|csv|txt|ini|xml|toml|env|db|cfg|conf))?$/,
  /^creds(\.(json|ya?ml|csv|txt|ini|toml))?$/,
  /^secrets?(\.(json|ya?ml|csv|txt|ini|toml|env|xml|conf))?$/,
  /client[_-]?secret.*\.json$/,
  /service[_-]?account.*\.json$/,
  /^(auth|token|tokens|oauth|oauth_token|session|sessions|apikeys?|api[_-]keys?)\.(json|txt|ya?ml|toml|ini|db)$/,
  /^access[_-]?keys?.*\.csv$/,
  /^(netrc|_netrc|kubeconfig|htpasswd|npmrc|pypirc|git-credentials)$/,
  /^(my[._ -]?|saved[._ -]?|chrome[._ -]|firefox[._ -])?passwords?(\.(txt|csv|json|md|ya?ml|xlsx?|ods|docx?|pdf|html?))?$/,
  /[._ -]passwords\.(csv|txt|json|xlsx?)$/,
  // Sign-ins a browser or a script keeps
  /^cookies?([._-].*)?\.(txt|json|sqlite|sqlite3|db|pkl|pickle)$/,
  /[._-]cookies\.(txt|json|sqlite|sqlite3|db|pkl|pickle)$/,
  /^cookies(-journal)?$/,
  /^(login data( for account)?|web data)(-journal)?$/,
  /^local state$/,
  /^(logins(-backup)?\.json|key[34]\.db|signons\.sqlite|cert9\.db)$/,
  /(^|[._-])storage[_-]?state.*\.json$/,
];

/** A file that only a browser profile holds: the folder it is in is that profile, and none of it is shown. */
const PROFILE_MARKERS = new Set(['local state', 'login data', 'cookies.sqlite', 'key4.db', 'logins.json']);

/** A name's segments, a backslash counted as a separator too (some unzip tools read it as one). */
const segmentsOf = (path: string): string[] => path.split(/[/\\]/);

export function secretName(name: string): boolean {
  const low = name.toLowerCase();
  return SECRET_NAMES.some((shape) => shape.test(low));
}

/**
 * Whether a path (from the home folder) may be listed and downloaded, by its names alone. False for a path that is not a plain relative one: an
 * absolute one, one with an empty, `.` or `..` part, or with a control character.
 */
export function shownPath(path: string): boolean {
  if (!path || path.length > 1024 || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const parts = segmentsOf(path);
  // Also refuses an empty part, `.`, `..` and every hidden name
  if (parts.some((part) => part === '' || part.startsWith('.'))) return false;
  if (/^[a-z]:$/i.test(parts[0])) return false;
  if (parts.some((part) => REBUILT.has(part))) return false;
  if (parts.slice(0, -1).some((part) => SECRET_FOLDERS.has(part.toLowerCase()))) return false;
  return !secretName(parts[parts.length - 1]);
}

/** The folder that is a browser profile because of this file, or null. The home folder itself is never one (its own marker file is already hidden by name). */
export function profileFolderOf(path: string): string | null {
  const at = path.lastIndexOf('/');
  if (at < 0) return null;
  return PROFILE_MARKERS.has(path.slice(at + 1).toLowerCase()) ? path.slice(0, at) : null;
}

/** A name inside a packed file that says the pack carries sign-ins or keys. Plain hidden files (`.gitignore`, `.DS_Store`) do not. */
function secretInsidePack(name: string): boolean {
  const parts = segmentsOf(name.toLowerCase()).filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) return false;
  if (parts.slice(0, -1).some((part) => ['.ssh', '.aws', '.gnupg', '.hermes', '.universe', '.docker', '.kube', 'gcloud', 'universe-chromium'].includes(part) || SECRET_FOLDERS.has(part))) return true;
  // A zip may hold a name of 64 KB: its end is what says what it is
  const last = parts[parts.length - 1].slice(-1024);
  return secretName(last.replace(/^\./, '')) || /^\.(env(\..*)?|netrc|npmrc|pypirc|git-credentials)$/.test(last);
}

/** Cheap look before the exact ones: no shape below can match a text without one of these. */
const MAYBE = /-----BEGIN|PuTTY-User-Key|AKIA|ASIA|gh[pousr]_|github_pat_|sk-|sk_live_|rk_live_|xox[abprs]-|AIza|ya29\.|1\/\/0|npm_|SG\.|eyJ|cjt_|glpat-|hf_|[Bb]earer|httpOnly|HttpOnly|HTTP Cookie File|Netscape HTTP Cookie|:\/\/|AccountKey=|:AA[A-Za-z0-9_-]{30}/;
/** A token's body must hold a digit: `sk-xxxxxxxx…` in a document is not a key. */
const WITH_DIGIT = String.raw`(?=[A-Za-z_-]{0,200}\d)`;
const KEY_SHAPES: readonly RegExp[] = [
  /-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----/,
  /PuTTY-User-Key-File-\d/,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/,
  new RegExp(String.raw`\bsk-(ant-|proj-|svcacct-|or-v1-)?${WITH_DIGIT}[A-Za-z0-9_-]{24,}`),
  /\b(sk|rk)_live_[A-Za-z0-9]{20,}/,
  /\bxox[abprs]-\d[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bya29\.[0-9A-Za-z_-]{30,}/,
  new RegExp(String.raw`\b1\/\/0${WITH_DIGIT}[0-9A-Za-z_-]{30,}`),
  /\bnpm_[A-Za-z0-9]{36}/,
  /\bSG\.[A-Za-z0-9_-]{20,100}\.[A-Za-z0-9_-]{30}/,
  // Only at the start of a run of token characters: a long run of "eyJ-eyJ-" is then looked at once, not once for each
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,1000}\.eyJ[A-Za-z0-9_-]{6,3000}\.[A-Za-z0-9_-]{10}/,
  /\bcjt_[A-Za-z0-9_-]{16,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  new RegExp(String.raw`\bhf_${WITH_DIGIT}[A-Za-z0-9]{30,}`),
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}/,
  /\bAccountKey=[A-Za-z0-9+/]{60,}/,
  new RegExp(String.raw`\b[Bb]earer\s+${WITH_DIGIT}[A-Za-z0-9._~+/-]{24,}`),
  // A browser's cookies written out (Netscape's file, or the JSON a driver saves with `httpOnly` beside a domain)
  /# (Netscape )?HTTP Cookie File/,
  /"(httpOnly|HttpOnly)"\s*:\s*(true|false)/,
];
/** A login in an address, with a password that is not a placeholder (8 or more characters, one of them a digit). */
const ADDRESS_LOGIN = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@:"'<>]{1,100}:(?=[^\s/@"'<>]*\d)(?![^\s/@"'<>]*[${}<>])[^\s/@"'<>]{8,200}@[A-Za-z0-9[]/;

/** In settings, notes and tables (not in program code, where the same words are ordinary) a password or key written as a value. */
const WRITTEN_IN = /\.(json|ya?ml|toml|ini|cfg|conf|properties|txt|md|csv|tsv|env|sh|log|xml)$|^[^.]*$/i;
const WRITTEN_SECRET =
  /(?:password|passwd|passphrase|client[_-]?secret|secret[_-]?key|secret|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token|\bpwd)["']?[ \t]*[:=][ \t]*["']?([^\s"',;)(\]}{<>]{8,200})/gi;
/** In program code, and anywhere else, a password or key written out as a quoted value: `apiKey: "…"`, `PASSWORD = '…'`, `password: str = "…"`. */
const QUOTED_SECRET =
  /(?:password|passwd|passphrase|(?<![a-z])pwd|client[_-]?secret|secret[_-]?key|secret|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token)["'`]?\]?[ \t]{0,8}(?::[ \t]{0,8}[A-Za-z_][\w.[\]]{0,40}[ \t]{0,8})?(?:===?|!==?|=>|:=|=|:)[ \t]{0,8}["'`]([^"'`\s]{8,200})["'`]/gi;
const PLACEHOLDER = /x{3,}|\*{3,}|\.{3,}|your|example|change[_-]?me|placeholder|dummy|redacted|^\$|^env\.|^process\./i;

/** Notes and settings, where a password needs no digit to be one. Not JSON: an app keeps the words of its screens there. */
const NOTES_OR_SETTINGS = /\.(txt|md|markdown|text|rtf|org|ya?ml|toml|ini|cfg|conf|properties|env)$|^[^.]*$/i;
/** `Password: …`, `pwd = …` */
const NAMED_PASSWORD = /(?<![a-z])(?:pass(?:word|wd|code|phrase)|pwd)[*_"'`]{0,4}[ \t]{0,8}(?::=?|=|：)[ \t]{0,8}[*_"'`]{0,4}[ \t]{0,8}([^\s*"'`]{4,200})/giu;
/** `The password is …`, `the password for the office wifi is …` */
const SAID_PASSWORD =
  /(?<![a-z])(?:pass(?:word|wd|code|phrase)|pwd)(?:[ \t]{1,8}(?:for|to|of|on)(?:[ \t]{1,8}[^\s:=]{1,30}){1,4}?)?[ \t]{1,8}is[ \t]{0,8}:?[ \t]{0,8}[*_"'`]{0,4}[ \t]{0,8}([^\s*"'`]{4,200})/giu;
/** The same in Arabic: كلمة المرور، كلمة السر، الرقم السري، followed by a colon or by هي / هو. */
const ARABIC_PASSWORD =
  /(?:كلم[ةه][ \t]{1,4}(?:ال)?(?:مرور|سر)|الرقم[ \t]{1,4}السري|الباسورد)[*_]{0,4}(?:[ \t]{1,8}[^\s:=：]{1,30}){0,4}?(?:[ \t]{0,8}[:=：]|[ \t]{1,8}(?:هي|هو))[ \t]{0,8}[*_"'`]{0,4}[ \t]{0,8}([^\s*"'`]{4,200})/gu;
/** `Pass: …`, only where it starts a line or an item, or follows what it is the pass of: a "boarding pass: …" is not one. */
const SHORT_PASSWORD =
  /pass(?=[*_"'`]{0,4}[ \t]{0,8}[:=：])(?<=(?:^|[\r\n,;|/•]|(?<![a-z])(?:wi-?fi|db|admin|root|ssh|ftp|smtp|router|server|login|account|e?mail|user)|(?<![a-z])(?:user(?:name)?|login)[ \t]{0,4}[:=][ \t]{0,4}[^\s]{1,60})[ \t]{0,8}(?:(?:[-+>*]|\d{1,3}[.)])[ \t]{1,4})?[*_]{0,4}pass)[*_"'`]{0,4}[ \t]{0,8}(?::=?|=|：)[ \t]{0,8}[*_"'`]{0,4}[ \t]{0,8}([^\s*"'`]{4,200})/giu;
/** Words that follow "password" in a sentence about passwords, and are not one. */
const NOT_A_PASSWORD = new Set(
  (
    'required optional string text type field hidden empty none null true false here same below above saved stored hashed encrypted protected needed ' +
    'incorrect wrong invalid correct valid reset forgot forgotten change changed update updated enter leave must should minimum maximum least ' +
    'case sensitive secure strong weak missing expired shared sent kept what that this with from when where will have been your their ' +
    'password passwd passcode passphrase click visit contact prompt stdin always never auto ' +
    'مطلوبة مطلوب خاطئة صحيحة مخفية اختيارية محفوظة التي الخاصة كلمة'
  ).split(' '),
);
/** What a sentence says of a password ("the password is important"). After a label (`Password: …`) the same word is taken as the password. */
const SAID_OF_A_PASSWORD = new Set(
  (
    'important necessary confidential private personal unique different mandatory compulsory available ready done fine good safe unsafe secret ' +
    'yours enough visible masked blank compromised leaked unknown known attached critical essential irrelevant unchanged ' +
    'مهمة مهم ضرورية ضروري سرية سري طويلة قصيرة قوية ضعيفة جديدة قديمة'
  ).split(' '),
);
/** A link written where a password goes: a web address, or an address of any other kind. */
const LINK = /^(?:(?:[a-z][a-z0-9+.-]{0,30}:)?\/\/(?=[^/])|www\.)/i;
/** What may stand before a link and is not part of it: `<…>`, `(…)`, `[words](…)`. */
const BEFORE_LINK = /^(?:[<(]|\[[^\]\r\n]{0,80}\]\()?/;
/** A link given as a quoted value to a password, also in program code. */
const QUOTED_PASSWORD_LINK =
  /(?:password|passwd|passphrase|(?<![a-z])pwd)["'`]?\]?[ \t]{0,8}(?::[ \t]{0,8}[A-Za-z_][\w.[\]]{0,40}[ \t]{0,8})?(?:===?|!==?|=>|:=|=|:)[ \t]{0,8}["'`](?=(?:[a-z][a-z0-9+.-]{0,30}:)?\/\/[^/]|www\.)/gi;
/** The longest address looked through, the usual limit for a URL. A longer one cannot be judged. */
const ADDRESS_MAX = 2048;
/** A web address taken apart: a host with no login before it, then its path, query and fragment. */
const WEB_PARTS = /^(?:(?:https?:)?\/\/|(?=www\.))(?:[\p{L}\p{N}.-]+|\[[\da-f:.]+\])(?::\d{1,5})?(\/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/iu;
/** A plain word: letters, hyphens and underscores, each run of letters as long as a word is. */
const PLAIN_WORD = /^\p{L}{1,15}(?:[-_]\p{L}{1,15}){0,10}$/u;
/** A language or locale: `en`, `en-US`, `es-419`, `zh-Hans-CN`. */
const LOCALE = /^[a-z]{2,3}(?:[-_][a-z]{4})?(?:[-_](?:[a-z]{2}|\d{3}))?$/i;
/** The only parts of a query that are plainly harmless: the language, and the place in a form as a short number. */
const HARMLESS_QUERY = /^(?:(?:lang|language|locale|hl)(?:=(?:[a-z]{2,3}(?:[-_][a-z]{4})?(?:[-_](?:[a-z]{2}|\d{3}))?)?)?|(?:step|page)(?:=\d{0,3})?)$/i;
/** The only fragments that are plainly harmless. */
const HARMLESS_ANCHOR = /^(?:reset|help|faq|top|password|forgot)?$/i;
/** The punctuation of the sentence or markup around a link. */
const AFTER_LINK = /(?<![.,;:!?)\]}'*_|…»”’،؛؟])[.,;:!?)\]}'*_|…»”’،؛؟]+$/u;

/**
 * Whether a link is clearly harmless: a web address with no login in it, every part of its path a plain word or a locale, no query but the parts
 * above and no fragment but the words above.
 */
function harmlessLink(link: string): boolean {
  const parts = WEB_PARTS.exec(link.replace(/&amp;/g, '&').replace(AFTER_LINK, ''));
  if (!parts) return false;
  const [, path = '', query = '', fragment = ''] = parts;
  if (!path.split('/').every((part) => part === '' || PLAIN_WORD.test(part) || LOCALE.test(part))) return false;
  return query.split('&').every((pair) => pair === '' || HARMLESS_QUERY.test(pair)) && HARMLESS_ANCHOR.test(fragment);
}

/** Where the link written at `from` starts, or -1 when none is written there. */
function linkAt(text: string, from: number): number {
  const start = from + BEFORE_LINK.exec(text.slice(from, from + 100))![0].length;
  return LINK.test(text.slice(start, start + 40)) ? start : -1;
}

/** What may follow a link on its line: punctuation and markup only, read up to the first letter or digit. */
const NO_WORDS = /[^\p{L}\p{N}\r\n]*/uy;

/**
 * Whether the link that starts at `from`, after a password's label, may carry a secret: every link does unless it is clearly harmless. The whole
 * link is read, past where the shape that found it stopped. One that runs to the edge of a piece is judged with the next, when it is whole. In
 * notes and settings (`wholeLine`) the rest of its line must hold no word or number either: a password may be written after a harmless link.
 */
function addressCarriesSecret(text: string, from: number, final: boolean, wholeLine = false): boolean {
  let link = /^[^\s"<>`]*/.exec(text.slice(from, from + ADDRESS_MAX + 1))![0];
  if (link.length > ADDRESS_MAX) return true;
  if (!final && from + link.length === text.length) return false;
  if (text[from - 1] === "'") link = link.split("'")[0];
  if (!harmlessLink(link)) return true;
  if (!wholeLine) return false;
  NO_WORDS.lastIndex = from + link.length;
  NO_WORDS.exec(text);
  return /^[\p{L}\p{N}]/u.test(text.slice(NO_WORDS.lastIndex, NO_WORDS.lastIndex + 2));
}

/** What a check, a job or a mark came to: after a bare "Pass:" one of these is not a password, and any other word is taken as one. */
const RESULTS = new Set(
  'pass passes passed passing fail fails failed failure succeed succeeded success successful successfully skipped pending done complete completed approved rejected accepted yes okay good fine excellent satisfactory merit distinction grade'.split(' '),
);
/** Whether this whole value, written where a password goes, reads as one. A plain word said in a sentence counts only when the sentence ends on it. */
function looksLikePassword(value: string, ends: boolean, said: boolean): boolean {
  const word = value.replace(/[.,;:!?،؛؟]+$/u, '');
  if ([...word].length < 4 || PLACEHOLDER.test(word) || NOT_A_PASSWORD.has(word.toLowerCase())) return false;
  if (said && SAID_OF_A_PASSWORD.has(word.toLowerCase())) return false;
  // Code and markup, not a value: `<password>`, `request.body.password`, `z.string()`
  if (/^[<[({$%#|>\\/-]|[()[\]{}<>]/.test(word) || /^[A-Za-z_]+(\.[A-Za-z_]+)+$/.test(word)) return false;
  return /[\p{N}!@#$%^&*+=~]/u.test(word) || !said || ends || word !== value;
}

/** A password written down in notes or settings. `final` says no more of the file follows, so a word at the end of `text` is whole. */
function notedPassword(text: string, final: boolean): boolean {
  for (const [shape, said] of [
    [NAMED_PASSWORD, false],
    [SHORT_PASSWORD, false],
    [SAID_PASSWORD, true],
    [ARABIC_PASSWORD, true],
  ] as const) {
    for (const found of text.matchAll(shape)) {
      const end = found.index + found[0].length;
      // Cut off by the edge of a piece: it is looked at again, whole, with the next one
      if (end === text.length && !final) continue;
      const after = text.slice(end, end + 9);
      const ends = /^[*_"'`]{0,4}[ \t]{0,4}[\r\n.,;!?)،؛؟]/u.test(after) || (final && /^[*_"'`]{0,4}[ \t]{0,4}$/u.test(after));
      // Only the Arabic colon form is a label; هي and هو make it a sentence
      const sentence = shape === ARABIC_PASSWORD ? /[ \t](هي|هو)[ \t]/u.test(found[0]) : said;
      // A bare "pass" also labels counts, times, marks and results: there a password has a letter in it and is none of those words
      if (shape === SHORT_PASSWORD && (!/\p{L}/u.test(found[1]) || RESULTS.has(found[1].replace(/[.,;:!?،؛؟]+$/u, '').toLowerCase()))) continue;
      const link = linkAt(text, end - found[1].length);
      if (link >= 0) {
        if (addressCarriesSecret(text, link, final, true)) return true;
        continue;
      }
      if (looksLikePassword(found[1], ends, sentence)) return true;
    }
  }
  return false;
}

function writtenSecret(text: string, final: boolean): boolean {
  for (const found of text.matchAll(WRITTEN_SECRET)) {
    const value = found[1];
    if (/^(pass|pwd)/i.test(found[0]) && LINK.test(value)) {
      if (addressCarriesSecret(text, found.index + found[0].length - value.length, final, true)) return true;
      continue;
    }
    if (/\d/.test(value) && /[A-Za-z]/.test(value) && !PLACEHOLDER.test(value)) return true;
  }
  return false;
}

function quotedSecret(text: string): boolean {
  for (const found of text.matchAll(QUOTED_SECRET)) {
    const value = found[1];
    // An address or a path, and a value still to be filled in, are not secrets (a login inside an address is found on its own)
    if (/^([<{[%]|\.{0,2}\/|https?:\/\/)/.test(value)) continue;
    if (/\p{L}/u.test(value) && /[\d!@^&*+~]/.test(value) && !PLACEHOLDER.test(value)) return true;
  }
  return false;
}

function quotedPasswordLink(text: string, final: boolean): boolean {
  for (const found of text.matchAll(QUOTED_PASSWORD_LINK)) {
    if (addressCarriesSecret(text, found.index + found[0].length, final)) return true;
  }
  return false;
}

/** A value still to be filled in by a program or a person: `${X}`, `{{x}}`, `{password}`, `%X%`, `[password]`, `<password>`. */
const TO_FILL_IN = /^(?:\$|\{\{|\{[\w.?]*\}$|%[\w.]*%$|\[[\w.]*\]$|<)/;
/** Whether a value put where only a password goes (not in a sentence) is one. */
const givenPassword = (value: string): boolean =>
  [...value].length >= 4 && !TO_FILL_IN.test(value) && !PLACEHOLDER.test(value) && !NOT_A_PASSWORD.has(value.toLowerCase());

/** `<password>…</password>`, `<db:Password type="…">…</db:Password>`, also as CDATA. */
const ELEMENT_PASSWORD =
  /<((?:[a-z_][\w.-]{0,40}:)?[\w.-]{0,60}?(?:password|passwd|passphrase|pwd))(?:[ \t\r\n][^<>]{0,300})?>\s{0,100}(?:<!\[CDATA\[([^\r\n]{1,200}?)\]\]>|([^<]{1,300}))\s{0,100}<\/\1>/gi;
/** An HTML input tag, a `>` inside a quoted attribute included. */
const INPUT_TAG = /<input\b(?:[^<>"']|"[^"]{0,1000}"|'[^']{0,1000}'){0,2000}>/gi;
const PASSWORD_TYPE = /(?<![\w:.[-])type\s{0,8}=\s{0,8}(["']?)password\1(?=[\s/>])/i;
/** Its written value, not a bound one (`:value`, `[value]`, `value={…}`). */
const INPUT_VALUE = /(?<![\w:.[-])value\s{0,8}=\s{0,8}(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`{]+))/i;

function markupPassword(text: string): boolean {
  for (const found of text.matchAll(ELEMENT_PASSWORD)) {
    if (givenPassword((found[2] ?? found[3]).trim())) return true;
  }
  for (const [tag] of text.matchAll(INPUT_TAG)) {
    if (!PASSWORD_TYPE.test(tag)) continue;
    const value = INPUT_VALUE.exec(tag);
    if (value && givenPassword(value[1] ?? value[2] ?? value[3])) return true;
  }
  return false;
}

/** A password's name whose value is in a list, or starts on a later line: `"password": ["…"]`, `"password":\n "…"`. */
const LISTED_PASSWORD = /(?:password|passwd|passphrase|(?<![a-z])pwd)s?["'`]?\]?\s{0,40}[:=]\s{0,40}(?:\[\s{0,40})?(?=["'])/gi;
/** One quoted value, and the comma that leads to the next. */
const ONE_VALUE = /(?:"([^"\r\n]{0,2048})"|'([^'\r\n]{0,2048})')(\s{0,40},\s{0,40})?/y;

function listedPassword(text: string): boolean {
  for (const found of text.matchAll(LISTED_PASSWORD)) {
    // A plain value on the same line is judged by the quoted shape
    if (!/[\r\n[]/.test(found[0])) continue;
    const inList = found[0].includes('[');
    ONE_VALUE.lastIndex = found.index + found[0].length;
    for (let one = ONE_VALUE.exec(text); one; one = ONE_VALUE.exec(text)) {
      const value = one[1] ?? one[2];
      if (LINK.test(value)) {
        if (!harmlessLink(value)) return true;
      } else if (!/\s|^\.{0,2}\//.test(value) && /[\d!@#$^&*+~=]/.test(value) && givenPassword(value)) {
        // As on one line: a word alone is what an app's screens say, a sentence or a path is no password
        return true;
      }
      if (!inList || !one[3]) break;
    }
  }
  return false;
}

/** Python's prefixed strings given to a password: `password = f"…"`, `r"…"`, `b"…"`. Braces are read whole, quotes inside them too. */
const PREFIXED_PASSWORD =
  /(?:password|passwd|passphrase|(?<![a-z])pwd)["']?\]?[ \t]{0,8}(?::[ \t]{0,8}[A-Za-z_][\w.[\]]{0,40}[ \t]{0,8})?(?:==|:=|=|:)[ \t]{0,8}[furb]{1,2}("""|\x27\x27\x27|"|')((?:\{[^{}\r\n]{0,200}\}|(?!\1)[^{}\r\n]){0,200})\1/gi;

function prefixedPassword(text: string): boolean {
  for (const found of text.matchAll(PREFIXED_PASSWORD)) {
    // What is written out, without what the program fills in
    const written = found[2].replace(/\{[^{}]*\}/g, '');
    if (/[\p{L}\p{N}]/u.test(written) && !PLACEHOLDER.test(written) && !NOT_A_PASSWORD.has(written.toLowerCase())) return true;
  }
  return false;
}

/** A table's column that holds passwords: `password`, `db_password`, `Wifi Password`. */
const PASSWORD_COLUMN = /(?:password|passwords|passwd|passphrase|pwd)["' \t\r]*$/i;

/** JSON may write an address's slashes escaped (`https:\/\/…`): read as the address it is. */
const plainSlashes = (text: string): string => (text.includes('\\/') ? text.replace(/\\{1,4}\//g, '/') : text);

/** Scripts and notebooks, where a name ending in PASSWORD given a plain word holds a password. */
const SCRIPTS = /\.(sh|bash|zsh|py|ipynb)$/i;
/** `DB_PASSWORD="…"`, `password: str = "…"`, `env["DB_PASSWORD"] = "…"`, the value letters only (any other is found by the quoted shape). */
const SCRIPT_PASSWORD =
  /(?:password|passwd)["']?\]?[ \t]{0,8}(?::[ \t]{0,8}[A-Za-z_][\w.[\]]{0,40}[ \t]{0,8})?(?:==|:=|=|:)[ \t]{0,8}(["'])(\p{L}{4,200})\1/giu;
/** In a shell script also without quotes: `export DB_PASSWORD=…` */
const SHELL_PASSWORD = /(?:password|passwd)=()(\p{L}{4,200})(?=[ \t\r\n;&|)]|$)/giu;

function scriptPassword(text: string, name: string): boolean {
  for (const shape of /\.(sh|bash|zsh)$/i.test(name) ? [SCRIPT_PASSWORD, SHELL_PASSWORD] : [SCRIPT_PASSWORD]) {
    for (const found of text.matchAll(shape)) {
      const value = found[2];
      if (!PLACEHOLDER.test(value) && !NOT_A_PASSWORD.has(value.toLowerCase())) return true;
    }
  }
  return false;
}

/** True when the text holds a key, a token, a signed-in cookie, or a password or key written out in a file called `name`. */
export function textHoldsSecret(text: string, name: string, final = true): boolean {
  if (MAYBE.test(text) && (KEY_SHAPES.some((shape) => shape.test(text)) || ADDRESS_LOGIN.test(text))) return true;
  // A notebook or a JSON file holds code with its quotes escaped: read as the code says it
  const code = text.includes('\\') ? text.replace(/\\{1,4}(["'])/g, '$1') : text;
  // A value may hold a quote of its own, escaped: so also read as written, and with such a quote as one more of its characters
  const readings = code === text ? [text] : [text, code, text.replace(/(?<!\\)\\["'`]/g, '_')];
  if (readings.some(quotedSecret) || (SCRIPTS.test(name) && scriptPassword(code, name))) return true;
  if (markupPassword(code) || listedPassword(plainSlashes(code)) || prefixedPassword(code)) return true;
  if (quotedPasswordLink(plainSlashes(code), final)) return true;
  if (WRITTEN_IN.test(name) && writtenSecret(plainSlashes(text), final)) return true;
  return NOTES_OR_SETTINGS.test(name) && notedPassword(plainSlashes(text), final);
}

/** A cookie or saved-password database under another name. */
const BROWSER_TABLES = /CREATE TABLE ["'`]?(cookies|moz_cookies|logins|moz_logins)\b/i;
/** How much of one piece is carried into the next, so nothing is missed at the seam: longer than any shape above. */
const SEAM = 4096;
/** How much is looked at in one go, so one big piece never holds the server up for long. */
const STEP = 64 * 1024;

/** Bytes looked at since the server last got on with its other work. */
let sinceOtherWork = 0;

/** Lets the server answer others between one stretch of looking and the next, however the bytes were handed over (one big piece or many small files). */
async function breathe(bytes: number): Promise<void> {
  sinceOtherWork += bytes;
  if (sinceOtherWork < STEP) return;
  sinceOtherWork = 0;
  await otherWork();
}

/** How much of a file's start says what kind of file it is. */
const HEAD = 512;

/** Looks at a file piece by piece, as it streams. */
export class ContentScan {
  private carry = '';
  private head = '';
  private database = false;
  private passwordTable = false;
  /** UTF-16 text (some Windows tools export it), read as such. */
  private wide: TextDecoder | null = null;
  found = false;
  /** `words` false for a packed file's own bytes: keys are looked for in them, written passwords in what is unpacked from it. */
  constructor(
    private readonly name: string,
    private readonly words = true,
  ) {}

  async push(piece: Buffer): Promise<void> {
    for (let at = 0; at < piece.length && !this.found; at += STEP) {
      const slice = piece.subarray(at, at + STEP);
      this.look(slice);
      await breathe(Math.max(slice.length, HEAD));
    }
  }

  private look(piece: Buffer): void {
    if (this.head.length < HEAD) {
      const first = this.head.length === 0;
      this.head = (this.head + piece.toString('latin1', 0, HEAD)).slice(0, HEAD);
      this.database = this.head.startsWith('SQLite format 3\u0000');
      if (first && (this.head.startsWith('\u00ff\u00fe') || this.head.startsWith('\u00fe\u00ff'))) this.wide = new TextDecoder(this.head[0] === '\u00ff' ? 'utf-16le' : 'utf-16be');
      this.passwordTable = this.namesPasswords(this.head.length >= HEAD);
    }
    // latin1: one character for one byte, so a key in the middle of other bytes is still the same characters
    const text = this.carry + (this.wide ? this.wide.decode(piece, { stream: true }) : piece.toString('latin1'));
    if (this.passwordTable || (this.database && BROWSER_TABLES.test(text)) || this.holds(text, false)) this.found = true;
    this.carry = text.slice(-SEAM);
  }

  /** A password export: a table whose first line names a column of passwords. `whole` says the start of the file is all there. */
  private namesPasswords(whole: boolean): boolean {
    if (!/\.(csv|tsv)$/i.test(this.name)) return false;
    const [line, ...rest] = (this.wide ? this.head.replace(/\u0000/g, '') : this.head).split('\n');
    if (/(user|login|email)/i.test(line) && /password/i.test(line)) return true;
    const columns = line.split(/[,;\t]/);
    // The last name of a line still arriving may go on: `password` of `password_policy`
    if (!whole && rest.length === 0) columns.pop();
    return columns.some((column) => PASSWORD_COLUMN.test(column));
  }

  private holds(text: string, final: boolean): boolean {
    if (!this.words) return MAYBE.test(text) && (KEY_SHAPES.some((shape) => shape.test(text)) || ADDRESS_LOGIN.test(text));
    // Arabic is read as UTF-8; the shapes of keys are plain ASCII either way
    const read = this.wide || !NOTES_OR_SETTINGS.test(this.name) ? text : Buffer.from(text, 'latin1').toString('utf8');
    return textHoldsSecret(read, this.name, final);
  }

  /** No more of the file follows. */
  end(): boolean {
    if (!this.found && (this.namesPasswords(true) || this.holds(this.carry, true))) this.found = true;
    return this.found;
  }
}

/**
 * How far a packed file is opened to be checked. Past any of these, what is in it cannot be checked, so the file is left out. The sizes and depth
 * are ClamAV's own defaults (`clamd.conf`: MaxFileSize 100M, MaxScanSize 400M, MaxRecursion 17); the swelling is Apache POI's guard against packed
 * bombs (`ZipSecureFile`: MIN_INFLATE_RATIO 0.01, so 100 times, once past a GRACE_ENTRY_SIZE of 100 KiB).
 */
const HELD_MAX = 100 * 1024 * 1024;
const UNPACKED_MAX = 400 * 1024 * 1024;
const DEPTH_MAX = 17;
const SWELL_MAX = 100;
const SWELL_GRACE = 100 * 1024;

/** What one file's packs have used so far. */
interface Budget {
  /** Bytes of zips held in memory right now. */
  held: number;
  /** Bytes unpacked in all. */
  unpacked: number;
}

class CannotCheck extends Error {}

function spend(budget: Budget, unpacked: number, size: number, packed: number): void {
  budget.unpacked += unpacked;
  if (budget.unpacked > UNPACKED_MAX || (size > SWELL_GRACE && size > packed * SWELL_MAX)) throw new CannotCheck();
}

type Bytes = AsyncIterator<Buffer>;

const inflate = promisify(inflateRaw);

interface ZipEntry {
  /** As the zip's directory has it, and as the file's own header has it. */
  names: [string, string];
  at: number;
  method: number;
  /** Its sizes follow its bytes. */
  described: boolean;
  start: number;
  packed: number;
  size: number;
}

/**
 * The entries of a zip (PKWARE APPNOTE 6.3), or null when it is not one whose every byte is accounted for: damaged, locked, packed some other way,
 * or carrying bytes its directory does not name.
 */
function zipEntries(zip: Buffer): ZipEntry[] | null {
  let end = -1;
  for (let at = zip.length - 22; at >= 0 && at >= zip.length - 22 - 0xffff; at--) {
    if (zip.readUInt32LE(at) === 0x06054b50 && at + 22 + zip.readUInt16LE(at + 20) === zip.length) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  let count = zip.readUInt16LE(end + 10);
  let length = zip.readUInt32LE(end + 12);
  let from = zip.readUInt32LE(end + 16);
  let after = end;
  if (end >= 20 && zip.readUInt32LE(end - 20) === 0x07064b50) {
    after = Number(zip.readBigUInt64LE(end - 12));
    if (after + 56 > end || zip.readUInt32LE(after) !== 0x06064b50) return null;
    count = Number(zip.readBigUInt64LE(after + 32));
    length = Number(zip.readBigUInt64LE(after + 40));
    from = Number(zip.readBigUInt64LE(after + 48));
  }
  if (from + length !== after) return null;
  const entries: ZipEntry[] = [];
  let at = from;
  for (let index = 0; index < count; index++) {
    if (at + 46 > after || zip.readUInt32LE(at) !== 0x02014b50) return null;
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    let packed = zip.readUInt32LE(at + 20);
    let size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    let offset = zip.readUInt32LE(at + 42);
    const next = at + 46 + nameLength + extraLength + zip.readUInt16LE(at + 32);
    if (next > after) return null;
    // Zip64: the values too big for their fields, in this order
    for (let extra = at + 46 + nameLength; extra + 4 <= at + 46 + nameLength + extraLength; extra += 4 + zip.readUInt16LE(extra + 2)) {
      if (zip.readUInt16LE(extra) !== 1) continue;
      let value = extra + 4;
      const wide = () => {
        const read = Number(zip.readBigUInt64LE(value));
        value += 8;
        return read;
      };
      if (size === 0xffffffff) size = wide();
      if (packed === 0xffffffff) packed = wide();
      if (offset === 0xffffffff) offset = wide();
      break;
    }
    // Bit 0: locked with a password. 0 is stored, 8 is deflate
    if (flags & 1 || (method !== 0 && method !== 8)) return null;
    if (offset + 30 > from || zip.readUInt32LE(offset) !== 0x04034b50) return null;
    const localName = zip.readUInt16LE(offset + 26);
    const start = offset + 30 + localName + zip.readUInt16LE(offset + 28);
    if (start + packed > from) return null;
    entries.push({
      names: [zip.toString('utf8', at + 46, at + 46 + nameLength), zip.toString('utf8', offset + 30, offset + 30 + localName)],
      at: offset,
      method,
      described: !!(flags & 8),
      start,
      packed,
      size,
    });
    at = next;
  }
  if (at !== after) return null;
  // Entry follows entry from the first byte to the directory: nothing sits between them that the directory does not name
  let reached = 0;
  let described = false;
  for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
    const gap = entry.at - reached;
    if (gap < 0 || gap > (described ? 24 : 0)) return null;
    reached = entry.start + entry.packed;
    described = entry.described;
  }
  const rest = from - reached;
  // An Android app's signing block sits there
  const signed = rest >= 16 && zip.toString('latin1', from - 16, from) === 'APK Sig Block 42';
  return rest <= (described ? 24 : 0) || signed ? entries : null;
}

const one = (data: Buffer): Bytes =>
  (async function* () {
    yield data;
  })();

/** The parts of a Word file that hold its words: the body, headers, footnotes, comments. */
const WORD_PART = /^word\/[^/]+\.xml$/i;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Word's markup as plain lines: a paragraph is a line (a table cell stays on its row's), and a word split into runs is one word again. */
const plainWords = (xml: string): string =>
  xml
    .replace(/<\/w:p>[ \t\r\n]{0,8}<\/w:tc>|<w:tab\b[^<>]*>/g, ' ')
    .replace(/<\/w:p>|<w:(br|cr)\b[^<>]*>/g, '\n')
    .replace(/<[^<>]*>/g, '')
    .replace(/&(lt|gt|amp|quot|apos);/g, (_, name: string) => ENTITIES[name]);

/** True when the text of one part of a Word file holds a secret, read as notes are. A slice at a time, so it never holds the server up. */
async function wordsHoldSecret(xml: Buffer): Promise<boolean> {
  const scan = new ContentScan('word.txt');
  const decoder = new TextDecoder();
  let rest = '';
  for (let at = 0; at < xml.length && !scan.found; at += STEP) {
    const text = rest + decoder.decode(xml.subarray(at, at + STEP), { stream: true });
    // A tag cut by the edge of a slice waits for its end (no tag of Word's is as long as a seam)
    const open = text.lastIndexOf('<');
    const cut = open > text.lastIndexOf('>') && text.length - open < SEAM ? open : text.length;
    rest = text.slice(cut);
    await scan.push(Buffer.from(plainWords(text.slice(0, cut)), 'utf8'));
  }
  return scan.end();
}

async function zipRefused(bytes: Bytes, depth: number, budget: Budget): Promise<boolean> {
  const pieces: Buffer[] = [];
  let length = 0;
  try {
    for (let next = await bytes.next(); !next.done; next = await bytes.next()) {
      length += next.value.length;
      budget.held += next.value.length;
      if (budget.held > HELD_MAX) throw new CannotCheck();
      pieces.push(next.value);
    }
    const zip = Buffer.concat(pieces);
    const entries = zipEntries(zip);
    if (!entries) throw new CannotCheck();
    for (const entry of entries) {
      await breathe(HEAD);
      if (entry.names.some(secretInsidePack)) return true;
      if (entry.size > HELD_MAX) throw new CannotCheck();
      spend(budget, entry.size, entry.size, entry.packed);
      const stored = zip.subarray(entry.start, entry.start + entry.packed);
      const data = entry.method === 0 ? stored : await inflate(stored, { maxOutputLength: Math.max(1, entry.size) });
      if (data.length !== entry.size) throw new CannotCheck();
      if (await refused(baseName(entry.names[0]), one(data), depth + 1, budget)) return true;
      if (entry.names.some((name) => WORD_PART.test(name)) && (await wordsHoldSecret(data))) return true;
    }
    return false;
  } finally {
    budget.held -= length;
  }
}

async function gzipRefused(name: string, bytes: Bytes, depth: number, budget: Budget): Promise<boolean> {
  const gunzip = createGunzip();
  gunzip.on('error', () => undefined);
  let packed = 0;
  let opened = 0;
  let over = false;
  /** Room in the unpacker, or the end of it. */
  const room = () =>
    new Promise<void>((resolve) => {
      const go = () => {
        gunzip.off('drain', go);
        gunzip.off('close', go);
        resolve();
      };
      gunzip.on('drain', go);
      gunzip.on('close', go);
    });
  // Fed by hand, so that nothing is still being read from the file when this returns
  const fed = (async () => {
    while (!over && !gunzip.destroyed) {
      const next = await bytes.next();
      if (next.done) break;
      packed += next.value.length;
      if (!over && !gunzip.destroyed && !gunzip.write(next.value)) await room();
    }
    if (!gunzip.destroyed) gunzip.end();
  })();
  fed.catch((error: Error) => gunzip.destroy(error));
  const unpacked = (async function* () {
    for await (const piece of gunzip) {
      opened += (piece as Buffer).length;
      spend(budget, (piece as Buffer).length, opened, packed);
      yield piece as Buffer;
    }
  })();
  try {
    return await refused(name.replace(/\.tgz$/i, '.tar').replace(/\.(gz|gzip)$/i, ''), unpacked, depth + 1, budget);
  } finally {
    over = true;
    gunzip.destroy();
    await fed.catch(() => undefined);
  }
}

async function tarRefused(bytes: Bytes, depth: number, budget: Budget): Promise<boolean> {
  for await (const entry of readTar({ [Symbol.asyncIterator]: () => bytes })) {
    await breathe(HEAD);
    if (secretInsidePack(entry.name)) return true;
    if (await refused(baseName(entry.name), entry.content(), depth + 1, budget)) return true;
  }
  return false;
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const ZIP_NAMES = /\.(zip|jar|apk|war|ipa|xpi|crx|whl)$/i;

/** What a file is, by its first bytes. A name that says zip is taken at its word too: some zips carry other bytes before them. */
function packOf(head: Buffer, name: string): 'zip' | 'gzip' | 'tar' | null {
  if (head.length === 0) return null;
  if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (/^PK(\u0003\u0004|\u0005\u0006|\u0007\u0008)/.test(head.toString('latin1', 0, 4))) return 'zip';
  if (looksLikeTar(head)) return 'tar';
  return ZIP_NAMES.test(name) ? 'zip' : null;
}

/** True when this file must be left out: it holds a secret, or it is a packed file that cannot be checked. */
async function refused(name: string, content: AsyncIterable<Buffer> | Bytes, depth: number, budget: Budget): Promise<boolean> {
  const source = Symbol.asyncIterator in content ? content[Symbol.asyncIterator]() : content;
  const first: Buffer[] = [];
  let length = 0;
  while (length < HEAD) {
    const next = await source.next();
    if (next.done) break;
    first.push(next.value);
    length += next.value.length;
  }
  const head = Buffer.concat(first);
  const pack = packOf(head, name);
  const scan = new ContentScan(name, !pack);
  /** A failure of the file's own reading, kept apart from a pack that will not open. */
  let broken: { error: unknown } | null = null;
  const bytes = (async function* () {
    if (head.length > 0) {
      await scan.push(head);
      yield head;
    }
    try {
      for (let next = await source.next(); !next.done; next = await source.next()) {
        await scan.push(next.value);
        yield next.value;
      }
    } catch (error) {
      broken = { error };
      throw error;
    }
  })();
  if (pack) {
    try {
      if (depth >= DEPTH_MAX) return true;
      const found = pack === 'zip' ? await zipRefused(bytes, depth, budget) : pack === 'gzip' ? await gzipRefused(name, bytes, depth, budget) : await tarRefused(bytes, depth, budget);
      if (found) return true;
    } catch {
      if (broken) throw (broken as { error: unknown }).error;
      // Damaged, locked, too big or swelling too far: it cannot be checked
      return true;
    }
    if (broken) throw (broken as { error: unknown }).error;
  }
  // What is left of its own bytes
  for (let next = await bytes.next(); !next.done && !scan.found; next = await bytes.next());
  // A .key file is a key, unless it is a Keynote presentation, which is a zip
  return scan.end() || (/\.key$/i.test(name) && pack !== 'zip');
}

/** Whether the bytes of one file (its path from home, and its content as it streams) say it must be left out of the list and the downloads. */
export function contentHoldsSecret(path: string, content: AsyncIterable<Buffer>): Promise<boolean> {
  return refused(baseName(path), content, 0, { held: 0, unpacked: 0 });
}
