import { createHash } from 'crypto';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { endApprovalsForSignIn } from '@/lib/bot-actions';
import { BUSY_WAIT } from '@/lib/transaction-wait';
import { gitHubRequest, type FetchLike, GITHUB_WHO_MAX } from '@/lib/github/api';
import { getGitHubApp, GITHUB_WEB, installUrl, type GitHubApp } from '@/lib/github/app';
import { GITHUB_CATALOG_KEY, gitHubToken, gitHubTokenRefused, isGitHubConnection, readGitHubAuth, readWaitingRequests, type TokenOutcome } from '@/lib/github/connection';
export { listRepoKeys } from '@/lib/github/connection';

/**
 * When GitHub says no to a Brick (the permission card, mock approved by Khalid 7 Dec 2026). Instead of pasting GitHub's error and a
 * settings path the person may not have, Universe finds out which case it is and the person gets one card that asks exactly the one
 * who can fix it:
 *
 *  - `not_let_in`: Universe's GitHub App is not let into the repository (not added to the account at all, or added there without this
 *    repository ticked). "Let Universe into <repo>" opens GitHub's own install page on that account. An owner adds it there; anyone
 *    else gets GitHub's own "request" button, and GitHub tells the owners (Universe invents no approval of its own). A key for just
 *    this repository is the other way in (below).
 *  - `read_only`: Universe is let in, but the person can only read the repository on GitHub. Only its maintainers can change that, so
 *    the Brick offers the person's own copy (a fork) to work in.
 *  - `key_refused`: a key the person saved for this repository was used, and GitHub said no to it (too few rights, or it ran out).
 *
 * Who runs an organization cannot be read by Universe's App (it would need the organization Members permission), so the words for an
 * organization never claim the person is or is not an owner: GitHub's own page decides, and Universe then sees what happened (the App
 * is in, or the person's request waits) and says so.
 *
 * A key for one repository is a fine-grained token the person makes on GitHub (GitHub's own advice: its App first, a fine-grained token
 * as the fallback). Universe keeps it encrypted, uses it only for that repository, never shows it again, and never gives it to a Brick or
 * the bot server.
 */

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** "owner/name" as GitHub writes it (a trailing .git taken off), or null when it is not one. */
export function cleanRepo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const repo = value.trim().replace(/\.git$/i, '');
  return REPO_RE.test(repo) && !repo.endsWith('/.') && !repo.endsWith('/..') ? repo : null;
}

/** The key a repository is kept under: GitHub's names are not case sensitive. */
export const repoKeyOf = (repo: string) => repo.toLowerCase();

export type AccessCase = 'not_let_in' | 'read_only' | 'key_refused';

/** What the card in the chat is drawn from. No address and no key: the game asks Orbit for those when the card opens. */
export interface GitHubAccessCard {
  repo: string;
  account: string;
  accountType: 'User' | 'Organization';
  case: AccessCase;
  /** The repository is in the person's own GitHub account: they can let Universe in themselves. */
  yours: boolean;
  /** Universe's App is on the account already, without this repository ticked. */
  partly: boolean;
}

export const ACCESS_META_KEY = 'universe/github_access';

/** Where the repository stands for this person now, as the card shows it. */
export type AccessState = 'in' | 'key' | 'key_unreadable' | 'waiting' | 'not_let_in' | 'read_only' | 'unknown';

export interface AccessLook {
  state: AccessState;
  repo: string;
  account: string;
  accountType: 'User' | 'Organization';
  yours: boolean;
  partly: boolean;
  /** GitHub's own page that lets Universe in on that account (an owner adds it; anyone else is offered GitHub's request). */
  letInUrl: string | null;
  /** GitHub's page for a new fine-grained key, filled in with the rights a Brick needs; null where such a key cannot reach (another person's own account). */
  keyPageUrl: string | null;
  /** The install page to send to an owner ("Copy a link to send them"). */
  shareUrl: string | null;
  /** A key for just this repository is saved. */
  hasKey: boolean;
  /** Which saved key that is (a hash, never the key or its stored value): Remove sends it back, so it never takes a newer key. */
  keyId?: string;
}

/**
 * The rights a Brick needs on one repository, as GitHub's new-token page takes them. Actions is write: running a workflow and running a
 * check again need it (GitHub REST, "Create a workflow dispatch event", "Re-run a workflow"). Workflows is NOT asked for (consensus 9 Dec
 * 2026, least privilege: the key is a fallback for one repository): a key never changes .github/workflows, and Universe refuses such a
 * change before it is sent when a key would make it, even a key made with that right (lib/github/workflow-change.ts).
 */
const KEY_RIGHTS: Readonly<Record<string, 'read' | 'write'>> = { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'write', statuses: 'read' };

/**
 * GitHub's page for a new fine-grained key, filled in (GitHub's template URL, changelog 26 Aug 2025): its name, what it is for, the account
 * it works on and the rights. GitHub has no way to pick the repository from the address, so the description says which one to pick. The
 * end date is left to GitHub's own default.
 */
