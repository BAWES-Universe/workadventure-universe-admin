import { gitHubRequest, type FetchLike, type GitHubAnswer } from '@/lib/github/api';
import { PackObjects } from '@/lib/github/pack-commits';

/**
 * Whether a change would change a repository's GitHub Actions workflows (consensus 9 Dec 2026, "Change workflow files"): after the change,
 * a branch would point at a commit whose .github/workflows differs from what that branch has now (a new branch: from the default branch's
 * tip). A workflow can run with the repository's secrets, so this is its own choice, judged with the action's own (lib/github/actions.ts).
 *
 * Fail closed: the answer is `changes`, `same` or `unsure`, and `unsure` stops the change whenever Universe must be sure (any choice asks,
 * or a key is used). Every new commit is compared with each of its parents and each branch's old tip with its new one, from the commits and
 * trees the change itself carries (a push's pack) and, only for what GitHub already has, from GitHub's git trees. A list of changed files
 * that GitHub may cut short (compare, a commit's files) is never trusted alone; a pull request's own list is trusted only when complete.
 */

export type WorkflowVerdict = 'changes' | 'same' | 'unsure';

/** The words a Brick reads when a workflow change is stopped (consensus 9 Dec 2026: the only new words). */
export const WORKFLOW_WORDS = {
  off: (brick: string) => `Changing workflow files is off for ${brick} in GitHub. Nothing was changed.`,
  computer: "A computer can't ask you first, and this push changes a workflow. Nothing was pushed.",
  unsure: "Universe couldn't check whether this changes a workflow, so nothing was changed. Try a smaller change.",
  key: (repo: string, brick: string) => `Your key for ${repo} can't change workflow files. To let ${brick} do that, let Universe's GitHub App into ${repo}.`,
  /** The line the ask card adds. */
  cardLine: "This changes a GitHub Actions workflow. It can run with this repository's secrets.",
} as const;

/**
 * Whether a file path is in (or is) the workflows folder: `.github`, `.github/workflows` or anything under it. Compared without case, which
 * is stricter than GitHub (it reads `.github/workflows` exactly): a path that only differs in case is asked about too.
 */
export function pathTouchesWorkflows(path: string): boolean {
  const clean = path.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  return clean === '.github' || clean === '.github/workflows' || clean.startsWith('.github/workflows/');
}

/** GitHub turned the token itself away (401) while Universe looked: answered like any refused token, never as `unsure`. */
export class WorkflowReadRefused extends Error {
  constructor(readonly answer: GitHubAnswer) {
    super('GitHub turned the token away');
  }
}

/** A GET on the repository (`path` from the repository's own address on, `/git/trees/…`). */
export type RepoGet = <T = unknown>(path: string) => Promise<GitHubAnswer<T>>;

/** A RepoGet for one repository and token, straight to GitHub. */
export function repoGet(repo: string, token: string, fetchImpl: FetchLike = fetch): RepoGet {
  const [owner, name] = repo.split('/');
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  return (path) => gitHubRequest(token, `${base}${path}`, {}, fetchImpl);
}

const HEX40 = /^[0-9a-f]{40}$/;

interface TreeEntry {
  name: string;
  /** As git stores it: 40000 for a folder, 100644, 100755, 120000, 160000. */
  mode: string;
  id: string;
}

/** A git tree object's bytes, read as git reads it. Null when it is not well formed. */
function parseTree(data: Buffer): TreeEntry[] | null {
  const entries: TreeEntry[] = [];
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const nul = space < 0 ? -1 : data.indexOf(0, space);
    if (space < 0 || nul < 0 || nul + 21 > data.length) return null;
    entries.push({ mode: data.toString('ascii', at, space), name: data.toString('utf8', space + 1, nul), id: data.subarray(nul + 1, nul + 21).toString('hex') });
    at = nul + 21;
  }
  return entries;
}

/** A tree as GitHub lists it, turned back into git's bytes (so it can be proved to be that id, and be a pack delta's base). */
function treeBytes(entries: TreeEntry[]): Buffer {
  return Buffer.concat(entries.map((entry) => Buffer.concat([Buffer.from(`${entry.mode} ${entry.name}\0`, 'utf8'), Buffer.from(entry.id, 'hex')])));
}

