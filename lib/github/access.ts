import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { gitHubRequest, type FetchLike } from '@/lib/github/api';
import { getGitHubApp, GITHUB_WEB, installUrl, type GitHubApp } from '@/lib/github/app';
import { GITHUB_CATALOG_KEY, gitHubToken, gitHubTokenRefused, isGitHubConnection, readGitHubAuth, waitingRequests, type TokenOutcome } from '@/lib/github/connection';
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

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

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
export type AccessState = 'in' | 'key' | 'waiting' | 'not_let_in' | 'read_only' | 'unknown';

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
}

/** The rights a Brick needs on one repository, as GitHub's new-token page takes them (least that does the Brick's GitHub work). */
const KEY_RIGHTS: Readonly<Record<string, 'read' | 'write'>> = { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'read', statuses: 'read' };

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

async function accountOf(token: string | null, owner: string, login: string | null, fetchImpl: FetchLike): Promise<Seen | null> {
  const answer = await gitHubRequest<AccountRow>(token, `/users/${encodeURIComponent(owner)}`, {}, fetchImpl).catch(() => null);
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

interface InstallationRow {
  id?: number;
  account?: { login?: string } | null;
  repository_selection?: 'all' | 'selected';
}

async function placeFor(token: string | null, repo: string, fetchImpl: FetchLike): Promise<Place | null> {
  if (!token) return null;
  const [owner] = repo.split('/');
  const listed = await gitHubRequest<{ installations?: InstallationRow[] }>(token, '/user/installations?per_page=100', {}, fetchImpl).catch(() => null);
  if (!listed?.ok) return null;
  const row = (listed.data.installations ?? []).find((one) => typeof one.id === 'number' && one.account?.login?.toLowerCase() === owner.toLowerCase());
  if (!row) return 'none';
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
  if (!seen) return unknown;
  const card = (kind: AccessCase, partly = false): AccessFinding => ({
    kind: 'card',
    card: { repo: `${seen.account}/${repo.split('/')[1]}`, account: seen.account, accountType: seen.accountType, case: kind, yours: seen.yours, partly },
  });
  const may = async (): Promise<AccessFinding> => {
    const answer = await canChange(input.token, repo, fetchImpl);
    return answer === false ? card('read_only') : answer === true ? { kind: 'reachable' } : unknown;
  };
  // A key for just this repository said no. A 403 is the key short of rights (GitHub answers a protected branch or a rule with other
  // codes); a 404 is the key not reaching the repository, unless the key reads it fine, when it is what was asked that is not there
  if (input.usedRepoKey) {
    if (input.status === 403) return card('key_refused');
    const answer = await canChange(input.token, repo, fetchImpl);
    return answer === null ? card('key_refused') : answer ? { kind: 'reachable' } : card('read_only');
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
  const login = token.status === 'ok' ? token.login : auth?.login ?? null;
  const seen = await accountOf(signIn, repo.split('/')[0], login, fetchImpl);
  if (!seen) return null;
  const hasKey = !!(await prisma.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId: connection.id, repo: repoKeyOf(repo) } }, select: { id: true } }));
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
  };
  if (auth?.ownKey) {
    const may = await canChange(signIn, repo, fetchImpl);
    return { ...base, partly: false, state: may === null ? 'unknown' : may ? 'in' : 'read_only' };
  }
  // Only the person's own sign-in is asked (their installations, then the repository): the App is never asked about a repository or
  // an account, so this tells no one about a repository they can't see
  const place = await placeFor(signIn, repo, fetchImpl);
  const sight = place === 'in' ? await seenBy(signIn, repo, fetchImpl) : null;
  if (sight === 'push') return { ...base, partly: false, state: 'in' };
  if (hasKey) return { ...base, partly: false, state: 'key' };
  if (sight === 'read') return { ...base, partly: false, state: 'read_only' };
  if (place === null || (place === 'in' && sight === null)) return { ...base, partly: false, state: 'unknown' };
  const partly = place === 'partly';
  // Their own requests to owners, read as the App: only requests this person made
  const waiting = await waitingRequests(app, auth?.githubId, [], fetchImpl);
  const asked = waiting.some((one) => one.account.toLowerCase() === seen.account.toLowerCase());
  return { ...base, partly, state: asked ? 'waiting' : 'not_let_in' };
}

/* ------------------------------------------------------------------ keys for one repository */

/** The key saved for this repository on this connection, or null. */
export async function repoKeyFor(connectionId: string, rawRepo: unknown): Promise<string | null> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return null;
  const row = await prisma.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId, repo: repoKeyOf(repo) } }, select: { keyCipher: true } });
  if (!row) return null;
  try {
    return decryptApiKey(row.keyCipher);
  } catch {
    return null;
  }
}