export function keyPageUrl(repo: string, account: string): string {
  const name = repo.split('/')[1];
  const url = new URL(`${GITHUB_WEB}/settings/personal-access-tokens/new`);
  url.searchParams.set('name', `Universe: ${name}`.slice(0, 40));
  url.searchParams.set('description', `For your Bricks in Universe, on ${repo} only. Under Repository access, pick "Only select repositories" and choose ${name}.`);
  url.searchParams.set('target_name', account);
  for (const [right, level] of Object.entries(KEY_RIGHTS)) url.searchParams.set(right, level);
  return url.toString();
}

/** GitHub's install page opened on one account (`target_id`): an owner adds the App or ticks more repositories there; anyone else can ask. */
export function letInUrl(app: Pick<GitHubApp, 'slug'>, accountId: number | null): string {
  if (!accountId) return installUrl(app);
  return `${GITHUB_WEB}/apps/${encodeURIComponent(app.slug)}/installations/new/permissions?target_id=${accountId}`;
}

interface AccountRow {
  id?: number;
  login?: string;
  type?: string;
}

interface Seen {
  account: string;
  accountId: number | null;
  accountType: 'User' | 'Organization';
  yours: boolean;
}

/** The account named by a repository: what GitHub said, `missing` when GitHub says there is none (404), null when it could not say. */
async function accountOf(token: string | null, owner: string, login: string | null, fetchImpl: FetchLike): Promise<Seen | 'missing' | null> {
  const answer = await gitHubRequest<AccountRow>(token, `/users/${encodeURIComponent(owner)}`, {}, fetchImpl).catch(() => null);
  if (answer?.status === 404) return 'missing';
  if (!answer?.ok || typeof answer.data.login !== 'string') return null;
  const accountType = answer.data.type === 'Organization' ? 'Organization' : 'User';
  return {
    account: answer.data.login,
    accountId: typeof answer.data.id === 'number' ? answer.data.id : null,
    accountType,
    yours: accountType === 'User' && !!login && login.toLowerCase() === answer.data.login.toLowerCase(),
  };
}

/**
 * What the person's own token sees of the repository: push (they may change it), read (only read it), hidden (GitHub answers 404: it
 * is not there for them, or a sign-in through Universe's App does not reach it because the App is not let in there), or null when
 * GitHub cannot be asked now. Only the person's own token is asked: Universe's App never tells anyone about a repository they can't see.
 */
type Sight = 'push' | 'read' | 'hidden';

async function seenBy(token: string | null, repo: string, fetchImpl: FetchLike): Promise<Sight | null> {
  if (!token) return null;
  const [owner, name] = repo.split('/');
  const answer = await gitHubRequest<{ permissions?: { push?: boolean } }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {}, fetchImpl).catch(() => null);
  if (!answer) return null;
  if (answer.ok) return answer.data.permissions?.push === true ? 'push' : 'read';
  return answer.status === 404 ? 'hidden' : null;
}

/**
 * Whether Universe's App is let into the repository, as the person's own installations show it (read with their own token, never as the
 * App): in (the App is on the account with every repository, or this one ticked among those the person can see), partly (on the account,
 * this one not among them), none (not on the account for them), or null when GitHub cannot be asked now. A public repository the sign-in
 * can read is not "in" just because it reads: the App must be let in there to change it. A repository the person can't see answers the
 * same as one that is not there.
 */
type Place = 'in' | 'partly' | 'none';

const MAX_LISTED_PAGES = 10;
/** The person's installations are read this many pages of 100 at most; past that it cannot be told from here. */
const MAX_INSTALLATION_PAGES = 5;

interface InstallationRow {
  id?: number;
  account?: { login?: string } | null;
  repository_selection?: 'all' | 'selected';
}

async function placeFor(token: string | null, repo: string, fetchImpl: FetchLike): Promise<Place | null> {
  if (!token) return null;
  const [owner] = repo.split('/');
  // GitHub lists 100 installations a page: the owner's may be on a later one, so "none" is said only once the whole list was read
  let row: InstallationRow | undefined;
  for (let page = 1; !row; page += 1) {
    if (page > MAX_INSTALLATION_PAGES) return null;
    const listed = await gitHubRequest<{ total_count?: number; installations?: InstallationRow[] }>(token, `/user/installations?per_page=100&page=${page}`, {}, fetchImpl).catch(() => null);
    if (!listed?.ok) return null;
    const rows = listed.data.installations ?? [];
    row = rows.find((one) => typeof one.id === 'number' && one.account?.login?.toLowerCase() === owner.toLowerCase());
    if (!row && (rows.length < 100 || page * 100 >= (listed.data.total_count ?? 0))) return 'none';
  }
  if (!row) return null;
  if (row.repository_selection === 'all') return 'in';
  const wanted = repo.toLowerCase();
  for (let page = 1; page <= MAX_LISTED_PAGES; page += 1) {
    const repos = await gitHubRequest<{ total_count?: number; repositories?: { full_name?: string }[] }>(
      token,
      `/user/installations/${row.id}/repositories?per_page=100&page=${page}`,
      {},
      fetchImpl,
    ).catch(() => null);
    if (!repos?.ok) return null;
    const rows = repos.data.repositories ?? [];
    if (rows.some((one) => one.full_name?.toLowerCase() === wanted)) return 'in';
    if (rows.length < 100 || page * 100 >= (repos.data.total_count ?? 0)) return 'partly';
  }
  // More than a thousand picked repositories: it cannot be told from here
  return null;
}