const isFolder = (entry: TreeEntry) => entry.mode === '40000';
/** A plain file, as git writes its mode (a symlink is 120000, a submodule 160000). */
const FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755']);

/**
 * What a root tree holds as workflows, in one line that is the same exactly when the workflows are the same: each `workflows` entry (any
 * case) inside each `.github` folder (any case), by name, mode and id. A folder's id says all it holds, so nothing below is read. A root
 * `.github` that is a plain file holds no workflows, but is in the line by mode and id, so a folder turning into one (or back) is a change.
 * A root `.github` that is a symlink or a submodule points at something this can't read, so nothing can be sure (null). No workflows is
 * the empty line. Null when a tree on the way cannot be read.
 */
async function workflowsLine(root: TreeEntry[], tree: (id: string) => Promise<TreeEntry[] | null>): Promise<string | null> {
  const parts: string[] = [];
  for (const github of root.filter((entry) => entry.name.toLowerCase() === '.github')) {
    if (!isFolder(github)) {
      if (!FILE_MODES.has(github.mode)) return null;
      parts.push(`${github.name} ${github.mode} ${github.id}`);
      continue;
    }
    const inside = await tree(github.id);
    if (!inside) return null;
    for (const entry of inside) if (entry.name.toLowerCase() === 'workflows') parts.push(`${github.name}/${entry.name} ${entry.mode} ${entry.id}`);
  }
  return parts.sort().join('\n');
}

/** The most GitHub is asked while one change is checked: more, and the change is too big to be sure of. */
export const MAX_LOOKUPS = 40;
/** The most new commits one push may carry for its workflows to be checked. */
export const MAX_COMMITS = 2_000;

class TooMany extends Error {}

/**
 * Reads trees and commits for one check: from a pack first (what a push carries), else from GitHub (only what it already has), each read
 * once, and at most MAX_LOOKUPS asks of GitHub. A tree GitHub lists is given to the pack as a base too, so a thin pack's deltas on it can be
 * put together.
 */
class Reader {
  private lookups = 0;
  private readonly trees = new Map<string, TreeEntry[] | null>();
  private readonly roots = new Map<string, string | null>();

  constructor(
    private readonly get: RepoGet,
    private readonly pack: PackObjects | null = null,
    private readonly packCommits: Map<string, { tree: string; parents: string[] }> = new Map(),
  ) {}

  /** One read of GitHub for this check, counted with the rest (a refused token is thrown on). */
  read<T>(path: string): Promise<GitHubAnswer<T>> {
    return this.ask<T>(path);
  }

  private async ask<T>(path: string): Promise<GitHubAnswer<T>> {
    this.lookups += 1;
    if (this.lookups > MAX_LOOKUPS) throw new TooMany();
    const answer = await this.get<T>(path);
    if (answer.status === 401) throw new WorkflowReadRefused(answer);
    return answer;
  }

  private fromPack(id: string): TreeEntry[] | null | undefined {
    const object = this.pack?.get(id);
    if (!object) return undefined;
    return object.type === 'tree' ? parseTree(object.data) : null;
  }

  /** A tree as GitHub has it; also given to the pack when a delta waits on it. Null when GitHub can't list it whole. */
  private async fromGitHub(id: string): Promise<TreeEntry[] | null> {
    const answer = await this.ask<{ sha?: string; truncated?: boolean; tree?: { path?: string; mode?: string; sha?: string }[] }>(`/git/trees/${id}`);
    if (!answer.ok || answer.data.sha !== id || answer.data.truncated || !Array.isArray(answer.data.tree)) return null;
    const entries: TreeEntry[] = [];
    for (const item of answer.data.tree) {
      if (typeof item.path !== 'string' || typeof item.mode !== 'string' || typeof item.sha !== 'string' || !HEX40.test(item.sha)) return null;
      entries.push({ name: item.path, mode: item.mode.replace(/^0+(?=\d)/, ''), id: item.sha });
    }
    // A pack delta waiting on this tree is put together from it; giveBase takes it only when its bytes prove to be that id
    if (this.pack?.missingBases().includes(id)) this.pack.giveBase(id, { type: 'tree', data: treeBytes(entries) });
    return entries;
  }

