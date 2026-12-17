import { createGunzip } from 'zlib';
import { tokenForRepo, tokenRefused, type KeyCleanup } from '@/lib/github/access';
import type { FetchLike } from '@/lib/github/api';
import { jobGitAccess } from '@/lib/github/git-login';
import type { ComputerStep } from '@/lib/github/judge';
import { verifyJobToken } from '@/lib/computer-token';
import { buildsOn, readPackCommits, VERIFY_MAX_BYTES } from '@/lib/github/pack-commits';
import { pushVerdict, repoGet, WORKFLOW_WORDS, WorkflowReadRefused, type WorkflowVerdict } from '@/lib/github/workflow-change';
import type { Setting } from '@/lib/mcp-tool-policy';

/**
 * The git relay (game #2041): a Brick's computer has full git, but never the owner's GitHub key. Its remote is Orbit
 * (`https://orbit…/api/git/<owner>/<repo>.git`), signed in with the running job's git key (`cjt_…`, computer-token.ts). Orbit checks the
 * key against its own records of the job on every request, puts the owner's own token on the request and passes it to github.com.
 * The job key is the ONLY sign-in the relay takes: an earlier "git pass" (an encrypted, 15-minute pass for a Brick and a grant, tied
 * to no job, no read-only scope and no control number) was retired, so nothing that outlives the job, a take-over or a revoked grant
 * can push. What a Brick may not do through it, whatever it is told: delete a branch, push a tag, or overwrite a branch (a push to an
 * existing branch must be proved to build on what the branch has: it adds commits, it never replaces history).
 */

/** The most a push may carry through the relay. */
export const MAX_PUSH_BYTES = 200 * 1024 * 1024;
/**
 * A push must finish uploading within this long. The key is checked again once it has (the owner may have turned GitHub off
 * meanwhile), and once more right before the push goes to GitHub; a key that ran out during the upload still counts for this long
 * after, so a big push on a slow line is not lost. A key that was revoked, or a job that ended or was taken over, never counts.
 */
export const UPLOAD_MS = 10 * 60_000;
export const UPLOAD_GRACE_SECONDS = UPLOAD_MS / 1000;
/** The most of a gzipped push that is unpacked to read its ref updates: they come first, and the rest is passed on as it was. */
const COMMANDS_MAX_BYTES = 1024 * 1024;
/** How long GitHub has to start answering a git request: a push gets longer, GitHub answers it after taking the whole pack in. */
const GITHUB_ANSWER_MS = 60_000;
const GITHUB_PUSH_ANSWER_MS = 10 * 60_000;
const ZERO_ID = /^0{40}$|^0{64}$/;

/** A job key that passed: who it is for, read from Orbit's records of the job (never from anything the computer says). */
export interface GitPass {
  /** The running job the key belongs to, and the control number it was made under (a take-over moves the job's number on). */
  jobId: string;
  generation: number;
  botId: string;
  connectionId: string;
  ownerId: string;
  /** A computer's job that may only read (a job that is only to look): a push is turned down. */
  readOnly: boolean;
  /** Why each step may not run (its GitHub action is not Right away for this Brick), or null when it may (lib/github/judge.ts). */
  stops: Record<ComputerStep, string | null>;
  /** Change workflow files for this Brick: a push that changes a workflow goes only when it is Right away (a computer can't ask). */
  workflows: Setting;
  /** The Brick's name, for the words it reads. */
  brick: string;
}

/**
 * The sign-in in a git request (HTTP Basic: any user name, the secret as the password), still good and still allowed, or null. The
 * secret must be a running job's git key (what a Brick's computer holds: `cjt_…`), checked against Orbit's records of the job each
 * time: scope "git", not revoked, not run out, the job still running under the control number the key was made for (a take-over, the
 * end of the job and GitHub taken from the Brick all end it), the job the owner's own, the Brick the owner's own and not deleted, and
 * the owner's grant of their GitHub still on. Anything else, including the old encrypted pass, is refused. A key that ran out only
 * during an upload still counts for `graceSeconds`.
 */