/** Whether the person may change the repository on GitHub (push), as their own token sees it; null when it cannot be read. */
async function canChange(token: string | null, repo: string, fetchImpl: FetchLike): Promise<boolean | null> {
  const sight = await seenBy(token, repo, fetchImpl);
  return sight === 'push' ? true : sight === 'read' ? false : null;
}

/**
 * Which case a refusal on `repo` is, for the card. Null when it is none of them (the repository is reachable and the person may change
 * it: a rule on the repository, a branch protection or a missing file said no), or when GitHub cannot be asked now.
 */
export type AccessFinding = { kind: 'card'; card: GitHubAccessCard } | { kind: 'reachable' } | { kind: 'unknown' };

export async function accessCase(
  input: { repo: string; token: string | null; login: string | null; ownKey: boolean; usedRepoKey: boolean; status: 403 | 404 },
  fetchImpl: FetchLike = fetch,
): Promise<AccessFinding> {
  const repo = cleanRepo(input.repo);
  const app = await getGitHubApp();
  const unknown: AccessFinding = { kind: 'unknown' };
  if (!repo || !app) return unknown;
  const seen = await accountOf(input.token, repo.split('/')[0], input.login, fetchImpl);
  if (!seen || seen === 'missing') return unknown;
  const card = (kind: AccessCase, partly = false): AccessFinding => ({
    kind: 'card',
    card: { repo: `${seen.account}/${repo.split('/')[1]}`, account: seen.account, accountType: seen.accountType, case: kind, yours: seen.yours, partly },
  });
  const may = async (): Promise<AccessFinding> => {
    const answer = await canChange(input.token, repo, fetchImpl);
    return answer === false ? card('read_only') : answer === true ? { kind: 'reachable' } : unknown;
  };
  // A key for just this repository said no. A 403 is the key short of rights (GitHub answers a protected branch or a rule with other
  // codes); a 404 is the key not reaching the repository (GitHub hides it from the key too), unless the key reads it fine, when it is
  // what was asked that is not there. A look that fails tells nothing about the key: it is not called refused then
  if (input.usedRepoKey) {
    if (input.status === 403) return card('key_refused');
    const sight = await seenBy(input.token, repo, fetchImpl);
    if (sight === null) return unknown;
    return sight === 'hidden' ? card('key_refused') : sight === 'push' ? { kind: 'reachable' } : card('read_only');
  }
  // A key of the person's own works wherever they may work: the App's place does not matter, only what they may do there
  if (input.ownKey) return may();
  // Whether Universe is let in there, from the person's own installations (read with their token; nothing is asked as the App, so no
  // one learns of a repository their own sign-in can't see), then what their sign-in may do there
  const place = await placeFor(input.token, repo, fetchImpl);
  if (place === null) return unknown;
  if (place !== 'in') return card('not_let_in', place === 'partly');
  const sight = await seenBy(input.token, repo, fetchImpl);
  if (sight === null) return unknown;
  if (sight === 'hidden') return card('not_let_in');
  return sight === 'read' ? card('read_only') : { kind: 'reachable' };
}

/** The Brick's words when Universe is let in and the person may change the repository: GitHub's no is about what was asked. */
export const REACHABLE_WORDS =
  'Universe is let into this repository and the person may change it, so what was asked may not exist (a file, a branch or a number), or a rule on the repository (like a protected branch) refused it. Say so plainly, and check the name with the person.';

/** The Brick's words when Universe could not find out why. */
export const UNKNOWN_WORDS =
  'Universe could not find out why just now. Tell the person plainly; if it is about access, Apps › GitHub › Where it works shows where Universe is let in.';

/* ------------------------------------------------------------------ the card's look */

/**
 * What GitHub said about one repository for one person, kept a few seconds: the card asks every 5 seconds while the person is on GitHub,
 * and one look can take up to ~18 GitHub calls (installation and repository pages) on the person's own sign-in, plus one as the App,
 * whose limit every person shares. The saved key is always read fresh (it decides what the card says first).
 */
const LOOK_KEPT_MS = 10_000;
const LOOKS_KEPT_MAX = 1000;
interface KeptLook {
  at: number;
  seen: Seen;
  /** Universe's place there, what the sign-in sees, and whether the person's own request waits: read only when no key is saved. */
  rest?: { place: Place | null; sight: Sight | null; /** null: the person's requests could not all be read, so whether theirs waits is not known. */ asked: boolean | null };
}
const kept = new Map<string, KeptLook>();