  async tree(id: string): Promise<TreeEntry[] | null> {
    if (this.trees.has(id)) return this.trees.get(id) ?? null;
    let entries = this.fromPack(id);
    if (entries === undefined) {
      entries = await this.fromGitHub(id);
      // A tree the push made, stored as a delta of a tree GitHub has (a thin pack): the bases it may stand on are read from GitHub, each
      // once, until it can be put together (the bases are most often the trees just read for its parent, given as they were read)
      if (!entries && this.pack) {
        for (const base of this.pack.missingBases()) {
          if (this.pack.get(id)) break;
          if (!this.trees.has(base)) this.trees.set(base, await this.fromGitHub(base));
        }
        const after = this.fromPack(id);
        entries = after === undefined ? null : after;
      }
    }
    this.trees.set(id, entries);
    return entries;
  }

  /** The root tree of a commit: from the pack, else GitHub's. */
  async rootOf(commit: string): Promise<string | null> {
    const own = this.packCommits.get(commit);
    if (own) return own.tree;
    if (this.roots.has(commit)) return this.roots.get(commit) ?? null;
    const answer = await this.ask<{ sha?: string; tree?: { sha?: string } }>(`/git/commits/${commit}`);
    const root = answer.ok && answer.data.sha === commit && typeof answer.data.tree?.sha === 'string' && HEX40.test(answer.data.tree.sha) ? answer.data.tree.sha : null;
    this.roots.set(commit, root);
    return root;
  }

  async lineOfTree(root: string): Promise<string | null> {
    const entries = await this.tree(root);
    return entries ? workflowsLine(entries, (id) => this.tree(id)) : null;
  }

  /** Whether two commits hold the same workflows. */
  async compare(a: string, b: string): Promise<WorkflowVerdict> {
    if (a === b) return 'same';
    const [rootA, rootB] = [await this.rootOf(a), await this.rootOf(b)];
    if (!rootA || !rootB) return 'unsure';
    if (rootA === rootB) return 'same';
    const [lineA, lineB] = [await this.lineOfTree(rootA), await this.lineOfTree(rootB)];
    if (lineA === null || lineB === null) return 'unsure';
    return lineA === lineB ? 'same' : 'changes';
  }
}

/** Runs a check, turning "asked GitHub too often" into `unsure`. A refused token is thrown on. */
async function bounded(check: () => Promise<WorkflowVerdict>): Promise<WorkflowVerdict> {
  try {
    return await check();
  } catch (error) {
    if (error instanceof TooMany) return 'unsure';
    throw error;
  }
}

/** Commit files: Orbit makes one commit on the branch's tip (or the default branch's, for a new branch) that writes exactly these paths. */
export function writeFilesVerdict(paths: readonly string[]): WorkflowVerdict {
  return paths.some(pathTouchesWorkflows) ? 'changes' : 'same';
}

/** Make a branch at `from` (a commit): compared with the default branch's tip. */
export function newBranchVerdict(get: RepoGet, from: string, defaultTip: string): Promise<WorkflowVerdict> {
  return bounded(() => new Reader(get).compare(defaultTip, from));
}

/**
 * Merge a pull request: what the merge brings onto the base branch is judged on GitHub's own test merge of the pull request (its
 * `merge_commit_sha`): a commit whose first parent is the base it merged onto and whose second parent is the head. Its workflows are
 * compared with its first parent's, tree to tree, as a push is. That is exactly what merging changes on the base, also when the head
 * merges older base commits in (where "a merge base" can be one of several and hide a revert). It counts only when its second parent is the
 * head read here (the head the merge pins: GitHub refuses the merge if the head moved), and its first parent is the base branch's tip as
 * read now. Anything else (no test merge yet, a conflict, a base that moved since GitHub made it, a commit that can't be read) is unsure.
 */
