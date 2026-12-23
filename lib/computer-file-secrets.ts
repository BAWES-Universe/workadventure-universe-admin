/**
 * What is never listed and never downloadable from a Brick computer's files (item 55, approved 23 Dec: "leave out sign-ins and keys").
 * Pure: paths and bytes in, yes or no out. Three layers, because none is enough alone:
 *
 *  1. **Where the computer keeps them.** Everything hidden (a name that starts with a dot): the agent's settings and keys (`.hermes`), the browser's
 *     profile with its sign-ins (`.config`), the job keys (`.universe`), `.ssh`, `.aws`, `.netrc`, `.git-credentials`, `.env`, `.git`.
 *  2. **What they are called.** Key files, cookie and password stores, credential files, and a browser profile wherever it was put.
 *  3. **What is in them.** A private key, a service's key or token, a signed-in cookie, or a written-down password, under any name.
 *
 * What this cannot see, said plainly: a secret inside a packed or locked format it does not open (7z, rar, xz, a locked zip, an office document, a
 * picture or a PDF of a password), and a random string with nothing about it that says it is a key.
 */
import { createGunzip } from 'node:zlib';
import { readTar } from '@/lib/tar-reader';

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
const MAYBE = /-----BEGIN|PuTTY-User-Key|AKIA|ASIA|gh[pousr]_|github_pat_|sk-|sk_live_|rk_live_|xox[abprs]-|AIza|ya29\.|1\/\/0|npm_|SG\.|eyJ|cjt_|glpat-|hf_|[Bb]earer|httpOnly|HttpOnly|Netscape HTTP Cookie|:\/\/|AccountKey=|:AA[A-Za-z0-9_-]{30}/;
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
  /\beyJ[A-Za-z0-9_-]{10,1000}\.eyJ[A-Za-z0-9_-]{6,3000}\.[A-Za-z0-9_-]{10}/,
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
  /(?:password|passwd|passphrase|client[_-]?secret|secret[_-]?key|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token|\bpwd)["']?[ \t]*[:=][ \t]*["']?([^\s"',;)(\]}{<>]{8,200})/gi;
const PLACEHOLDER = /x{3,}|\*{3,}|\.{3,}|your|example|change[_-]?me|placeholder|dummy|redacted|^\$|^env\.|^process\./i;

function writtenSecret(text: string): boolean {
  for (const found of text.matchAll(WRITTEN_SECRET)) {
    const value = found[1];
    if (/\d/.test(value) && /[A-Za-z]/.test(value) && !PLACEHOLDER.test(value)) return true;
  }
  return false;
}

/** True when the text holds a key, a token, a signed-in cookie, or (in a settings or notes file called `name`) a written-down password. */
export function textHoldsSecret(text: string, name: string): boolean {
  if (MAYBE.test(text) && (KEY_SHAPES.some((shape) => shape.test(text)) || ADDRESS_LOGIN.test(text))) return true;
  return WRITTEN_IN.test(name) && writtenSecret(text);
}