/** Forgets every kept look (tests; a key saved or removed does not need it, the key is read fresh). */
export const forgetAccessLooks = (): void => kept.clear();

function keptLook(id: string, now: number): KeptLook | undefined {
  const one = kept.get(id);
  if (one && now - one.at < LOOK_KEPT_MS) return one;
  if (one) kept.delete(id);
  return undefined;
}

function keepLook(id: string, look: KeptLook): void {
  if (kept.size >= LOOKS_KEPT_MAX) {
    for (const [other, one] of kept) if (look.at - one.at >= LOOK_KEPT_MS) kept.delete(other);
    // Still full of fresh looks: the oldest goes
    if (kept.size >= LOOKS_KEPT_MAX) kept.delete(kept.keys().next().value as string);
  }
  kept.set(id, look);
}

/** An id for the saved key the card can send back with Remove, so Remove never takes a newer key: a hash of the stored value, never the value. */
export const keyIdOf = (cipher: string): string => createHash('sha256').update(`github-repo-key:${cipher}`).digest('hex').slice(0, 24);

/**
 * Where `repo` stands for the person whose GitHub this is, for the card as it opens and while it waits: in (Universe or a key can work
 * there), a request waiting for the owners, or still not let in. Null when the person has no GitHub connection or the repository is not one.
 */
export async function lookAtAccess(ownerId: string, rawRepo: unknown, fetchImpl: FetchLike = fetch): Promise<AccessLook | null> {
  const repo = cleanRepo(rawRepo);
  const app = await getGitHubApp();
  if (!repo || !app) return null;
  const connection = await prisma.appConnection.findFirst({ where: { ownerId, catalogKey: GITHUB_CATALOG_KEY } });
  if (!connection || !isGitHubConnection(connection)) return null;
  const auth = readGitHubAuth(connection);
  const token = await gitHubToken(connection.id, fetchImpl);
  const signIn = token.status === 'ok' ? token.token : null;
  // The token, who it belongs to and whether it is a key of their own are taken from the one sign-in the token came from (also after a
  // renewal): a sign-in replaced meanwhile never lends its name, or its key flag, to another one's token
  const login = token.status === 'ok' ? token.login : auth?.login ?? null;
  const githubId = token.status === 'ok' ? token.githubId : auth?.githubId;
  const ownKey = token.status === 'ok' ? token.ownKey === true : !!auth?.ownKey;
  // The saved key first: it decides what the card says, and Remove needs its id even when GitHub can't be asked
  const saved = await savedKey(connection.id, repo);
  const hasKey = saved.status !== 'none';
  const keyId = saved.status !== 'none' ? keyIdOf(saved.cipher) : undefined;
  // Kept per sign-in (a hash of its token): a new sign-in, or another GitHub account, never reads what the old one saw
  const who = signIn ? createHash('sha256').update(`github-look:${signIn}`).digest('hex').slice(0, 24) : 'none';
  const lookId = `${ownerId}|${repoKeyOf(repo)}|${who}`;
  const now = Date.now();
  const before = keptLook(lookId, now);
  const found = before?.seen ?? (await accountOf(signIn, repo.split('/')[0], login, fetchImpl));
  // GitHub knows no such account: not found, unless a key is saved for it (Remove must still work)
  if (found === 'missing' && saved.status === 'none') return null;
  const seen = found === 'missing' ? null : found;
  if (!seen) {
    // GitHub can't say whose account it is just now: the key's state and its id are still told, with no pages to open. With no key,
    // that is "unknown" (try again), never "not found"
    return {
      state: saved.status === 'ok' ? 'key' : saved.status === 'unreadable' ? 'key_unreadable' : 'unknown',
      repo,
      account: repo.split('/')[0],
      accountType: 'Organization',
      yours: false,
      partly: false,
      letInUrl: null,
      keyPageUrl: null,
      shareUrl: null,
      hasKey,
      keyId,
    };
  }
  const look: KeptLook = before ?? { at: now, seen };
  if (!before) keepLook(lookId, look);
  const base = {
    repo: `${seen.account}/${repo.split('/')[1]}`,
    account: seen.account,
    accountType: seen.accountType,
    yours: seen.yours,
    letInUrl: letInUrl(app, seen.accountId),
    // A fine-grained key reaches the person's own account and organizations, never another person's own account
    keyPageUrl: seen.accountType === 'Organization' || seen.yours ? keyPageUrl(repo, seen.account) : null,
    shareUrl: installUrl(app),
    hasKey,
    ...(keyId ? { keyId } : {}),
  };
  // A saved key is what a Brick's next try on this repository runs with (tokenForRepo), whatever the sign-in may do: the card says the
  // key's state, so it never says "in" for a sign-in the retry would not use. Removing the key hands the repository back to the sign-in
  if (saved.status === 'unreadable') return { ...base, partly: false, state: 'key_unreadable' };
  if (saved.status === 'ok') return { ...base, partly: false, state: 'key' };
  if (ownKey) {
    const may = await canChange(signIn, repo, fetchImpl);
    return { ...base, partly: false, state: may === null ? 'unknown' : may ? 'in' : 'read_only' };
  }
  // Only the person's own sign-in is asked (their installations, then the repository): the App is never asked about a repository or
  // an account, so this tells no one about a repository they can't see
  const rest = look.rest ?? (await readRest(signIn, repo, seen, app, githubId, fetchImpl));
  // Only an answer is kept: a look GitHub could not give (also the person's own requests, when they could not all be read) is asked again next time
  if (rest.place !== null && !(rest.place === 'in' && rest.sight === null) && rest.asked !== null) look.rest = rest;
  const { place, sight, asked } = rest;
  if (sight === 'push') return { ...base, partly: false, state: 'in' };
  if (sight === 'read') return { ...base, partly: false, state: 'read_only' };
  if (place === null || (place === 'in' && sight === null) || asked === null) return { ...base, partly: false, state: 'unknown' };
  return { ...base, partly: place === 'partly', state: asked ? 'waiting' : 'not_let_in' };
}