export type RepoKeyOutcome =
  | { status: 'saved'; repo: string; login: string }
  | { status: 'refused' | 'not_this_repo' | 'read_only' | 'unavailable' | 'bad_repo' | 'not_one_repo_key' | 'too_many' | 'gone' };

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
  const me = await gitHubRequest<{ login?: string }>(key, '/user', {}, fetchImpl).catch(() => null);
  if (!me) return { status: 'unavailable' };
  if (!me.ok || typeof me.data.login !== 'string') return { status: 'refused' };
  const [owner, name] = repo.split('/');
  const there = await gitHubRequest<{ full_name?: string; permissions?: { push?: boolean } }>(key, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {}, fetchImpl).catch(() => null);
  if (!there) return { status: 'unavailable' };
  if (there.status === 404 || there.status === 403) return { status: 'not_this_repo' };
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
    const already = await tx.gitHubRepoKey.findUnique({ where: { connectionId_repo: { connectionId, repo: repoKeyOf(kept) } }, select: { id: true } });
    if (!already && (await tx.gitHubRepoKey.count({ where: { connectionId } })) >= MAX_REPO_KEYS) return 'too_many' as const;
    await tx.gitHubRepoKey.upsert({
      where: { connectionId_repo: { connectionId, repo: repoKeyOf(kept) } },
      create: { connectionId, repo: repoKeyOf(kept), keyCipher, login },
      update: { keyCipher, login },
    });
    return 'saved' as const;
  });
  if (outcome !== 'saved') return { status: outcome };
  return { status: 'saved', repo: kept, login: me.data.login };
}

/**
 * The token a call on `repo` runs with: the person's key for just this repository when they saved one, otherwise their sign-in (or
 * the key of their own that replaces it). `repoKey` says which, so a refusal of it is put on the key and not on the sign-in.
 */
export async function tokenForRepo(connectionId: string, repo: unknown, fetchImpl: FetchLike = fetch): Promise<TokenOutcome & { repoKey?: boolean }> {
  const key = cleanRepo(repo) ? await repoKeyFor(connectionId, repo) : null;
  if (key) return { status: 'ok', token: key, login: null, repoKey: true };
  return gitHubToken(connectionId, fetchImpl);
}

/** GitHub refused a token outright (401): a key for one repository is forgotten, the sign-in is marked for a new sign-in. */
export async function tokenRefused(connectionId: string, repo: unknown, token: { token: string; repoKey?: boolean }): Promise<void> {
  if (token.repoKey) await repoKeyRefused(connectionId, repo, token.token);
  else await gitHubTokenRefused(connectionId, token.token);
}

/** Remove: the key for this repository is forgotten (only GitHub can delete the key itself). True when one was there. */
export async function dropRepoKey(connectionId: string, rawRepo: unknown): Promise<boolean> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return false;
  const gone = await prisma.gitHubRepoKey.deleteMany({ where: { connectionId, repo: repoKeyOf(repo) } });
  return gone.count > 0;
}

/** GitHub turned a key for one repository away outright (401): it is forgotten, only while it is still the key that was refused. */
export async function repoKeyRefused(connectionId: string, rawRepo: unknown, refusedKey: string): Promise<void> {
  const repo = cleanRepo(rawRepo);
  if (!repo) return;
  const now = await repoKeyFor(connectionId, repo);
  if (now === refusedKey) await prisma.gitHubRepoKey.deleteMany({ where: { connectionId, repo: repoKeyOf(repo) } });
}

/* ------------------------------------------------------------------ the Brick's words */

/** What the Brick reads after GitHub's no when the card is shown: plain words for the person, no settings path, no error code. */
export function accessWords(card: GitHubAccessCard): string {
  const name = card.repo.split('/')[1];
  const tail = 'Universe shows the person a card with the way in, so do not name settings pages, GitHub errors or codes. Keep the work you were doing in this chat, and do not ask for it again.';
  switch (card.case) {
    case 'read_only':
      return `The person can read ${card.repo} but not change it, and only its maintainers can change that. Nothing was changed. Tell them in one short line that you can't change ${name} for them and that their changes are safe with you. Offer to put the changes in their own copy of ${name} (Make my own copy, github_fork_repo) and to open a pull request from it. ${tail}`;
    case 'key_refused':
      return `It was tried with the key the person saved for ${card.repo}, and that key does not have the rights for it, or it ran out. Nothing was changed. Tell them in one short line that the key for ${name} can't do this, and that the card shows how to make a new one or let Universe in instead. Once they say it is done, try again. ${tail}`;
    default:
      return `Universe is not let into ${card.repo} yet${card.partly ? ` (it is in ${card.account}, but ${name} is not ticked)` : ''}. Nothing was changed. Tell them in one short line that you can't reach ${name} yet and that their changes are safe with you. ${card.yours ? 'It is their own account, so they can let Universe in themselves from the card.' : `The card lets them let Universe in, or ask the owners of ${card.account} if they are not one; it also offers a key for just this repository.`} When they say it is in (or the chat says so), do the same again. ${tail}`;
  }
}

/** Reads the person's GitHub to see whether a key of their own (not the sign-in) is what works, for the refusal's case. */
export async function connectionKind(connectionId: string): Promise<{ ownKey: boolean; login: string | null }> {
  const connection = await prisma.appConnection.findUnique({ where: { id: connectionId } });
  const auth = connection ? readGitHubAuth(connection) : null;
  return { ownKey: !!auth?.ownKey, login: auth?.login ?? null };
}
