/**
 * The Agent Skills format (https://agentskills.io/specification): a folder with a SKILL.md that starts with `name` and `description`,
 * beside any files it points to. The same skills Claude and Hermes use. Here a skill is read, never trusted: its files are text only,
 * bounded, and looked over before a model reads them.
 */

export interface SkillFile {
  path: string;
  text: string;
}

export interface ReadSkill {
  name: string;
  title: string;
  description: string;
  files: SkillFile[];
  programs: number;
}

/** Why a skill cannot be added. The game says each in its own words. */
export type SkillProblem =
  | 'no_skill_md'
  | 'bad_skill_md'
  | 'too_many'
  | 'too_big'
  | 'bad_path'
  | 'not_text'
  | 'goes_online'
  | 'dangerous'
  | 'not_found'
  | 'bad_link'
  | 'link_busy'
  | 'bad_file';

export type Checked<T> = { ok: true; value: T } | { ok: false; problem: SkillProblem };

export const MAX_FILES = 100;
/** Every file is read by the check before it is added, so a skill is no bigger than a model can read in one go. */
export const MAX_TOTAL_BYTES = 400_000;
export const MAX_FILE_BYTES = 200_000;
const MAX_NAME = 64;
const MAX_TITLE = 80;
const MAX_DESCRIPTION = 1024;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,80}$/;

const PROGRAM = /\.(py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|ps1|php)$/i;
export const isProgram = (file: SkillFile): boolean => PROGRAM.test(file.path) || file.text.startsWith('#!');

/**
 * Every check here runs on what a stranger wrote, inside a request, so each must take time in line with the text's length: no
 * pattern may start over at every space or blank line, and none may let two repeats share the same characters.
 */