async function readRest(signIn: string | null, repo: string, seen: Seen, app: GitHubApp, githubId: number | undefined, fetchImpl: FetchLike): Promise<NonNullable<KeptLook['rest']>> {
  const place = await placeFor(signIn, repo, fetchImpl);
  const sight = place === 'in' ? await seenBy(signIn, repo, fetchImpl) : null;
  if (place === null || place === 'in') return { place, sight, asked: false };
  // Their own requests to owners, read as the App (only requests this person made), page by page until theirs for this account is found.
  // A page that could not be read is "not known", never "none waiting"
  const { waiting, settled } = await readWaitingRequests(app, githubId, [], fetchImpl, seen.account);
  const asked = waiting.some((one) => one.account.toLowerCase() === seen.account.toLowerCase());
  return { place, sight, asked: asked || settled ? asked : null };
}

/* ------------------------------------------------------------------ keys for one repository */

/**
 * The key saved for this repository on this connection: none, the key (with the stored value it was read from), or one Universe can no
 * longer read (its encryption key changed). An unreadable key is never taken for none: the sign-in is not used in its place, and the
 * person is asked to save a new key or remove it.
 */
export type SavedKey = { status: 'none' } | { status: 'ok'; key: string; cipher: string } | { status: 'unreadable'; cipher: string };

export async function savedKey(connectionId: string, rawRepo: unknown): Promise<SavedKey> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return { status: 'none' };
  const row = await prisma.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId, repo: repoKeyOf(repo) } }, select: { keyCipher: true } });
  if (!row) return { status: 'none' };
  try {
    return { status: 'ok', key: decryptApiKey(row.keyCipher), cipher: row.keyCipher };
  } catch {
    return { status: 'unreadable', cipher: row.keyCipher };
  }
}

export type RepoKeyOutcome =
  | { status: 'saved'; repo: string; login: string }
  | { status: 'refused' | 'not_this_repo' | 'read_only' | 'unavailable' | 'bad_repo' | 'not_one_repo_key' | 'too_many' | 'gone' | 'moved' };

/** GitHub's fine-grained keys start so: only they can be held to chosen repositories. A classic key reaches everything its account can. */
export const ONE_REPO_KEY_PREFIX = 'github_pat_';

/** The most keys one GitHub connection keeps (one per repository); the list on the GitHub page shows them all. */
export const MAX_REPO_KEYS = 100;

/** Whether a pasted key is a fine-grained one: the only kind kept for one repository. */
export const isOneRepoKey = (key: string): boolean => key.startsWith(ONE_REPO_KEY_PREFIX) && /^[A-Za-z0-9_]+$/.test(key);

const attempts = new Map<string, number[]>();

/** Past this many people counted, those with nothing in the last minute are swept out, so the count never grows without end. */
const SWEEP_PAST = 1000;
/** A sweep walks every count: at most one every few seconds, also while many people are active. */
const SWEEP_EVERY_MS = 5000;
let sweptAt = Number.NEGATIVE_INFINITY;

/** How many counts are kept now (for tests of the sweep). */
export const countedAttempts = (): number => attempts.size;

/**
 * A person may do this `limit` times a minute (per kind): these routes ask GitHub on their behalf. Kept in this server's memory, like
 * the key checks of Apps (lib/ai-key-models.ts): enough to stop a loop or a probe, not a quota.
 */