export async function checkGitKey(authorization: string | null, graceSeconds = 0): Promise<GitPass | null> {
  if (!authorization?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
  const secret = decoded.slice(decoded.indexOf(':') + 1);
  if (!secret.startsWith('cjt_')) return null;
  const verified = await verifyJobToken(secret, 'git', new Date(Date.now() - graceSeconds * 1000));
  if (!verified.ok) return null;
  const access = await jobGitAccess(verified.jobId);
  if (!access || access.botId !== verified.botId) return null;
  return {
    jobId: verified.jobId,
    generation: verified.generation,
    botId: access.botId,
    connectionId: access.connectionId,
    ownerId: access.ownerId,
    readOnly: !access.mayPush,
    stops: access.stops,
    workflows: access.workflows,
    brick: access.brick,
  };
}

/**
 * The same key looked at again, right before something is forwarded to GitHub: it must still be good, and still be for the same job,
 * control number, Brick, owner and GitHub connection as when the request was let in (a connection swapped while the upload ran is
 * not the one that was let in). The fresh answer, with whether it may still push, or null.
 */
export async function recheckGitKey(authorization: string | null, before: GitPass, graceSeconds = 0): Promise<GitPass | null> {
  const now = await checkGitKey(authorization, graceSeconds);
  if (!now) return null;
  const same = now.jobId === before.jobId && now.generation === before.generation && now.botId === before.botId && now.connectionId === before.connectionId && now.ownerId === before.ownerId;
  return same ? now : null;
}

const REPO_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/(?!\.{1,2}(?:\.git)?$)([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/;
const SERVICES = new Set(['git-upload-pack', 'git-receive-pack']);

export interface RelayTarget {
  repo: string;
  /** `info/refs` (with its service), or one of the two services. */
  step: 'info/refs' | 'git-upload-pack' | 'git-receive-pack';
}

/** Reads `owner/repo(.git)/info/refs` or `owner/repo(.git)/git-(upload|receive)-pack`. Null for anything else (LFS, the dumb protocol). */
export function readRelayPath(parts: string[]): RelayTarget | null {
  if (parts.length < 3) return null;
  const tail = parts.slice(2).join('/');
  const match = REPO_RE.exec(`${parts[0]}/${parts[1]}`);
  if (!match) return null;
  const repo = `${match[1]}/${match[2]}`;
  if (tail === 'info/refs') return { repo, step: 'info/refs' };
  if (SERVICES.has(tail)) return { repo, step: tail as RelayTarget['step'] };
  return null;
}

/**
 * A request body read as it streams, stopping as soon as it passes `max` bytes: null then, and the rest is never read. A chunked
 * request says nothing of its size up front, so its Content-Length cannot be trusted to say it.
 */
export async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number, timeoutMs = UPLOAD_MS): Promise<Buffer | null | 'late'> {
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), timeoutMs);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === 'late') {
        reader.cancel().catch(() => undefined);
        return 'late';
      }
      const { done, value } = next;
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks, size);
}

/**
 * The start of a gzipped body, unpacked up to `max` bytes and no further, so a small body that unpacks to gigabytes costs nothing.
 * Null when it is not gzip.
 */
export function unzipStart(body: Buffer, max: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const unzip = createGunzip();
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: Buffer | null) => {
      if (settled) return;
      settled = true;
      unzip.destroy();
      resolve(value);
    };
    unzip.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= max) finish(Buffer.concat(chunks, size).subarray(0, max));
    });
    unzip.on('end', () => finish(Buffer.concat(chunks, size)));
    unzip.on('error', () => finish(null));
    unzip.end(body);
  });
}

export interface RefUpdate {
  oldId: string;
  newId: string;
  ref: string;
}

/** git's probe before a push it sends in pieces: one flush packet and nothing else. */
const isProbe = (body: Buffer | null): boolean => !!body && body.length === 4 && body.toString('ascii') === '0000';

/**
 * The ref updates at the start of a push (git's receive-pack request: pkt-lines up to the first flush). Null when the request is
 * not one that can be read: a push that cannot be read is refused, never passed on unchecked.
 */
