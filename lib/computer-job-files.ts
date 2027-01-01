import { prisma } from '@/lib/db';
import { cardName, shellQuote } from '@/lib/computer-file-cards';
import { getServerLimitsOrThrow } from '@/lib/bot-limits';
import { hasGone, type FileLimits } from '@/lib/bot-files';

/**
 * A chat file on a Brick's computer for ONE job (file reading, step 5 of the plan the person approved on 6 Dec).
 *
 * What is decided here, and nowhere else:
 *  - WHICH file may go: the person's own file (`source` person, their account is the file's owner), sent to THIS Brick in a direct chat, still there, and not over the biggest size.
 *    Everything about the file (name, size, where it is kept) is read from Orbit's own record of it; what the game says about a file is only which one (its number).
 *  - WHERE it goes: one folder of the computer that belongs to the job (`Inputs/<job id>`), outside `Outputs/` so it is never handed back as something the job made. Nothing runs from it.
 *  - HOW it gets there: the computer itself downloads it from a link the bot server made a moment before (a signed link of the file store that runs out, or a link the file always had). No file
 *    byte passes through Orbit or the bot server, and the link is only ever in the one command that fetches it: never in a log, a record, a model's words or the job's own command list.
 *  - WHEN it goes away: the copy is removed when the job ends.
 */

/**
 * The biggest file that is copied onto a computer: 25 MB, the same as the biggest file the Brick's chat reader downloads today, and the same as the common attachment limit of mail (Gmail and
 * Outlook both stop at 25 MB). Claude.ai's own uploads stop at 30 MB per file. A bigger file is not offered, so the person is never shown a start that cannot work.
 */
export const HANDOFF_MAX_BYTES = 25 * 1024 * 1024;

/** The folder of the computer (from the home folder) a job's copied files are in. The job's own: its id is in the name. */
export const inputFolder = (jobId: string): string => `Inputs/${jobId}`;

/**
 * The mark the job's removal leaves on the computer BEFORE it removes anything: the job is over. It lives in Orbit's own folder (`.universe/ended`, a hidden folder of Orbit's, never the person's `Inputs`), one empty file named by the job id.
 * A copy command that only starts after the removal (its request was held up on the way) refuses to run, and one that lands a file after it takes the file off again, so no order of the two leaves a file behind. Marks older than a day are taken
 * off by the next removal (only in that folder: nothing the person keeps is ever looked at).
 */
export const endedMark = (jobId: string): string => `.universe/ended/${jobId}`;

/** The file Orbit puts in a job's own copy folder: it says the folder is Orbit's (the list of the person's files leaves out only folders that hold it, and a sweep after a restore removes only folders that hold it). */
export const JOB_FOLDER_MARK = '.orbit-job';

export type FileRefusal = 'file_gone' | 'file_not_yours' | 'file_too_big' | 'file_not_dm';

/** What Orbit knows of a file the person sent, and may copy. */
export interface HandoffFile {
  id: string;
  number: number;
  name: string;
  bytes: number;
  store: { bucket: string; fileId: string } | { url: string } | null;
}

export type Checked = { ok: true; file: HandoffFile } | { ok: false; reason: FileRefusal };

/** The short id the game uses for a file: `f12` is number 12. */
export function numberOfRef(ref: unknown): number | null {
  if (typeof ref === 'number') return Number.isInteger(ref) && ref >= 1 && ref <= 999_999_999 ? ref : null;
  if (typeof ref !== 'string') return null;
  const match = /^f?([1-9]\d{0,8})$/i.exec(ref.trim());
  return match ? Number(match[1]) : null;
}

const SELECT = { id: true, number: true, botId: true, ownerId: true, source: true, name: true, sizeBytes: true, bucket: true, fileId: true, url: true, chatKind: true, expiresAt: true, createdAt: true } as const;

type Row = { id: string; number: number; botId: string; ownerId: string | null; source: string; name: string; sizeBytes: number | null; bucket: string | null; fileId: string | null; url: string | null; chatKind: string; expiresAt: Date | null; createdAt: Date };