export async function mergeVerdict(get: RepoGet, number: number): Promise<{ verdict: WorkflowVerdict; head: string | null }> {
  const reader = new Reader(get);
  let head: string | null = null;
  const verdict = await bounded(async () => {
    const pr = await reader.read<{ head?: { sha?: string }; base?: { ref?: string }; merge_commit_sha?: string | null }>(`/pulls/${number}`);
    head = pr.ok && typeof pr.data.head?.sha === 'string' && HEX40.test(pr.data.head.sha) ? pr.data.head.sha : null;
    const baseRef = pr.ok && typeof pr.data.base?.ref === 'string' && pr.data.base.ref ? pr.data.base.ref : null;
    const merged = pr.ok && typeof pr.data.merge_commit_sha === 'string' && HEX40.test(pr.data.merge_commit_sha) ? pr.data.merge_commit_sha : null;
    if (!head || !baseRef || !merged) return 'unsure';
    const commit = await reader.read<{ sha?: string; parents?: { sha?: string }[] }>(`/git/commits/${merged}`);
    const parents = commit.ok && commit.data.sha === merged && Array.isArray(commit.data.parents) ? commit.data.parents.map((parent) => parent?.sha) : [];
    if (parents.length !== 2 || parents[1] !== head || typeof parents[0] !== 'string' || !HEX40.test(parents[0])) return 'unsure';
    // The base branch as it is now: a test merge made on an older tip is not what merging would do now
    const tip = await reader.read<{ object?: { sha?: string } }>(`/git/ref/heads/${baseRef.split('/').map(encodeURIComponent).join('/')}`);
    if (!tip.ok || tip.data.object?.sha !== parents[0]) return 'unsure';
    return reader.compare(parents[0], merged);
  });
  return { verdict, head };
}

export interface PushedRef {
  oldId: string;
  newId: string;
}

const ZERO = /^0{40}$/;

/**
 * A push (the relay): every new commit the pack carries, reached from a new tip, against each of its parents, and each branch's old tip
 * (a new branch: the default branch's tip) against its new tip. `pack` is the pack's bytes, null when it could not be had (too big): unsure.
 */
export async function pushVerdict(get: RepoGet, updates: readonly PushedRef[], pack: Buffer | null, defaultTip: () => Promise<string | null>): Promise<WorkflowVerdict> {
  if (!pack) return 'unsure';
  const objects = PackObjects.read(pack);
  if (!objects) return 'unsure';
  const commits = objects.commits();
  const reader = new Reader(get, objects, commits);
  return bounded(async () => {
    let sure = true;
    const seen = new Set<string>();
    const queue = updates.map((update) => update.newId);
    while (queue.length > 0) {
      const id = queue.pop() as string;
      if (seen.has(id)) continue;
      seen.add(id);
      const commit = commits.get(id);
      // Not carried by the push: a commit GitHub has already (its tip is compared below), or one the pack could not put together
      if (!commit) continue;
      if (seen.size > MAX_COMMITS) return 'unsure';
      for (const parent of commit.parents) {
        const verdict = await reader.compare(parent, id);
        if (verdict === 'changes') return 'changes';
        if (verdict === 'unsure') sure = false;
        queue.push(parent);
      }
      // A first commit (no parent) holding workflows is a change
      if (commit.parents.length === 0) {
        const line = await reader.lineOfTree(commit.tree);
        if (line === null) sure = false;
        else if (line !== '') return 'changes';
      }
    }
    for (const update of updates) {
      // A deleted branch: the git relay refuses every delete before this is read (git-relay.ts refusedPush), so none reaches here. Were one
      // to, it is not judged as a change of workflow files: it is simply not sure, and nothing goes
      if (!HEX40.test(update.newId) || ZERO.test(update.newId)) return 'unsure';
      const from = ZERO.test(update.oldId) ? await defaultTip() : update.oldId;
      // A new branch in a repository with no default branch yet: compared with nothing, so any workflow is a change
      if (from === null) {
        const root = await reader.rootOf(update.newId);
        const line = root ? await reader.lineOfTree(root) : null;
        if (line === null) sure = false;
        else if (line !== '') return 'changes';
        continue;
      }
      const verdict = await reader.compare(from, update.newId);
      if (verdict === 'changes') return 'changes';
      if (verdict === 'unsure') sure = false;
    }
    return sure ? 'same' : 'unsure';
  });
}