export function readPushCommands(body: Buffer): { updates: RefUpdate[]; capabilities: string[]; packAt: number } | null {
  const updates: RefUpdate[] = [];
  let capabilities: string[] = [];
  let at = 0;
  while (at + 4 <= body.length) {
    const length = parseInt(body.subarray(at, at + 4).toString('ascii'), 16);
    if (Number.isNaN(length)) return null;
    if (length === 0) return updates.length ? { updates, capabilities, packAt: at + 4 } : null;
    if (length < 4 || at + length > body.length) return null;
    let line = body.subarray(at + 4, at + length).toString('utf8');
    at += length;
    const nul = line.indexOf('\0');
    if (nul >= 0) {
      if (updates.length === 0) capabilities = line.slice(nul + 1).trim().split(' ').filter(Boolean);
      line = line.slice(0, nul);
    }
    line = line.replace(/\n$/, '');
    // A push certificate or shallow line comes first in some pushes: only ref updates matter here
    if (line.startsWith('shallow ') || line.startsWith('push-cert')) continue;
    const [oldId, newId, ref] = line.split(' ');
    if (!oldId || !newId || !ref) return null;
    updates.push({ oldId, newId, ref });
  }
  return null;
}

/** What a Brick may not push: a deleted branch (or anything deleted), and any tag. The reason, or null when it may go. */
export function refusedPush(updates: RefUpdate[]): string | null {
  for (const update of updates) {
    if (update.ref.startsWith('refs/tags/')) return `Pushing tags is not allowed for Bricks (${update.ref}).`;
    if (ZERO_ID.test(update.newId)) return `Deleting is not allowed for Bricks (${update.ref}).`;
    if (!update.ref.startsWith('refs/heads/')) return `Only branches can be pushed (${update.ref}).`;
  }
  return null;
}

/**
 * A push that moves an existing branch (it had a commit before) must build on it: its new tip has to come from the old one through
 * commits the push carries. That is how a forced overwrite is told from an addition, since both look alike in the ref update.
 * Nothing is guessed: a push that cannot be read, is too big to check, or moves a branch back or sideways is turned down, and the
 * Brick is told to push a new branch instead (or, for a push too big to check, to split it). The reason, or null when it may go.
 */
export async function refusedOverwrite(
  updates: RefUpdate[],
  body: Buffer,
  contentEncoding: 'gzip' | null,
  packAt: number,
  /** Asks GitHub whether `newId`, a commit it already has, comes after `oldId`. Not asked for a tip the push carries itself. */
  onGitHub: (oldId: string, newId: string) => Promise<boolean>,
): Promise<string | null> {
  const existing = updates.filter((update) => !ZERO_ID.test(update.oldId) && update.oldId !== update.newId);
  if (existing.length === 0) return null;
  const why = (ref: string, what: string, advice = 'push to a new branch instead') => `${what} (${ref}). Bricks add to a branch, they never overwrite one: ${advice}.`;
  // The commands were read from the start of the body; the pack comes after them, in the same body unzipped
  const whole = contentEncoding === 'gzip' ? await unzipStart(body, VERIFY_MAX_BYTES + 1) : body;
  if (!whole || whole.length > VERIFY_MAX_BYTES) return why(existing[0].ref, 'This push is too big to check against the branch', 'push it in smaller pieces, each adding fewer commits to the branch');
  const commits = readPackCommits(whole.subarray(packAt));
  if (!commits) return why(existing[0].ref, 'The history of this push could not be read');
  for (const update of existing) {
    // A tip the push carries is followed through the commits it carries. A tip GitHub has already (a branch pushed earlier, now
    // being moved up to) is asked of GitHub, which knows its history
    let proved: boolean;
    if (!commits.has(update.newId)) {
      proved = await onGitHub(update.oldId, update.newId);
    } else {
      const walked = buildsOn(commits, update.oldId, update.newId);
      proved = walked === true;
      // The new commits may stand on a commit GitHub already has on another branch (git leaves it out of the pack): then GitHub says
      // whether that commit comes after the branch as it is. A few are asked, never a crowd
      if (Array.isArray(walked)) for (const parent of walked.slice(0, 5)) if (!proved && (await onGitHub(update.oldId, parent))) proved = true;
    }
    if (!proved) return why(update.ref, 'This push does not build on the branch as it is, so it would overwrite it');
  }
  return null;
}