function judge(row: Row | null, botId: string, personId: string, now: Date, limits: FileLimits): Checked {
  // Another Brick's file, another person's, a guest's (no owner) and one that was never there all read the same: this file is not yours to send
  if (!row || row.botId !== botId) return { ok: false, reason: 'file_gone' };
  // Gone as the chat's own file lookup reads it: a guest's after the guest days, anyone's past the days the super admin keeps files findable (a row that the daily pruning has not removed yet is still gone)
  if (hasGone(row, limits, now)) return { ok: false, reason: 'file_gone' };
  if (row.ownerId === null || row.ownerId !== personId || row.source !== 'person') return { ok: false, reason: 'file_not_yours' };
  // Only a file sent in the person's own direct chat with this Brick: nothing from a bubble or a group
  if (row.chatKind !== 'dm') return { ok: false, reason: 'file_not_dm' };
  // An empty file is a file (the chat records it, the copy checks its size is exactly 0): only an unknown or negative size, or one over the biggest, is refused
  if (row.sizeBytes === null || row.sizeBytes < 0 || row.sizeBytes > HANDOFF_MAX_BYTES) return { ok: false, reason: 'file_too_big' };
  const store = row.bucket && row.fileId ? { bucket: row.bucket, fileId: row.fileId } : row.url ? { url: row.url } : null;
  // A file whose only address is a link the computer may not fetch (the copy takes https only, with no login in it) is refused HERE, so a start never begins a job whose file can only fail to arrive. It reads as "not there": the person's chat
  // file always has a store address of its own, so this is a record made by hand
  if (store && 'url' in store && !linkOk(store.url)) return { ok: false, reason: 'file_gone' };
  return { ok: true, file: { id: row.id, number: row.number, name: row.name, bytes: row.sizeBytes, store } };
}

/** A chat file as a statement that gates a path reads it (raw column names, null when the row is not there): judged by the same rules as every other look at a file. */
export type SnapshotFile = {
  fid: string | null;
  fnumber: number | null;
  fbot: string | null;
  fowner: string | null;
  fsource: string | null;
  fname: string | null;
  fbytes: number | null;
  fbucket: string | null;
  ffileid: string | null;
  furl: string | null;
  fchat: string | null;
  fexpires: Date | null;
  fcreated: Date | null;
};

export function judgeSnapshotFile(file: SnapshotFile, botId: string, personId: string, now: Date, limits: FileLimits): Checked {
  const row: Row | null =
    file.fid === null
      ? null
      : { id: file.fid, number: file.fnumber ?? 0, botId: file.fbot ?? '', ownerId: file.fowner, source: file.fsource ?? '', name: file.fname ?? '', sizeBytes: file.fbytes, bucket: file.fbucket, fileId: file.ffileid, url: file.furl, chatKind: file.fchat ?? '', expiresAt: file.fexpires, createdAt: file.fcreated ?? new Date(0) };
  return judge(row, botId, personId, now, limits);
}

/** At the offer and at the start: the file the person named by its short id, as the rules above allow it. */
export async function checkFileByNumber(botId: string, personId: string, number: number, now: Date = new Date(), limits?: FileLimits): Promise<Checked> {
  const row = await prisma.botFile.findUnique({ where: { botId_number: { botId, number } }, select: SELECT });
  return judge(row, botId, personId, now, limits ?? (await getServerLimitsOrThrow()).files);
}

/** Again, at the moment of copying: the row the job was made with. A file the person removed since is gone; one that is not theirs any more is not theirs. */
export async function checkFileById(botId: string, personId: string, botFileId: string, now: Date = new Date(), limits?: FileLimits): Promise<Checked> {
  const row = await prisma.botFile.findUnique({ where: { id: botFileId }, select: SELECT });
  return judge(row, botId, personId, now, limits ?? (await getServerLimitsOrThrow()).files);
}

/** The most bytes a copy's name may take on disk: well under the 255 most filesystems allow. */
const NAME_BYTES = 200;

