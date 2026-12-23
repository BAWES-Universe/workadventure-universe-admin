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
  // A login in an address: scheme://user:password@host
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+(?::[^\s/@]*)?@/i,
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
function basicCredential(text: string): boolean {
  for (const found of text.matchAll(BASIC_RUN)) {
    const run = found[1].replace(/-/g, '+').replace(/_/g, '/');
    const bare = run.replace(/=+$/, '');
    // Valid Base64: whole groups of four, with the padding the length needs (a run that is not is a word)
    if (!/^[A-Za-z0-9+/]+$/.test(bare) || run.length % 4 !== 0 || run.length - bare.length > 2) continue;
    try {
      const bytes = Buffer.from(run, 'base64');
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      // Canonical: the run is exactly what that text encodes to (a word whose last character carries stray bits is not an encoding of anything, and "Basic Zm9v" style words are not mistaken for one)
      if (bytes.toString('base64') !== run) continue;
      if (decoded.includes(':') && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(decoded)) return true;
    } catch {
      // Not text: a word that happens to be made of Base64 characters
    }
  }
  return false;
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

/** A password or key written as a setting in a file (`password: x`, `API_KEY = "x"`, `"token": "x"`, `PIN: 4821`), which the shapes above do not catch outside a command. */
const NAMED_SECRET = /(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credential)(?![a-z0-9])[A-Za-z0-9_-]*["']?\s*(?::|=>|=)\s*["']?[^\s"']|(?<![a-z])(?:pass|pwd|pin)(?![a-z0-9])["']?\s*(?::|=>|=)\s*["']?[^\s"']/i;
/** Keys of services the label shapes above do not name. */
const MORE_KEYS = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|\bglpat-[A-Za-z0-9_-]{8,}|\bAIza[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{20,}/;
const PRIVATE_KEY_BLOCK = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----|$)/g;

/** What stands in place of a line that is not shown. */
export const HIDDEN_LINE = '[a line with a password or key is not shown]';

/**
 * Text read from a file on a Brick's computer, with every line that carries a password or a key left out. Unlike a step's label, one such line never hides the rest:
 * this is the owner's own file, and code full of plain assignments (`total=5`) stays readable.
 */
export function redactFileText(text: string): string {
  return text
    .replace(PRIVATE_KEY_BLOCK, HIDDEN_LINE)
    .split('\n')
    .map((line) => (SECRET_SHAPES.slice(1).some((shape) => shape.test(line)) || NAMED_SECRET.test(line) || MORE_KEYS.test(line) || basicCredential(line) ? HIDDEN_LINE : line))
    .join('\n');
}