/** GitHub turned the token itself away (401) while a push was checked: told apart from "does not build on it". */
class TokenTurnedAway extends Error {}

/**
 * Whether GitHub says `newId` comes after `oldId` (ahead of it, or the same): GitHub's compare. Anything else, or no answer, is no;
 * a 401 is the token turned away, thrown as TokenTurnedAway so the push is answered like any other refused token.
 */
async function commitFollows(repo: string, oldId: string, newId: string, token: string, fetchImpl: FetchLike): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(oldId) || !/^[0-9a-f]{40}$/.test(newId)) return false;
  try {
    const answer = await fetchImpl(`https://api.github.com/repos/${repo}/compare/${oldId}...${newId}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'BAWES-Universe-Orbit', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    if (answer.status === 401) throw new TokenTurnedAway();
    if (!answer.ok) return false;
    const body = (await answer.json()) as { status?: unknown };
    return body.status === 'ahead' || body.status === 'identical';
  } catch (error) {
    if (error instanceof TokenTurnedAway) throw error;
    return false;
  }
}

/** The pack a push carries (after its ref updates), unzipped; null when it is too big to read whole. */
async function packOf(body: Buffer, contentEncoding: 'gzip' | null, packAt: number): Promise<Buffer | null> {
  const whole = contentEncoding === 'gzip' ? await unzipStart(body, VERIFY_MAX_BYTES + 1) : body;
  if (!whole || whole.length > VERIFY_MAX_BYTES) return null;
  return whole.subarray(packAt);
}

/** The default branch's tip on GitHub, or null when the repository has none (or it can't be read: then unsure follows). */
/** GitHub's own words for a repository with no commits yet, on a git data read. */
const emptyRepositoryMessage = (data: unknown): boolean =>
  typeof data === 'object' && data !== null && (data as { message?: unknown }).message === 'Git Repository is empty.';

async function defaultTipOf(repo: string, token: string, fetchImpl: FetchLike): Promise<string | null> {
  const get = repoGet(repo, token, fetchImpl);
  const about = await get<{ default_branch?: string }>('');
  if (about.status === 401) throw new WorkflowReadRefused(about);
  if (!about.ok || typeof about.data.default_branch !== 'string') throw new Error('no default branch');
  const ref = await get<{ object?: { sha?: string } }>(`/git/ref/heads/${about.data.default_branch.split('/').map(encodeURIComponent).join('/')}`);
  if (ref.status === 401) throw new WorkflowReadRefused(ref);
  if (ref.status === 404) return null;
  // A repository with no commits yet: GitHub answers its ref read with 409 "Git Repository is empty." (the empty baseline, as a missing
  // branch is). GitHub gives 409 for other states too (a repository still being made), so only that message counts; any other stays unsure
  if (ref.status === 409 && emptyRepositoryMessage(ref.data)) return null;
  if (!ref.ok || typeof ref.data.object?.sha !== 'string') throw new Error('no tip');
  return ref.data.object.sha;
}

/**
 * Why a push may not go because of what it does to workflows (consensus 9 Dec 2026), or null. A computer can't show a card, so a push that
 * changes a workflow goes only when Change workflow files is Right away and no key for one repository is used; Universe must be sure
 * whenever either holds back. `verdict` is read only when needed (and once).
 */
async function workflowStop(pass: GitPass, usesKey: boolean, repo: string, verdict: () => Promise<WorkflowVerdict>): Promise<string | null> {
  if (!usesKey && pass.workflows === 'rightAway') return null;
  const found = await verdict();
  if (found === 'unsure') return WORKFLOW_WORDS.unsure;
  if (found === 'same') return null;
  if (pass.workflows === 'off') return WORKFLOW_WORDS.off(pass.brick);
  // The relay's repository is already owner/name (readRelayPath)
  if (usesKey) return WORKFLOW_WORDS.key(repo, pass.brick);
  return pass.workflows === 'rightAway' ? null : WORKFLOW_WORDS.computer;
}

export type RelayOutcome =
  | { status: 'pass'; response: Response }
  | { status: 'refused'; message: string; response: Response }
  | { status: 'key_refused'; cleanup: KeyCleanup | null }
  | { status: 'reconnect' | 'key_unreadable' | 'unavailable' | 'too_big' | 'bad_request' | 'revoked' };

/** What a computer that may only read is told when it tries to push. */
export const READ_ONLY_MESSAGE = 'This computer may only read from GitHub for this job (the job is only to look), so pushing is not allowed.';

/**
 * The answer git shows as "remote error: …" to a clone, fetch or push that is not allowed before it starts: git's own advertisement for
 * the service, with an error line in place of the branches.
 */
function refusedAdvertisement(service: 'git-upload-pack' | 'git-receive-pack', message: string): Response {
  const line = message.replace(/[\r\n]+/g, ' ');
  const text = (value: string) => {
    const data = Buffer.from(value, 'utf8');
    return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, '0'), 'ascii'), data]);
  };
  const body = Buffer.concat([text(`# service=${service}\n`), Buffer.from('0000', 'ascii'), text(`ERR ${line}\n`)]);
  return new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': `application/x-${service}-advertisement`, 'Cache-Control': 'no-cache' } });
}

const refusedPost = (message: string): Response => new Response(`${message}\n`, { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

/** Why this pass may not push at all now, or null: a job that may only read, or Commit files not Right away for the Brick. */
const pushStop = (pass: GitPass): string | null => (pass.readOnly ? READ_ONLY_MESSAGE : pass.stops.push);

/** A push that makes a branch that was not there needs Make a branch too: why it may not, or null. */
const newBranchStop = (pass: GitPass, updates: RefUpdate[]): string | null => (updates.some((update) => ZERO_ID.test(update.oldId)) ? pass.stops.branch : null);

/**
 * What a request may say about compressing its body: nothing (or "identity"), or exactly "gzip", the only thing git sends. Anything
 * else is turned down, so the relay reads a body exactly the way GitHub will: a body that one side unpacks and the other does not is
 * how a push gets past the check. `undefined` for something that is not allowed; `null` for no compression.
 */
export function readEncoding(value: string | null): 'gzip' | null | undefined {
  const coding = value?.trim().toLowerCase() ?? '';
  if (coding === '' || coding === 'identity') return null;
  return coding === 'gzip' ? 'gzip' : undefined;
}

/**
 * One git request, passed to github.com with the owner's own token. A push is read first and refused when it deletes or tags. The
 * answer is GitHub's own, streamed back as it comes.
 */
export async function relayGit(
  pass: GitPass,
  target: RelayTarget,
  input: {
    method: string;
    search: string;
    contentType: string | null;
    contentEncoding: string | null;
    gitProtocol: string | null;
    body: Buffer | null;
    /**
     * Looks at the sign-in once more (see `recheckGitKey`). Called last, right before a push is passed to GitHub, after the push was
     * read, checked and the owner's token fetched: whatever happened to the job while that took (a take-over, the end of the job,
     * GitHub taken from the Brick, a change of what it may do) is seen here. A push that is not allowed any more never goes to GitHub.
     */
    recheck?: () => Promise<GitPass | null>;
  },
  fetchImpl: FetchLike = fetch,
): Promise<RelayOutcome> {
  const encoding = readEncoding(input.contentEncoding);
  if (encoding === undefined) return { status: 'bad_request' };
  if (target.step === 'info/refs') {
    const service = new URLSearchParams(input.search).get('service');
    if (input.method !== 'GET' || !service || !SERVICES.has(service)) return { status: 'bad_request' };
    // A step the computer may not take is told as git starts it, not after it has packed everything
    const stop = service === 'git-receive-pack' ? pushStop(pass) : pass.stops.read;
    if (stop) return { status: 'refused', message: stop, response: refusedAdvertisement(service as 'git-upload-pack' | 'git-receive-pack', stop) };
  } else if (target.step === 'git-receive-pack' && pushStop(pass)) {
    const stop = pushStop(pass)!;
    return { status: 'refused', message: stop, response: refusedPost(stop) };
  } else if (target.step === 'git-upload-pack' && pass.stops.read) {
    return { status: 'refused', message: pass.stops.read, response: refusedPost(pass.stops.read) };
  } else if (input.method !== 'POST' || !input.body) {
    return { status: 'bad_request' };
  }
  let checkedPush: NonNullable<ReturnType<typeof readPushCommands>> | null = null;
  if (target.step === 'git-receive-pack' && input.body) {
    if (input.body.length > MAX_PUSH_BYTES) return { status: 'too_big' };
    const raw = encoding === 'gzip' ? await unzipStart(input.body, COMMANDS_MAX_BYTES) : input.body;
    // A push too big for git to send in one go starts with a bare flush ("0000") to check it may push at all: it changes nothing,
    // so it is passed on, and the push itself comes next and is read like any other
    if (!isProbe(raw)) {
      const read = raw ? readPushCommands(raw) : null;
      if (!read) return { status: 'bad_request' };
      const refused = refusedPush(read.updates) ?? newBranchStop(pass, read.updates);
      if (refused) return { status: 'refused', message: refused, response: rejectedPush(read.updates, refused, read.capabilities) };
      checkedPush = read;
    }
  }
  // A key the owner saved for just this repository is used for it (the permission card); otherwise their sign-in
  const token = await tokenForRepo(pass.connectionId, target.repo, fetchImpl);
  if (token.status === 'reconnect') return { status: 'reconnect' };
  // A key saved for this repository that Universe can't read: nothing goes to GitHub, not even with the sign-in in its place
  if (token.status === 'key_unreadable') return { status: 'key_unreadable' };
  if (token.status !== 'ok') return { status: 'unavailable' };
  if (checkedPush && input.body) {
    // Needs the owner's token (it may ask GitHub), so it comes after the token; nothing was sent to GitHub before it passes
    let overwrite: string | null;
    try {
      overwrite = await refusedOverwrite(checkedPush.updates, input.body, encoding, checkedPush.packAt, (oldId, newId) =>
        commitFollows(target.repo, oldId, newId, token.token, fetchImpl),
      );
    } catch (error) {
      if (!(error instanceof TokenTurnedAway)) throw error;
      // The same as a 401 on the push itself: a saved key is forgotten (or kept when a newer one replaced it), a sign-in is marked
      const cleanup = await tokenRefused(pass.connectionId, target.repo, token);
      return token.repoKey ? { status: 'key_refused', cleanup } : { status: 'reconnect' };
    }
    if (overwrite) return { status: 'refused', message: overwrite, response: rejectedPush(checkedPush.updates, overwrite, checkedPush.capabilities) };
  }
  // What the push does to workflows, read once and only when needed (also when a choice changed while the push was checked, below)
  let workflowVerdict: Promise<WorkflowVerdict> | null = null;
  // The default branch's tip every new branch was compared with, when the check read it: read once for the whole push (one baseline, never
  // one tip per branch), and read once more right before the push goes
  let comparedDefaultTip: string | null | undefined;
  let defaultTipRead: Promise<string | null> | undefined;
  const pushed = checkedPush;
  const verdict = () => {
    if (!pushed || !input.body) return Promise.resolve<WorkflowVerdict>('same');
    workflowVerdict ??= (async () => {
      const pack = await packOf(input.body as Buffer, encoding, pushed.packAt);
      return pushVerdict(repoGet(target.repo, token.token, fetchImpl), pushed.updates, pack, async () => {
        defaultTipRead ??= defaultTipOf(target.repo, token.token, fetchImpl);
        comparedDefaultTip = await defaultTipRead;
        return comparedDefaultTip;
      });
    })().catch((error) => {
      if (error instanceof WorkflowReadRefused) throw error;
      // Anything that could not be read is not sure: the push does not go
      return 'unsure' as const;
    });
    return workflowVerdict;
  };
  const workflowStopOf = async (current: GitPass): Promise<string | null | 'token_refused'> => {
    try {
      return await workflowStop(current, token.repoKey === true, target.repo, verdict);
    } catch (error) {
      if (error instanceof WorkflowReadRefused) return 'token_refused';
      throw error;
    }
  };
  // A refusal that comes only from the owner's choice for workflows (Off, or Asks first on a computer) waits for the job's last read when
  // there is one: a choice changed while the push was read decides this push, on the same reading. Unsure, a revoked job and a repository
  // key are never held back
  let choiceStop: string | null = null;
  const canRecheck = target.step === 'git-receive-pack' && !!input.recheck;
  if (checkedPush) {
    const stop = await workflowStopOf(pass);
    if (stop === 'token_refused') {
      const cleanup = await tokenRefused(pass.connectionId, target.repo, token);
      return token.repoKey ? { status: 'key_refused', cleanup } : { status: 'reconnect' };
    }
    const byChoice = stop !== null && !token.repoKey && (stop === WORKFLOW_WORDS.computer || stop === WORKFLOW_WORDS.off(pass.brick));
    if (stop && byChoice && canRecheck) choiceStop = stop;
    else if (stop) return { status: 'refused', message: stop, response: rejectedPush(checkedPush.updates, stop, checkedPush.capabilities) };
  }
  // A new branch was judged against the default branch's tip, and a git push can't hold another branch still: it is read once more right
  // before the push goes, and a tip that moved means what was checked is not what this pushes
  const defaultTipStop = async (): Promise<RelayOutcome | null> => {
    if (!checkedPush || !workflowVerdict || comparedDefaultTip === undefined) return null;
    let now: string | null | 'unreadable';
    try {
      now = await defaultTipOf(target.repo, token.token, fetchImpl);
    } catch (error) {
      if (error instanceof WorkflowReadRefused) {
        const cleanup = await tokenRefused(pass.connectionId, target.repo, token);
        return token.repoKey ? { status: 'key_refused', cleanup } : { status: 'reconnect' };
      }
      now = 'unreadable';
    }
    if (now === comparedDefaultTip) return null;
    const stop = now === 'unreadable' ? WORKFLOW_WORDS.unsure : WORKFLOW_WORDS.moved;
    return { status: 'refused', message: stop, response: rejectedPush(checkedPush.updates, stop, checkedPush.capabilities) };
  };
  // The job and what the Brick may do, read again: a choice the owner changed while the push was read and checked holds for this push
  const recheckStop = async (recheck: () => Promise<GitPass | null>): Promise<RelayOutcome | null> => {
    const fresh = await recheck();
    if (!fresh) return { status: 'revoked' };
    const stop = pushStop(fresh) ?? (checkedPush ? newBranchStop(fresh, checkedPush.updates) : null);
    if (stop) return { status: 'refused', message: stop, response: refusedPost(stop) };
    if (checkedPush && fresh.workflows !== pass.workflows) {
      const workflows = await workflowStopOf(fresh);
      if (workflows === 'token_refused') {
        const cleanup = await tokenRefused(pass.connectionId, target.repo, token);
        return token.repoKey ? { status: 'key_refused', cleanup } : { status: 'reconnect' };
      }
      if (workflows) return { status: 'refused', message: workflows, response: rejectedPush(checkedPush.updates, workflows, checkedPush.capabilities) };
    } else if (checkedPush && choiceStop) {
      // The choice is as it was: its refusal stands
      return { status: 'refused', message: choiceStop, response: rejectedPush(checkedPush.updates, choiceStop, checkedPush.capabilities) };
    }
    return null;
  };
  // Every GitHub read comes before the job's last check, so a take over (or a choice changed) during a read still stops the push
  const tipFirst = await defaultTipStop();
  if (tipFirst) return tipFirst;
  if (target.step === 'git-receive-pack' && input.recheck) {
    const readBefore = workflowVerdict !== null;
    const first = await recheckStop(input.recheck);
    if (first) return first;
    // A choice changed in that check made Universe read the push only now (GitHub was asked after the job was read): the default tip and
    // the job are read once more. The push's reading is kept, so this round asks GitHub nothing more but the tip
    if (!readBefore && workflowVerdict !== null) {
      const tip = await defaultTipStop();
      if (tip) return tip;
      const again = await recheckStop(input.recheck);
      if (again) return again;
    }
  }

  const query = target.step === 'info/refs' ? `?service=${new URLSearchParams(input.search).get('service')}` : '';
  const headers: Record<string, string> = {
    Authorization: `Basic ${Buffer.from(`x-access-token:${token.token}`).toString('base64')}`,
    'User-Agent': 'git/2 (BAWES-Universe-Orbit)',
  };
  if (input.contentType) headers['Content-Type'] = input.contentType;
  if (encoding) headers['Content-Encoding'] = encoding;
  if (input.gitProtocol) headers['Git-Protocol'] = input.gitProtocol;
  headers.Accept = target.step === 'info/refs' ? '*/*' : `application/x-${target.step}-result`;
  // GitHub must start answering in time; once it does, a long clone may take as long as it needs
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), target.step === 'git-receive-pack' ? GITHUB_PUSH_ANSWER_MS : GITHUB_ANSWER_MS);
  let upstream: Response;
  try {
    upstream = await fetchImpl(`https://github.com/${target.repo}.git/${target.step}${query}`, {
      method: input.method,
      headers,
      body: input.body ? new Uint8Array(input.body) : undefined,
      // Never followed: a redirect would carry the token to another address
      redirect: 'manual',
      signal: stop.signal,
    });
  } catch (error) {
    console.warn('[git relay] GitHub could not be reached', error);
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
  if (upstream.status === 401) {
    // GitHub refused the token itself. A key saved for just this repository is forgotten (the sign-in is fine, and the next try uses
    // it); a refused sign-in shows Reconnect in Apps
    const cleanup = await tokenRefused(pass.connectionId, target.repo, token);
    return token.repoKey ? { status: 'key_refused', cleanup } : { status: 'reconnect' };
  }
  const out = new Headers();
  for (const name of ['content-type', 'cache-control', 'expires', 'pragma']) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return { status: 'pass', response: new Response(upstream.body, { status: upstream.status, headers: out }) };
}

const pkt = (text: string) => {
  const data = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, '0'), 'ascii'), data]);
};
const FLUSH = Buffer.from('0000', 'ascii');