/**
 * The name a copy has on the computer: the file's own words, with nothing that is a folder, a control character or a hidden name, and only letters (of any language), numbers and a few plain marks
 * (it is a name on disk, never a command). Keeps the ending of a long name.
 */
export function inputNameOf(name: string): string {
  const plain = cardName(name)
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._ ()+,&-]/gu, '_')
    .replace(/^[.\s]+/, '')
    .trim();
  if (!plain) return 'file';
  if (Buffer.byteLength(plain, 'utf8') <= NAME_BYTES) return plain;
  // A file name on disk is limited in BYTES (255 on common filesystems), not characters: cut by encoded length at a whole character, keeping a short ending (the extension)
  const dot = plain.lastIndexOf('.');
  const ending = dot > 0 && plain.length - dot <= 12 ? plain.slice(dot) : '';
  let room = NAME_BYTES - Buffer.byteLength(ending, 'utf8');
  let kept = '';
  for (const char of plain.slice(0, ending ? dot : undefined)) {
    const size = Buffer.byteLength(char, 'utf8');
    if (size > room) break;
    kept += char;
    room -= size;
  }
  return `${kept}${ending}` || 'file';
}

/**
 * The name one more of a job's files is copied under, given the names its other files were copied under. Two files that would take one name on disk (two uploads called `song.mp3`, or `a:b.txt` and `a?b.txt`)
 * never write over each other: the later one is numbered. It is chosen when the file is put on the job and is the row's own `name`, so no file given later can move it and the path is rebuilt from the name alone.
 * `copyCommand` and `copiedPath` both make it safe (`inputNameOf`).
 */
export function freeName(name: string, taken: readonly string[]): string {
  const held = new Set(taken.map(inputNameOf));
  let free = name;
  for (let number = 2; held.has(inputNameOf(free)); number++) free = `(${number}) ${cardName(name)}`;
  return free;
}