export function allowAttempt(kind: 'access' | 'repo_key', userId: string, limit: number, now = Date.now()): boolean {
  if (attempts.size > SWEEP_PAST && now - sweptAt >= SWEEP_EVERY_MS) {
    sweptAt = now;
    for (const [id, times] of attempts) if (times.every((at) => now - at >= 60_000)) attempts.delete(id);
  }
  const id = `${kind}:${userId}`;
  const recent = (attempts.get(id) ?? []).filter((at) => now - at < 60_000);
  const allowed = recent.length < limit;
  if (allowed) recent.push(now);
  if (recent.length > 0) attempts.set(id, recent);
  else attempts.delete(id);
  return allowed;
}

/**
 * Saves a key for one repository after GitHub says it works there: it reads the repository, and the account it belongs to may change it.
 * The key's own rights cannot be read from GitHub; a key with too few is found the first time GitHub says no to it (the card says so).
 */
export async function saveRepoKey(connectionId: string, rawRepo: unknown, key: string, fetchImpl: FetchLike = fetch): Promise<RepoKeyOutcome> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return { status: 'bad_repo' };
  // Only a fine-grained key can be held to this repository: a classic key would let a Brick reach everything its account can
  if (!isOneRepoKey(key)) return { status: 'not_one_repo_key' };
  const me = await gitHubRequest<{ login?: string }>(key, '/user', { maxBytes: GITHUB_WHO_MAX }, fetchImpl).catch(() => null);
  if (!me) return { status: 'unavailable' };
  // GitHub down or busy is no word about the key: only a plain no (401, 403) says it does not take it
  if (me.status >= 500 || me.rateLimited) return { status: 'unavailable' };
  if (!me.ok || typeof me.data.login !== 'string') return { status: 'refused' };
  const [owner, name] = repo.split('/');
  const there = await gitHubRequest<{ full_name?: string; permissions?: { push?: boolean } }>(key, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {}, fetchImpl).catch(() => null);
  if (!there) return { status: 'unavailable' };
  // GitHub's limit (a 403 can be one) says nothing about the key: try again in a while
  if (there.rateLimited) return { status: 'unavailable' };
  if (there.status === 404 || there.status === 403) return { status: 'not_this_repo' };
  // The repository was renamed or moved (GitHub's 301, never followed with a key on it): the person is asked for its current owner/name
  if (there.status === 301 || there.status === 302 || there.status === 307 || there.status === 308) return { status: 'moved' };
  if (!there.ok) return there.status >= 500 ? { status: 'unavailable' } : { status: 'refused' };
  if (there.data.permissions?.push !== true) return { status: 'read_only' };
  const kept = typeof there.data.full_name === 'string' && cleanRepo(there.data.full_name) ? there.data.full_name : repo;
  const keyCipher = encryptApiKey(key);
  const login = me.data.login.slice(0, 100);
  // The count and the save are one step under the connection's lock: saves at the same moment cannot pass the cap together
  const outcome = await prisma.$transaction(async (tx) => {
    // NO KEY UPDATE is enough: two saves still wait on each other, and other rows tied to the connection are not held up
    const held = await tx.$queryRaw<Array<{ one: number }>>`SELECT 1 AS one FROM "app_connections" WHERE "id" = ${connectionId} FOR NO KEY UPDATE`;
    // The connection went away (Disconnect) while GitHub was asked: nothing is kept
    if (held.length === 0) return 'gone' as const;
    const already = await tx.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId, repo: repoKeyOf(kept) } }, select: { id: true, login: true } });
    if (!already && (await tx.gitHubRepoKey.count({ where: { connectionId } })) >= MAX_REPO_KEYS) return 'too_many' as const;
    await tx.gitHubRepoKey.upsert({
      where: { connectionId_repo: { connectionId, repo: repoKeyOf(kept) } },
      create: { connectionId, repo: repoKeyOf(kept), keyCipher, login },
      update: { keyCipher, login },
    });
    // Another account now acts for this repository than a card asked about: what was approved for this App ends (lib/bot-actions.ts)
    const row = already ? null : await tx.appConnection.findUnique({ where: { id: connectionId }, select: { authConfig: true } });
    const before = already ? already.login : row ? readGitHubAuth(row)?.login : null;
    if (before?.toLowerCase() !== login.toLowerCase()) await endApprovalsForSignIn(tx, { connectionId });
    return 'saved' as const;
  }, BUSY_WAIT);
  if (outcome !== 'saved') return { status: outcome };
  return { status: 'saved', repo: kept, login: me.data.login };
}

/**
 * The token a call on `repo` runs with: the person's key for just this repository when they saved one, otherwise their sign-in (or
 * the key of their own that replaces it). `repoKey` says which, so a refusal of it is put on the key and not on the sign-in.
 */
/** `keyCipher`: the stored value the key was read from, so a refusal of it removes that very key and never one saved since. */
export type RepoTokenOutcome = (TokenOutcome & { repoKey?: boolean; keyCipher?: string }) | { status: 'key_unreadable' };