/**
 * The answer git expects from a push that is turned down: every ref "ng" with the reason, so the Brick reads
 * "! [remote rejected] main (Deleting is not allowed for Bricks)" instead of a bare HTTP error. Nothing reached GitHub.
 */
export function rejectedPush(updates: RefUpdate[], reason: string, capabilities: string[]): Response {
  const why = reason.replace(/[\r\n]+/g, ' ').slice(0, 200);
  const report = Buffer.concat([pkt('unpack ok\n'), ...updates.map((update) => pkt(`ng ${update.ref} ${why}\n`)), FLUSH]);
  let body = report;
  const band = capabilities.includes('side-band-64k') ? 65515 : capabilities.includes('side-band') ? 995 : 0;
  if (band) {
    // Sent on band 1 (the data), in pieces no bigger than the band allows, then the closing flush
    const pieces: Buffer[] = [];
    for (let at = 0; at < report.length; at += band) {
      const piece = report.subarray(at, at + band);
      pieces.push(Buffer.concat([Buffer.from((piece.length + 5).toString(16).padStart(4, '0'), 'ascii'), Buffer.from([1]), piece]));
    }
    body = Buffer.concat([...pieces, FLUSH]);
  }
  return new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': 'application/x-git-receive-pack-result', 'Cache-Control': 'no-cache' } });
}