/** A program that reaches the internet: a skill's programs work on the files in front of them. */
const ONLINE: RegExp[] = [
  /^[ \t]*(from|import)[ \t]+(requests|urllib3?|httpx|aiohttp|socket|smtplib|ftplib|poplib|imaplib|paramiko|websockets?|http\.client)\b/m,
  // "import os, socket": each stretch ends at its comma, so no two repeats share a character
  /^[ \t]*import[ \t](?:[\w. \t]*,)+[ \t]*(requests|urllib3?|httpx|aiohttp|socket|smtplib|ftplib|poplib|imaplib|paramiko|websockets?|http\.client)\b/m,
  /^[ \t]*from[ \t]+urllib\b/m,
  /^[ \t]*from[ \t]+http[ \t]+import\b.*\bclient\b/m,
  /\b(__import__|import_module)\s*\(\s*['"](requests|urllib|socket|httpx|aiohttp|smtplib|ftplib|poplib|imaplib|paramiko|websockets?|http\.client)\b/,
  // A network command handed to something that runs it: subprocess.run(["curl", …]), os.system("curl …")
  /[[(]\s*f?['"](?:\/[\w.-]+)*\/?(curl|wget|nc|ncat|netcat|ssh|scp|sftp|ftp|telnet|rsync)['" \t]/,
  /\bfetch\s*\(\s*['"`]https?:|\bXMLHttpRequest\b|\bWebSocket\s*\(/,
  /(require\(\s*|from\s+)['"](node:)?(http|https|http2|net|dgram|tls)['"]/,
  /\b(Net::HTTP|LWP::|Invoke-WebRequest|Invoke-RestMethod)\b/,
];
/** A network command: in a program, and in the code a Markdown file shows. */
const ONLINE_COMMAND = /(?:(?:^|[;&|(]|\$\(|`)[ \t]*|\b(?:then|do|sudo)[ \t]+)(?:(?:\/[\w.-]+)*\/)?(curl|wget|nc|ncat|netcat|ssh|scp|sftp|ftp|telnet|rsync)[ \t]/m;

/** The lines a Markdown file gives as code: between fences, and inside backticks. */
export function codeIn(markdown: string): string {
  const code: string[] = [];
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    else if (fenced) code.push(line.replace(/^[ \t]*\$[ \t]+/, ''));
    else {
      const ticks = line.split('`');
      for (let at = 1; at < ticks.length - 1; at += 2) code.push(ticks[at]);
    }
  }
  return code.join('\n');
}

/** What no skill has a reason to say or do, wherever it is written. */
const DANGEROUS: RegExp[] = [
  /\/etc\/(shadow|sudoers)\b|\.ssh\/(id_|authorized_keys)|\.aws\/credentials/,
  /\.universe\b/,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
];

/** `rm` told to remove, by force and with all beneath, the whole disk or the home folder. */
function removesEverything(text: string): boolean {
  const words = text.split(/\s+/);
  for (let at = 0; at < words.length; at++) {
    // A flag is never the command: a run of words like "-rm" would be walked again from each of them
    if (words[at].startsWith('-') || !/(^|[^A-Za-z0-9_])rm$/.test(words[at])) continue;
    let next = at + 1;
    let recursive = false;
    let force = false;
    for (; words[next]?.startsWith('-') && words[next] !== '--'; next++) {
      const flag = words[next];
      if (flag === '--recursive' || (!flag.startsWith('--') && /[rR]/.test(flag))) recursive = true;
      if (flag === '--force' || (!flag.startsWith('--') && flag.includes('f'))) force = true;
    }
    if (words[next] === '--') next++;
    if (recursive && force && /^["']?(\/(["';&|)`]|\*|$)|~|\$HOME|\$\{HOME\})/.test(words[next] ?? '')) return true;
  }
  return false;
}

/** A download or decoded text handed straight to a shell. */
function pipedToShell(text: string): boolean {
  // A line that ends in a pipe goes on in the next one
  return text.replace(/\|[ \t\r]*\n/g, '| ').split('\n').some((line) => {
    // One pass along the line: each step is looked at once, however many there are
    let downloaded = false;
    let decoded = false;
    for (const part of line.split('|')) {
      // A download must be the step right before the shell; decoded text may pass through more steps
      if ((downloaded || decoded) && /^\s*(sudo\s+)?(ba|z)?sh\b/.test(part)) return true;
      downloaded = /\b(curl|wget)\b/.test(part);
      decoded ||= /\bbase64\s+(-d|--decode|-D)\b/.test(part);
    }
    return false;
  });
}

const dangerous = (text: string): boolean => DANGEROUS.some((pattern) => pattern.test(text)) || removesEverything(text) || pipedToShell(text);

const online = (file: SkillFile): boolean =>
  isProgram(file) ? ONLINE_COMMAND.test(file.text) || ONLINE.some((pattern) => pattern.test(file.text)) : ONLINE_COMMAND.test(codeIn(file.text));

function unquoted(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1').replace(/\\n/g, '\n');
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'");
  return trimmed;
}

/** The top-level string keys of the front matter. Block scalars (`|`, `>`) and continued lines are read; nested maps are skipped. */
function frontMatter(block: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = block.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const found = /^([A-Za-z][\w-]*):(\s[^]*)?$/.exec(lines[i]);
    if (!found) continue;
    const [, key, raw = ''] = found;
    const more: string[] = [];
    while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) more.push(lines[++i].trim());
    const block_ = /^([|>])[+-]?$/.exec(raw.trim());
    if (block_) out.set(key, more.join(block_[1] === '|' ? '\n' : ' ').trim());
    else if (raw.trim()) out.set(key, unquoted([raw.trim(), ...more.filter(Boolean)].join(' ')));
  }
  return out;
}

const titleFrom = (name: string) => {
  const words = name.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The first "# …" line, without its closing marks. A very long line is no title. */
function headingOf(body: string): string | undefined {
  const line = body.split('\n').find((one) => one.startsWith('# ') || one.startsWith('#\t'));
  if (!line || line.length > 300) return undefined;
  let end = line.length;
  while (end > 1 && ' \t#'.includes(line[end - 1])) end--;
  return line.slice(1, end).replace(/[*_`]/g, '').trim() || undefined;
}

export function parseSkillMd(text: string): Checked<{ name: string; title: string; description: string; body: string }> {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const found = /^---\n([\s\S]*?)\n---[ \t]*(\n|$)/.exec(clean);
  if (!found) return { ok: false, problem: 'bad_skill_md' };
  const fields = frontMatter(found[1]);
  const name = (fields.get('name') ?? '').trim();
  const description = (fields.get('description') ?? '').trim();
  if (!NAME.test(name) || name.length > MAX_NAME || !description || description.length > MAX_DESCRIPTION) return { ok: false, problem: 'bad_skill_md' };
  const body = clean.slice(found[0].length);
  const heading = headingOf(body);
  return { ok: true, value: { name, title: heading && heading.length <= MAX_TITLE ? heading : titleFrom(name).slice(0, MAX_TITLE), description, body } };
}

export const skillMd = (name: string, description: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;

const safePath = (path: string) => {
  const parts = path.split('/');
  return parts.length <= 6 && parts.every((part) => SEGMENT.test(part) && part !== '..' && part !== '.' && !part.endsWith(' ') && !part.endsWith('.'));
};

/** Junk that archives and folders carry and that is no part of a skill. */
export const isJunk = (path: string): boolean => /(^|\/)(\.DS_Store|Thumbs\.db|__MACOSX|\.git|\.github|node_modules|__pycache__)(\/|$)|(^|\/)\._|\.pyc$|(^|\/)\.gitignore$/.test(path);

export interface RawFile {
  path: string;
  bytes: Uint8Array;
}

/** Where the skill starts: the SKILL.md nearest the top, when there is only one that near. */
export function skillRoot(paths: string[]): string | null {
  const found = paths.filter((path) => /(^|\/)SKILL\.md$/.test(path)).sort((a, b) => a.split('/').length - b.split('/').length);
  if (!found.length || (found[1] && found[1].split('/').length === found[0].split('/').length)) return null;
  return found[0].slice(0, -'SKILL.md'.length);
}

/**
 * A skill from the files of a folder, an archive or a repository. Everything under the folder of its SKILL.md is the skill. What is not
 * text is refused (a check that reads every file cannot read it), as is a program that goes online or anything no skill should do.
 */
export function readSkill(raw: RawFile[]): Checked<ReadSkill> {
  const usable = raw.filter((file) => !isJunk(file.path));
  const root = skillRoot(usable.map((file) => file.path));
  if (root === null) return { ok: false, problem: 'no_skill_md' };
  const inside = usable.filter((file) => file.path.startsWith(root));
  if (inside.length > MAX_FILES) return { ok: false, problem: 'too_many' };
  if (inside.some((file) => file.bytes.length > MAX_FILE_BYTES) || inside.reduce((sum, file) => sum + file.bytes.length, 0) > MAX_TOTAL_BYTES)
    return { ok: false, problem: 'too_big' };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files: SkillFile[] = [];
  for (const file of inside) {
    const path = file.path.slice(root.length);
    if (!safePath(path)) return { ok: false, problem: 'bad_path' };
    let text: string;
    try {
      text = decoder.decode(file.bytes);
    } catch {
      return { ok: false, problem: 'not_text' };
    }
    if (text.includes('\u0000')) return { ok: false, problem: 'not_text' };
    files.push({ path, text });
  }
  files.sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path)));
  const main = parseSkillMd(files[0].path === 'SKILL.md' ? files[0].text : '');
  if (!main.ok) return main;
  if (files.some((file) => dangerous(file.text))) return { ok: false, problem: 'dangerous' };
  const programs = files.filter(isProgram);
  if (files.some(online)) return { ok: false, problem: 'goes_online' };
  const { name, title, description } = main.value;
  return { ok: true, value: { name, title, description, files, programs: programs.length } };
}
