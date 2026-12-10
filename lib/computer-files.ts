/**
 * The list of files on a Brick's computer at the end of a job (for the Files list). The image's `universe-files` prints one line for
 * each file (size, modified, path, tab apart, newest first, at most 201 lines); this turns that into what is stored and shown. Pure:
 * nothing here reads a machine.
 */

export const FILES_LIST_MAX = 200;
const PATH_MAX = 300;

export interface FileEntry {
  path: string;
  bytes: number;
  /** ISO time. */
  modifiedAt: string;
}

export interface FilesList {
  items: FileEntry[];
  /** There were more files than are listed. */
  more: boolean;
  listedAt: string;
}

/**
 * What Orbit asks a computer for its list of files: the image's `universe-files` (size, TAB, seconds, TAB, path; the newest 201), except that the job copies under `Inputs/<job id>/` are left out BEFORE the 201 are cut,
 * so a copy never takes the place of a file of the person's own (and `more` stays true when a file was cut). It is the image script's own line with one more path pruned, so no new image is needed.
 */
export const FILES_LIST_COMMAND = [
  'HOME_DIR="$HOME"',
  '[ -n "$HOME_DIR" ] || HOME_DIR=/home/node',
  'cd "$HOME_DIR" 2>/dev/null || exit 0',
  String.raw`find . -maxdepth 5 -regextype posix-extended \( -path './.*' -o -regex '\./Inputs/(\.ended-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' -o -name node_modules -o -name __pycache__ \) -prune -o -type f -printf '%s\t%T@\t%P\n' 2>/dev/null | sort -t "$(printf '\t')" -k2,2nr | head -n 201`,
].join('\n');

/** A path inside a job's own copy folder (`Inputs/<job id>/...`, the job id a uuid): only those are Orbit's; anything else the person keeps under `Inputs` is their own file and stays in the list. */
const JOB_COPY_PATH = /^Inputs\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/|\.ended-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$)/;

/** A line that is not size, TAB, seconds, TAB, a clean relative path is dropped: nothing from the machine is trusted as it comes. */
export function parseFilesList(stdout: string, now: Date): FilesList {
  const items: FileEntry[] = [];
  let seen = 0;
  for (const line of stdout.split('\n')) {
    const parts = line.split('\t');
    if (parts.length !== 3) continue;
    const bytes = Number(parts[0]);
    const seconds = Number(parts[1]);
    const path = parts[2];
    if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(seconds) || seconds <= 0) continue;
    // The chat files copied onto the computer for a job (`Inputs/<job>/...`) are not the person's own files: they never show in the list, and are taken off when the job ends
    if (JOB_COPY_PATH.test(path)) continue;
    if (!path || path.length > PATH_MAX || path.startsWith('/') || path.split('/').includes('..') || /[\u0000-\u001f\u007f]/.test(path)) continue;
    seen++;
    if (items.length < FILES_LIST_MAX) items.push({ path, bytes: Math.trunc(bytes), modifiedAt: new Date(Math.trunc(seconds) * 1000).toISOString() });
  }
  return { items, more: seen > FILES_LIST_MAX, listedAt: now.toISOString() };
}

/** What was stored, read back safely (a column that holds anything else is "no list"). */
export function readFilesList(value: unknown): FilesList | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<FilesList>;
  if (!Array.isArray(candidate.items) || typeof candidate.listedAt !== 'string') return null;
  const items = candidate.items.filter((entry): entry is FileEntry => !!entry && typeof entry.path === 'string' && typeof entry.bytes === 'number' && typeof entry.modifiedAt === 'string').slice(0, FILES_LIST_MAX);
  return { items, more: candidate.more === true, listedAt: candidate.listedAt };
}