/** A cookie or saved-password database under another name. */
const BROWSER_TABLES = /CREATE TABLE ["'`]?(cookies|moz_cookies|logins|moz_logins)\b/i;
/** How much of one piece is carried into the next, so nothing is missed at the seam: longer than any shape above. */
const SEAM = 4096;

/** How much of a file's start says what kind of file it is. */
const HEAD = 512;

/** Looks at a file piece by piece, as it streams. */
export class ContentScan {
  private carry = '';
  private head = '';
  private database = false;
  private passwordTable = false;
  /** UTF-16 text (some Windows tools export it): its zero bytes are dropped, so the same shapes are found. */
  private wide = false;
  found = false;
  constructor(private readonly name: string) {}

  push(piece: Buffer): void {
    if (this.found || piece.length === 0) return;
    if (this.head.length < HEAD) {
      this.head = (this.head + piece.toString('latin1', 0, HEAD)).slice(0, HEAD);
      this.database = this.head.startsWith('SQLite format 3\u0000');
      this.wide = this.head.startsWith('\u00ff\u00fe') || this.head.startsWith('\u00fe\u00ff');
      // A password export: a table whose first line names a user and a password
      const first = (this.wide ? this.head.replace(/\u0000/g, '') : this.head).split('\n')[0].toLowerCase();
      this.passwordTable = /\.(csv|tsv)$/i.test(this.name) && /(user|login|email)/.test(first) && first.includes('password');
    }
    // latin1: one character for one byte, so a key in the middle of other bytes is still the same characters
    let added = piece.toString('latin1');
    if (this.wide) added = added.replace(/\u0000/g, '');
    const text = this.carry + added;
    if (this.passwordTable || (this.database && BROWSER_TABLES.test(text)) || textHoldsSecret(text, this.name)) this.found = true;
    this.carry = text.slice(-SEAM);
  }
}

/** The names in a zip's own directory (they are never compressed). */
class ZipNames {
  private carry = Buffer.alloc(0);
  found = false;

  push(piece: Buffer): void {
    if (this.found) return;
    const data = Buffer.concat([this.carry, piece]);
    for (let at = data.indexOf('PK\u0001\u0002'); at >= 0 && at + 46 <= data.length; at = data.indexOf('PK\u0001\u0002', at + 4)) {
      const length = data.readUInt16LE(at + 28);
      if (at + 46 + length > data.length) break;
      if (secretInsidePack(data.toString('utf8', at + 46, at + 46 + length))) {
        this.found = true;
        return;
      }
    }
    this.carry = Buffer.from(data.subarray(Math.max(0, data.length - SEAM)));
  }
}

/**
 * How far a packed file may swell and still be opened: 100 times its size, once past 100 KiB (Apache POI's guard against packed bombs,
 * `ZipSecureFile` MIN_INFLATE_RATIO 0.01 and GRACE_ENTRY_SIZE). Past it, what is in it cannot be checked, so the file is not shown.
 */
const SWELL_MAX = 100;
const SWELL_GRACE = 100 * 1024;

/** A gzip file is opened as it streams, and what is in it is looked at: the files of a tar, or the one file it is. */
class GzipScan {
  private readonly gunzip = createGunzip();
  private readonly done: Promise<boolean>;
  private packed = 0;
  private opened = 0;
  private swollen = false;
  constructor(name: string) {
    this.done = this.look(name).catch(() => this.swollen);
    this.gunzip.on('error', () => undefined);
  }

  private async *unpacked(): AsyncGenerator<Buffer> {
    for await (const piece of this.gunzip) {
      this.opened += (piece as Buffer).length;
      if (this.opened > SWELL_GRACE && this.opened > this.packed * SWELL_MAX) {
        this.swollen = true;
        throw new Error('swells too far');
      }
      yield piece as Buffer;
    }
  }

  private async look(name: string): Promise<boolean> {
    if (/\.(tar\.gz|tgz|tar\.gzip)$/i.test(name)) {
      for await (const entry of readTar(this.unpacked())) {
        if (secretInsidePack(entry.name)) return true;
        const scan = new ContentScan(entry.name);
        for await (const piece of entry.content()) scan.push(piece);
        if (scan.found) return true;
      }
      return false;
    }
    const scan = new ContentScan(name.replace(/\.gz$/i, ''));
    for await (const piece of this.unpacked()) scan.push(piece);
    return scan.found;
  }

  async push(piece: Buffer): Promise<void> {
    if (this.gunzip.destroyed || this.gunzip.writableEnded) return;
    this.packed += piece.length;
    if (!this.gunzip.write(piece)) {
      await Promise.race([new Promise<void>((resolve) => this.gunzip.once('drain', resolve)), this.done]);
    }
  }

  async end(): Promise<boolean> {
    if (!this.gunzip.destroyed && !this.gunzip.writableEnded) this.gunzip.end();
    const found = await this.done;
    this.gunzip.destroy();
    return found;
  }
}

/** Whether the bytes of one file (its path from home, and its content as it streams) say it must not be listed or downloaded. Reads the content whole. */
export async function contentHoldsSecret(path: string, content: AsyncIterable<Buffer>): Promise<boolean> {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const scan = new ContentScan(name);
  const zip = /\.(zip|jar|apk|war|ipa|xpi|crx|whl)$/i.test(name) ? new ZipNames() : null;
  const gzip = /\.(gz|tgz|gzip)$/i.test(name) ? new GzipScan(name) : null;
  // A .key file is a key, unless it is a Keynote presentation, which is a zip
  const keyName = /\.key$/i.test(name);
  let zipStart = false;
  let seen = false;
  try {
    for await (const piece of content) {
      if (!seen && piece.length > 0) {
        seen = true;
        zipStart = piece.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004';
      }
      scan.push(piece);
      zip?.push(piece);
      if (gzip) await gzip.push(piece);
    }
  } finally {
    if (gzip && (await gzip.end())) scan.found = true;
  }
  return scan.found || !!zip?.found || (keyName && !zipStart);
}