/** A link the computer may fetch: https, no login in it, plain characters only (it is put between quotes in one command), not long. */
export function linkOk(link: unknown): link is string {
  if (typeof link !== 'string' || link.length > 2048 || !/^https:\/\/[^\s'"\\`$<>|;]+$/.test(link)) return false;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Whether a copy's file is on the computer: under its name, with the recorded size (a file gets its name only after its size is checked, so one that is there is that copy). Exit 0: there. 1: not there.
 * Anything else says nothing. As for a copy and a removal, a link where a folder should be says nothing: a file reached through one is not this job's copy.
 */
export function arrivedCommand(jobId: string, name: string, bytes: number): string {
  const folder = inputFolder(jobId);
  return [
    'cd "${HOME:-/home/node}" 2>/dev/null || exit 2',
    `d=${shellQuote(folder)}`,
    '[ ! -L Inputs ] && [ ! -L "$d" ] || exit 2',
    '[ -d "$d" ] || exit 1',
    `[ "$(cd "$d" 2>/dev/null && pwd -P)" = "$(pwd -P)/${folder}" ] || exit 2`,
    `f=${shellQuote(copiedPath(jobId, name))}`,
    '[ -f "$f" ] && [ ! -L "$f" ] || exit 1',
    `[ "$(wc -c < "$f" | tr -d '[:space:]')" = "${bytes}" ] || exit 1`,
  ].join('\n');
}

/**
 * Takes ONE copy off the computer and leaves the job's other files. Exit 0: it is not there. Anything else (a link where a folder should be, a removal that did not happen) says
 * nothing was made sure of: the caller takes the job's whole folder off (`removeCommand`).
 */
export function removeOneCommand(jobId: string, name: string): string {
  const folder = inputFolder(jobId);
  return [
    'cd "${HOME:-/home/node}" 2>/dev/null || exit 3',
    `d=${shellQuote(folder)}`,
    '[ ! -L Inputs ] && [ -d "$d" ] && [ ! -L "$d" ] || exit 3',
    `[ "$(cd "$d" 2>/dev/null && pwd -P)" = "$(pwd -P)/${folder}" ] || exit 3`,
    `f=${shellQuote(copiedPath(jobId, name))}`,
    'rm -f -- "$f" 2>/dev/null',
    '[ ! -e "$f" ] && [ ! -L "$f" ] || exit 3',
  ].join('\n');
}

/** How a copy that did not work is told apart (at most 20 characters, they are kept on the file's row). */
export type CopyFailure = 'folder' | 'download' | 'size' | 'machine' | 'gone' | 'not_yours' | 'link';

/** Exit codes of `copyCommand`. */
const EXIT: Record<number, CopyFailure> = { 3: 'folder', 4: 'download', 5: 'size', 6: 'download' };
export const failureOfExit = (code: number): CopyFailure => EXIT[code] ?? 'machine';

/** How long one download may take on the computer, in seconds (the curl way and the python way): under the 240 s Orbit waits for the copy, so a download never lands after the job's cleanup. */
export const COPY_DEADLINE_SECONDS = 200;

/**
 * The command that copies ONE file into the job's own folder. The link and the name are single-quoted (`shellQuote`) and made of plain characters, so they are text and never a command.
 * It downloads into a part file, checks the size is exactly what Orbit recorded (a file that changed, or was cut, is not used), only then gives it its name (mode 600: nothing runs from it).
 * Exit 3: no folder. 4: the download failed or was too big. 5: the size is not the one recorded. 6: neither curl nor python3 is there. 7: the job is over (its removal has made its mark). Nothing it prints holds the link.
 */
export function copyCommand(jobId: string, name: string, link: string, bytes: number): string {
  const folder = inputFolder(jobId);
  return [
    'umask 077',
    'cd "${HOME:-/home/node}" 2>/dev/null || exit 3',
    `d=${shellQuote(folder)}`,
    // `Inputs` itself must be a real folder (a link from it to somewhere else, such as Outputs, would put the copy where results are handed over), and the job's folder must really be
    // under it: its real place is read back and has to be exactly this one
    '[ ! -L Inputs ] || exit 3',
    // The job is over already (its removal ran before this command started): nothing is copied, and no folder is made
    `m=${shellQuote(endedMark(jobId))}`,
    '[ ! -e "$m" ] || exit 7',
    'mkdir -p "$d" || exit 3',
    '[ -d "$d" ] && [ ! -L "$d" ] || exit 3',
    `[ "$(cd "$d" 2>/dev/null && pwd -P)" = "$(pwd -P)/${folder}" ] || exit 3`,
    // The folder says it is Orbit's (made without following a link: a link in its place is refused)
    `t="$d/${JOB_FOLDER_MARK}"`,
    '[ ! -L "$t" ] || exit 3',
    '[ -e "$t" ] || ( set -C; : > "$t" ) 2>/dev/null',
    '[ -f "$t" ] && [ ! -L "$t" ] || exit 3',
    // A part file of this attempt's own (its process number): a second copy of the same file, or one left from an attempt that was cut off, never writes or removes this one's
    'p="$d/.part.$$"',
    'trap \'rm -f -- "$p"\' EXIT HUP INT TERM',
    `u=${shellQuote(link)}`,
    `max=${HANDOFF_MAX_BYTES}`,
    'if command -v curl >/dev/null 2>&1; then',
    '  curl -fsSL --proto "=https" --proto-redir "=https" --max-redirs 5 --connect-timeout 20 --max-time 200 --max-filesize "$max" -o "$p" -- "$u" >/dev/null 2>&1 || { rm -f -- "$p"; exit 4; }',
    'elif command -v python3 >/dev/null 2>&1; then',
    '  P_URL="$u" P_OUT="$p" P_MAX="$max" python3 - <<\'PY\' >/dev/null 2>&1 || { rm -f -- "$p"; exit 4; }',
    'import os, signal, sys, time, urllib.request',
    'url, out, cap = os.environ["P_URL"], os.environ["P_OUT"], int(os.environ["P_MAX"])',
    // A read that blocks (a server that sends a byte a second) never reaches the check between reads: the alarm ends the whole download at its time, and the shell removes the part file
    `signal.alarm(max(1, int(float(os.environ.get("P_DEADLINE", "${COPY_DEADLINE_SECONDS}")) + 0.999)))`,
    // The whole download has a time of its own (curl's --max-time does the same): a slow read that never stalls for 60 s still ends, before Orbit's own wait and the job's cleanup
    `end = time.monotonic() + float(os.environ.get("P_DEADLINE", "${COPY_DEADLINE_SECONDS}"))`,
    'if not url.startswith("https://"): sys.exit(1)',
    // The same rule as curl\'s (https only, a few redirects): a redirect to another scheme is refused, never followed
    'class Https(urllib.request.HTTPRedirectHandler):',
    '    max_redirections = 5',
    '    def redirect_request(self, req, fp, code, msg, headers, newurl):',
    '        if not newurl.startswith("https://"): sys.exit(1)',
    '        return super().redirect_request(req, fp, code, msg, headers, newurl)',
    'got = 0',
    'with urllib.request.build_opener(Https).open(url, timeout=60) as r, open(out, "wb") as f:',
    '    while True:',
    '        if time.monotonic() > end: sys.exit(1)',
    '        b = r.read(65536)',
    '        if not b: break',
    '        got += len(b)',
    '        if got > cap: sys.exit(1)',
    '        f.write(b)',
    'PY',
    'else',
    '  exit 6',
    'fi',
    `[ "$(stat -c %s -- "$p" 2>/dev/null)" = "${Math.trunc(bytes)}" ] || { rm -f -- "$p"; exit 5; }`,
    `n=${shellQuote(inputNameOf(name))}`,
    // A folder (or a link to one) that already has the file's name would take the part file INTO it and answer 0: the name has to be free or a plain file to replace
    '[ ! -d "$d/$n" ] || { rm -f -- "$p"; exit 3; }',
    'chmod 600 "$p" && mv -f -- "$p" "$d/$n" || { rm -f -- "$p"; exit 3; }',
    // The job's removal may have come while this copy ran: its mark is made BEFORE it removes, so either its removal takes this file, or this look finds the mark and takes the file off
    `[ ! -e "$m" ] || { rm -f -- "$d/$n" "$d/${JOB_FOLDER_MARK}"; rmdir "$d" 2>/dev/null; exit 7; }`,
  ].join('\n');
}

/**
 * The shell lines that take a copy folder `$d` off: everything in it first, Orbit's own mark LAST. The mark is what tells a later sweep the folder is Orbit's, so a removal that fails half way (something that cannot be
 * deleted) leaves the folder marked and findable, and is tried again; the mark and the folder go only once nothing else is in it. The caller checks the folder is gone.
 */
const eraseFolderLines = (): string[] => [
  `find "$d" -mindepth 1 -maxdepth 1 ! -name ${JOB_FOLDER_MARK} -exec rm -rf -- {} + 2>/dev/null`,
  // The folder is looked into AND answers: a look that fails (a folder that can be written and searched but not read) shows nothing, and nothing shown is not "empty", so the mark stays
  // The mark and the folder go only when `Inputs` can be written (a folder cannot be taken out of one that cannot, and an unmarked folder is never found again); and a folder that is still there after its mark was taken off gets the mark back
  `if rest=$(ls -A "$d" 2>/dev/null) && [ -w Inputs ] && { [ -z "$rest" ] || [ "$rest" = ${JOB_FOLDER_MARK} ]; }; then rm -f -- "$d/${JOB_FOLDER_MARK}"; rmdir "$d" 2>/dev/null || { [ ! -d "$d" ] || ( set -C; : > "$d/${JOB_FOLDER_MARK}" ) 2>/dev/null; }; fi`,
];

/**
 * The command that removes a job's copied files (and the folder) from the computer. It first leaves the job's `endedMark` (so a copy command that starts or lands later takes itself off), then removes. Nothing outside the job's own folder is touched, apart from that mark and marks of other jobs older than a day. It answers 0 ONLY when the folder is gone: removed now, or
 * confirmed not there (no `Inputs`, or no folder of this job in it). Anything it cannot look at or cannot remove (the home folder cannot be entered, a link where `Inputs` or the folder should be, a
 * folder somewhere else than its place, a removal that left something) is 3: a caller never takes it for a clean machine, and the copy stays on the list to be taken at the next job's end.
 */
export const removeCommand = (jobId: string): string =>
  [
    'umask 077',
    'cd "${HOME:-/home/node}" 2>/dev/null || exit 3',
    `d=${shellQuote(inputFolder(jobId))}`,
    `m=${shellQuote(endedMark(jobId))}`,
    // The job is over, BEFORE anything is removed: a copy command of it that starts later refuses, and one that lands a file later takes it off again (see `endedMark`). The mark is made in Orbit's own folder, without
    // following a link (a link in the way of the folder or of the mark is never written through), and with `set -C` so an existing name is never truncated
    '[ ! -L .universe ] || exit 3',
    'mkdir -p .universe/ended 2>/dev/null || exit 3',
    '[ -d .universe/ended ] && [ ! -L .universe/ended ] || exit 3',
    '[ ! -L "$m" ] || exit 3',
    '[ -e "$m" ] || ( set -C; : > "$m" ) 2>/dev/null',
    '[ -f "$m" ] && [ ! -L "$m" ] || exit 3',
    // A repeat of the removal renews its own mark (a job's removal that is tried again after a day still finds it), and the marks of OTHER jobs older than a day go: only in Orbit's own folder, only regular files, never this job's own
    // A renewal that fails is a removal that failed (the mark would age out and a later copy would not be fenced): the caller keeps the copy on its list
    'touch -- "$m" 2>/dev/null || exit 3',
    'find .universe/ended -maxdepth 1 -type f -mmin +1440 ! -path "$m" -exec rm -f -- {} + 2>/dev/null',
    // `Inputs` must be a real folder that can be searched and written when it is there (a link in its place is never followed, and a folder that cannot be searched shows nothing in it, so a missing child there proves nothing)
    '[ -L Inputs ] && exit 3',
    '[ -e Inputs ] || exit 0',
    // A regular file the person named `Inputs` holds no job folder (a copy cannot be made there): the folder of this job is not there, and the file is left untouched. The sweeps say the same, so a job is not kept on the cleanup list for ever by it
    '[ -f Inputs ] && exit 0',
    '[ -d Inputs ] && [ -x Inputs ] && [ -w Inputs ] || exit 3',
    // No folder of this job in it: nothing to remove
    '[ -e "$d" ] || [ -L "$d" ] || exit 0',
    // Only the job's own real folder: a link in the way is never followed, and is not "gone" either
    '[ -d "$d" ] && [ ! -L "$d" ] || exit 3',
    `[ "$(cd "$d" 2>/dev/null && pwd -P)" = "$(pwd -P)/${inputFolder(jobId)}" ] || exit 3`,
    ...eraseFolderLines(),
    '[ ! -e "$d" ] && [ ! -L "$d" ] || exit 3',
  ].join('\n');

const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const UUID_CASE = '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]';

/**
 * The first half of the sweep of stray copy folders: lists (one name a line) the folders `Inputs/<uuid>` that hold Orbit's own mark (`JOB_FOLDER_MARK`), never a link, never a folder of the person's. A restore from a saved copy of the disk
 * can bring back the folder of a job that ended after the copy was taken. It removes nothing: the caller asks the database which of the names are jobs still going and removes the rest with `strayRemoveCommand`, so a folder first seen later (a
 * job that began meanwhile) is never taken. Answers 0 with the names when it could look at all of `Inputs`; 3 when it could not (`Inputs` a link or one that cannot be read or searched, or a folder named like an id that cannot be looked into).
 * No `Inputs` is 0 with nothing listed.
 */
export function strayListCommand(): string {
  return [
    'umask 077',
    'cd "${HOME:-/home/node}" 2>/dev/null || exit 3',
    '[ -L Inputs ] && exit 3',
    '[ -e Inputs ] || exit 0',
    // A regular file the person named `Inputs` holds no job folder (and a job copy cannot be made there): nothing to list, and it must not stop every prepare of the computer
    '[ -f Inputs ] && exit 0',
    '[ -d Inputs ] && [ -r Inputs ] && [ -x Inputs ] || exit 3',
    'bad=0',
    'for d in Inputs/*/; do',
    '  d="${d%/}"',
    '  n="${d#Inputs/}"',
    `  case "$n" in ${UUID_CASE}) ;; *) continue ;; esac`,
    '  [ -d "$d" ] && [ ! -L "$d" ] || continue',
    // A folder named like an id that cannot be looked into shows no mark, and a missing mark there proves nothing
    '  [ -r "$d" ] && [ -x "$d" ] || { bad=1; continue; }',
    `  [ -f "$d/${JOB_FOLDER_MARK}" ] && [ ! -L "$d/${JOB_FOLDER_MARK}" ] || continue`,
    '  printf \'%s\\n\' "$n"',
    'done',
    '[ "$bad" = 0 ] || exit 3',
  ].join('\n');
}

/**
 * The second half: removes exactly these folders (ids a caller found with `strayListCommand` and asked the database about), each only while it is still a real `Inputs/<uuid>` folder holding Orbit's mark, never a link; everything in a
 * folder goes before its mark (see `eraseFolderLines`). Answers 0 when every one is gone, 3 when one is left.
 */
export function strayRemoveCommand(ids: string[]): string {
  const names = ids.filter((id) => UUID_ID.test(id));
  if (names.length === 0) return 'exit 0';
  return [
    'umask 077',
    'cd "${HOME:-/home/node}" 2>/dev/null || exit 3',
    '[ -L Inputs ] && exit 3',
    '[ -e Inputs ] || exit 0',
    '[ -f Inputs ] && exit 0',
    '[ -d Inputs ] && [ -x Inputs ] || exit 3',
    'bad=0',
    `for n in ${names.join(' ')}; do`,
    '  d="Inputs/$n"',
    '  [ -e "$d" ] || [ -L "$d" ] || continue',
    // A folder that is there cannot be taken out of an `Inputs` that cannot be written: nothing is erased then (the contents and the mark would go and the folder stay, unmarked and never found again). A folder that is already gone is gone, whatever `Inputs` allows
    '  [ -w Inputs ] || { bad=1; continue; }',
    // A link, or a folder without Orbit's mark, is not Orbit's to remove: left alone, and it is not "gone" either when it is a folder that was listed
    // (A folder the job's own cleanup removed between the listing and this look is gone: that is confirmed by looking again, and nothing else is taken as gone)
    `  [ -d "$d" ] && [ ! -L "$d" ] && [ -f "$d/${JOB_FOLDER_MARK}" ] && [ ! -L "$d/${JOB_FOLDER_MARK}" ] || { [ ! -e "$d" ] && [ ! -L "$d" ] || bad=1; continue; }`,
    ...eraseFolderLines().map((line) => `  ${line}`),
    '  [ ! -e "$d" ] && [ ! -L "$d" ] || bad=1',
    'done',
    '[ "$bad" = 0 ] || exit 3',
  ].join('\n');
}

/** The path of a copied file from the home folder: where the agent is told it is. */
export const copiedPath = (jobId: string, name: string): string => `${inputFolder(jobId)}/${inputNameOf(name)}`;

/**
 * A file's name as people read it. A file put back on a job after it was taken off has a name on the computer that the job never used before (`(again 7) song.mp3`, see `giveFileIn`): that mark is about the
 * computer's paths, never shown.
 */
export const shownName = (name: string): string => name.replace(/^\(again \d+\) /, '');

/** What the job's file rows say, for the job's own records: the names of the files, the state of each. */
export async function filesOfJob(jobId: string) {
  return prisma.computerJobInput.findMany({ where: { jobId }, orderBy: { createdAt: 'asc' }, select: { id: true, botFileId: true, name: true, bytes: true, state: true, failWhy: true } });
}