export async function tokenForRepo(connectionId: string, repo: unknown, fetchImpl: FetchLike = fetch, options: { renew?: boolean } = {}): Promise<RepoTokenOutcome> {
  const saved = await savedKey(connectionId, repo);
  if (saved.status === 'ok') return { status: 'ok', token: saved.key, login: null, repoKey: true, keyCipher: saved.cipher };
  // A key is saved but can't be read: nothing runs with the sign-in in its place (the person chose the key for this repository)
  if (saved.status === 'unreadable') return { status: 'key_unreadable' };
  return gitHubToken(connectionId, fetchImpl, options);
}

/**
 * What became of a key for one repository that GitHub turned away: forgotten (the next try uses the sign-in), or already replaced by a
 * newer key saved meanwhile (the next try uses that one).
 */
export type KeyCleanup = 'forgotten' | 'replaced' | 'unreadable';

/** GitHub refused a token outright (401): a key for one repository is forgotten, the sign-in is marked for a new sign-in. */
export async function tokenRefused(connectionId: string, repo: unknown, token: { token: string; repoKey?: boolean; keyCipher?: string }): Promise<KeyCleanup | null> {
  if (token.repoKey) return repoKeyRefused(connectionId, repo, token.token, token.keyCipher);
  await gitHubTokenRefused(connectionId, token.token);
  return null;
}

/** The words for a computer (git relay, pull request) after GitHub turned a saved key away, by what became of it. */
export function keyRefusedMessage(cleanup: KeyCleanup | null): string {
  if (cleanup === 'replaced') return 'GitHub no longer takes the key that was used for this repository, and the owner has saved a newer one since. Try again: the next try uses the newer key.';
  // The refused key was sent (so not "nothing was sent"); what is saved now can't be read
  if (cleanup === 'unreadable') {
    return 'GitHub no longer takes the key that was used for this repository, and Universe can no longer read the key saved for it now. The owner needs to save a new key for it, or remove it to use their GitHub sign-in (Apps, GitHub).';
  }
  return "GitHub no longer takes the key the owner saved for this repository, so Universe forgot it. Try again: the next try uses the owner's GitHub sign-in.";
}

/** The words for a computer when the key the owner saved for this repository can no longer be read by Universe. */
export const KEY_UNREADABLE_MESSAGE =
  "Universe can no longer read the key the owner saved for this repository, so nothing was sent to GitHub. The owner needs to save a new key for it, or remove it to use their GitHub sign-in (Apps, GitHub).";

/**
 * Forgets the key for a repository (with `keyCipher`, only while it is still that stored value). The repository goes back to the sign-in:
 * when that is not the account the key belonged to, what was approved for this App ends in the same step (lib/bot-actions.ts).
 */
async function forgetRepoKey(connectionId: string, repo: string, keyCipher?: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    // In turn with a save of a key (saveRepoKey holds the same row)
    await tx.$queryRaw`SELECT 1 AS one FROM "app_connections" WHERE "id" = ${connectionId} FOR NO KEY UPDATE`;
    const [key] = await tx.$queryRaw<{ login: string | null }[]>`SELECT "login" FROM "github_repo_keys" WHERE "connection_id" = ${connectionId} AND "repo" = ${repo}`;
    const gone = await tx.gitHubRepoKey.deleteMany({ where: { connectionId, repo, ...(keyCipher ? { keyCipher } : {}) } });
    if (gone.count === 0) return 0;
    const connection = await tx.appConnection.findUnique({ where: { id: connectionId }, select: { authConfig: true } });
    const signIn = connection ? readGitHubAuth(connection)?.login : null;
    // An account that is not known is taken as another one
    if (!key?.login || key.login.toLowerCase() !== signIn?.toLowerCase()) await endApprovalsForSignIn(tx, { connectionId });
    return gone.count;
  }, BUSY_WAIT);
}

/**
 * Remove: the key for this repository is forgotten (only GitHub can delete the key itself). With `keyId` (from the card) only that very
 * key is: a newer key saved meanwhile (another tab, the Apps page) is kept, and the answer is `changed`. Without it (the Apps page list,
 * which names the repository) whatever key is saved there goes.
 */
export async function dropRepoKey(connectionId: string, rawRepo: unknown, keyId?: string): Promise<'removed' | 'none' | 'changed'> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return 'none';
  if (keyId === undefined) {
    return (await forgetRepoKey(connectionId, repoKeyOf(repo))) > 0 ? 'removed' : 'none';
  }
  const row = await prisma.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId, repo: repoKeyOf(repo) } }, select: { keyCipher: true } });
  if (!row) return 'none';
  if (keyIdOf(row.keyCipher) !== keyId) return 'changed';
  // By the very stored value: a key saved between the read and the delete is kept
  if ((await forgetRepoKey(connectionId, repoKeyOf(repo), row.keyCipher)) > 0) return 'removed';
  // Nothing deleted: another Remove got there first (no key is left), or a newer key took its place (it stays)
  const left = await prisma.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId, repo: repoKeyOf(repo) } }, select: { id: true } });
  return left ? 'changed' : 'none';
}

/**
 * GitHub turned a key for one repository away outright (401): it is forgotten, only while it is still the key that was refused. The row is
 * deleted by the very stored value the refused key was read from, so a newer key saved between the read and the delete is never removed.
 */
export async function repoKeyRefused(connectionId: string, rawRepo: unknown, refusedKey: string, usedCipher?: string): Promise<KeyCleanup> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return 'forgotten';
  // The stored value the call read the key from: only that one goes. Read again here only when the caller did not say (the same key
  // saved again meanwhile gets a new stored value, and is kept)
  let cipher = usedCipher;
  if (!cipher) {
    const now = await savedKey(connectionId, repo);
    if (now.status === 'none') return 'forgotten';
    if (now.status === 'unreadable') return 'unreadable';
    if (now.key !== refusedKey) return 'replaced';
    cipher = now.cipher;
  }
  if ((await forgetRepoKey(connectionId, repoKeyOf(repo), cipher)) > 0) return 'forgotten';
  // Not there under that value: removed meanwhile, or another key took its place
  const after = await savedKey(connectionId, repo);
  return after.status === 'none' ? 'forgotten' : after.status === 'unreadable' ? 'unreadable' : 'replaced';
}

/* ------------------------------------------------------------------ the Brick's words */

/**
 * What the Brick reads after GitHub's no when the card is shown: plain words for the person, no settings path, no error code.
 * `changedNothing` is the tool's own word that nothing happened on GitHub: only then does the Brick say so and simply try the same again.
 * When an earlier step may have gone through (Commit files makes the files before GitHub refuses the branch), it checks GitHub first.
 */
export function accessWords(card: GitHubAccessCard, result: { changedNothing: boolean; unreadableKey?: boolean; forFork?: boolean } = { changedNothing: true }): string {
  const name = card.repo.split('/')[1];
  const tail = 'Universe shows the person a card with the way in, so do not name settings pages, GitHub errors or codes. Keep the work you were doing in this chat, and do not ask for it again.';
  const nothing = result.changedNothing ? 'Nothing was changed. ' : `Part of it may already have been done on GitHub (the tool's answer above says what). `;
  const again = (when: string) =>
    result.changedNothing ? `${when}, do the same again.` : `${when}, first look on GitHub at what is already there, then do only what is missing.`;
  switch (card.case) {
    case 'read_only':
      return `The person can read ${card.repo} but not change it, and only its maintainers can change that. ${nothing}Tell them in one short line that you can't change ${name} for them and that their changes are safe with you. Offer to put the changes in their own copy of ${name} (Make my own copy, github_fork_repo) and to open a pull request from it. ${tail}`;
    case 'key_refused':
      if (result.unreadableKey) {
        return `The person saved a key for ${card.repo}, and Universe can no longer read it, so nothing was sent to GitHub. Tell them in one short line that the key for ${name} has to be saved again, and that the card lets them make a new one, or remove it and use their GitHub sign-in. ${again('Once they say it is done')} ${tail}`;
      }
      return `It was tried with the key the person saved for ${card.repo}, and that key does not have the rights for it, or it ran out. ${nothing}Tell them in one short line that the key for ${name} can't do this, and that the card lets them make a new one, or remove it and use their GitHub sign-in. ${again('Once they say it is done')} ${tail}`;
    default:
      // Make my own copy always runs with the person's sign-in (a key saved for one repository never makes a copy), so a key is no way in here
      if (result.forFork) {
        return `Universe is not let into ${card.repo} yet, and making a copy of it needs that: Make my own copy always runs with the person's GitHub sign-in, never with a key saved for one repository. ${nothing}Tell them in one short line that you can't copy ${name} yet. ${card.yours ? 'It is their own account, so they can let Universe in themselves from the card.' : `The card lets them let Universe in, or ask the owners of ${card.account} if they are not one; do not suggest a key for it.`} ${again('When they say it is in (or the chat says so)')} ${tail}`;
      }
      return `Universe is not let into ${card.repo} yet${card.partly ? ` (it is in ${card.account}, but ${name} is not ticked)` : ''}. ${nothing}Tell them in one short line that you can't reach ${name} yet and that their changes are safe with you. ${card.yours ? 'It is their own account, so they can let Universe in themselves from the card.' : `The card lets them let Universe in, or ask the owners of ${card.account} if they are not one${card.accountType === 'Organization' ? '; it also offers a key for just this repository' : ' (that is another person\'s own account, so the card offers no key for it)'}.`} ${again('When they say it is in (or the chat says so)')} ${tail}`;
  }
}

/** Reads the person's GitHub to see whether a key of their own (not the sign-in) is what works, for the refusal's case. */
export async function connectionKind(connectionId: string): Promise<{ ownKey: boolean; login: string | null }> {
  const connection = await prisma.appConnection.findUnique({ where: { id: connectionId } });
  const auth = connection ? readGitHubAuth(connection) : null;
  return { ownKey: !!auth?.ownKey, login: auth?.login ?? null };
}
