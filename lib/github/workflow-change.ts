import { gitHubRequest, type FetchLike, type GitHubAnswer } from '@/lib/github/api';
import { PackObjects } from '@/lib/github/pack-commits';

/**
 * Whether a change would change a repository's GitHub Actions workflows (consensus 9 Dec 2026, "Change workflow files"): after the change,
 * a branch would point at a commit whose .github/workflows differs from what that branch has now (a new branch: from the default branch's
 * tip). A workflow can run with the repository's secrets, so this is its own choice, judged with the action's own (lib/github/actions.ts).
 *
 * Fail closed: the answer is `changes`, `same` or `unsure`, and `unsure` stops the change whenever Universe must be sure (any choice asks,
 * or a key is used). Everything is judged on git trees, never on a list of changed files (GitHub may cut those short): a push compares every
 * new commit with each of its parents and each branch's old tip with its new one, from the commits and trees the push carries (its pack)
 * and, only for what GitHub already has, from GitHub's git trees. A merge is judged on GitHub's own test merge, compared with its first
 * parent (the base), and the pull request's own side (its head against its merge base) must not change workflows either (mergeVerdict).
 */

export type WorkflowVerdict = 'changes' | 'same' | 'unsure';

/** The words a Brick reads when a workflow change is stopped (consensus 9 Dec 2026: the only new words). */
export const WORKFLOW_WORDS = {
  off: (brick: string) => `Changing workflow files is off for ${brick} in GitHub. Nothing was changed.`,
  computer: "A computer can't ask you first, and this push changes a workflow. Nothing was pushed.",
  unsure: "Universe couldn't check whether this changes a workflow, so nothing was changed. Try a smaller change.",
  /** A merge whose test merge GitHub hasn't made (yet) for this head and the base as it is now. */
  preparing: 'GitHub is still preparing this merge, so nothing was changed. Try again in a moment.',
  /** The branch a change is judged against moved after it was checked (the base of a merge, the default branch for a new branch). */
  moved: 'The branch this goes onto changed while Universe checked it, so nothing was changed. Try again.',
  /** A pull request GitHub says can't be merged as it is. */
  conflict: "GitHub can't merge this pull request as it is (it has conflicts), so nothing was changed.",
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

/**
 * GitHub said no to reading the pull request itself (403 or 404, or its rate limit) while Universe looked: answered as the tool's own
 * refusal (so a way in gets its card, and a rate limit its own words), never as `unsure`.
 */
export class WorkflowReadDenied extends Error {
  constructor(readonly answer: GitHubAnswer) {
    super('GitHub said no to the read');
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
async function workflowsLine(root: TreeEntry[], workflowsIn: (id: string) => Promise<TreeEntry[] | null>): Promise<string | null> {
  const parts: string[] = [];
  for (const github of root.filter((entry) => entry.name.toLowerCase() === '.github')) {
    if (!isFolder(github)) {
      if (!FILE_MODES.has(github.mode)) return null;
      parts.push(`${github.name} ${github.mode} ${github.id}`);
      continue;
    }
    const inside = await workflowsIn(github.id);
    if (!inside) return null;
    // The root folder's own name goes in each line (from this root), so a name that changes only in case is still a change
    for (const entry of inside) parts.push(`${github.name}/${entry.name} ${entry.mode} ${entry.id}`);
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
  /** The `workflows` entries of each `.github` folder read, by the folder's id: many roots share one `.github`, filtered once. */
  private readonly workflows = new Map<string, TreeEntry[] | null>();
  /** Set for a merge: GitHub's rate limit on any of its reads gets the tool's own words (WorkflowReadDenied), not "still preparing". */
  rateLimitIsDenied = false;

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
    if (this.rateLimitIsDenied && answer.rateLimited) throw new WorkflowReadDenied(answer);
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
    if (this.trees.has(id)) {
      const cached = this.trees.get(id) ?? null;
      if (cached) return cached;
      // A miss kept from earlier (GitHub did not have it) is looked for in the pack once more: a tree the push made as a delta of another
      // base is put together only when that base is given, which may come after the miss. GitHub is not asked again
      const rebuilt = this.fromPack(id);
      if (rebuilt) this.trees.set(id, rebuilt);
      return rebuilt ?? null;
    }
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
    return (await this.commitOf(commit))?.tree ?? null;
  }

  /** A commit as GitHub has it (its root tree, kept for rootOf, and its parents), or null when it can't be read. */
  async commitOf(commit: string): Promise<{ tree: string; parents: string[] } | null> {
    const answer = await this.ask<{ sha?: string; tree?: { sha?: string }; parents?: { sha?: string }[] }>(`/git/commits/${commit}`);
    const root = answer.ok && answer.data.sha === commit && typeof answer.data.tree?.sha === 'string' && HEX40.test(answer.data.tree.sha) ? answer.data.tree.sha : null;
    this.roots.set(commit, root);
    if (!root) return null;
    const parents = Array.isArray(answer.data.parents) ? answer.data.parents.map((parent) => parent?.sha) : [];
    return parents.every((sha): sha is string => typeof sha === 'string' && HEX40.test(sha)) ? { tree: root, parents } : null;
  }

  /** The `workflows` entries (any case) of a `.github` folder, filtered once for each folder id. */
  private async workflowsIn(id: string): Promise<TreeEntry[] | null> {
    const kept = this.workflows.get(id);
    if (kept) return kept;
    const inside = await this.tree(id);
    const found = inside ? inside.filter((entry) => entry.name.toLowerCase() === 'workflows') : null;
    // Only a folder that was read is kept: one that could not be read yet may be put together later (tree() above)
    if (found) this.workflows.set(id, found);
    return found;
  }

  /** The workflows line of each root tree already worked out (by the root's id): a root that many commits share is scanned once. */
  private readonly lines = new Map<string, string>();

  async lineOfTree(root: string): Promise<string | null> {
    const known = this.lines.get(root);
    if (known !== undefined) return known;
    const entries = await this.tree(root);
    const line = entries ? await workflowsLine(entries, (id) => this.workflowsIn(id)) : null;
    // Only a line that was worked out is kept: a tree that could not be read yet may be put together later (a thin pack's base)
    if (line !== null) this.lines.set(root, line);
    return line;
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

/** Waits between reads of a pull request whose test merge GitHub is still making (a few seconds in all; each read counts as a lookup). */
export const MERGE_WAITS_MS = [1_000, 2_000] as const;

/** Why a merge could not be judged, when it is not the change itself: GitHub still making the test merge, or a conflict. */
export type MergeUnsure = 'preparing' | 'conflict';

let mergeWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Tests only: how a wait between reads of a pull request is spent. */
export function setMergeWaitForTests(wait: ((ms: number) => Promise<void>) | null): void {
  mergeWait = wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** The base a merge was judged on: the branch GitHub will move, and its tip as read. Merging checks it again right before (tools.ts). */
export interface MergeBase {
  ref: string;
  tip: string;
}

/**
 * Merge a pull request: what the merge brings onto the base branch is judged on GitHub's own test merge of the pull request (its
 * `merge_commit_sha`): a commit whose first parent is the base it merged onto and whose second parent is the head. Its workflows are
 * compared with its first parent's, tree to tree, as a push is. That is exactly what merging changes on the base, also when the head
 * merges older base commits in (where "a merge base" can be one of several and hide a revert). It counts only when its second parent is the
 * head read here (the head the merge pins: GitHub refuses the merge if the head moved), and its first parent is the base branch's tip as
 * read now. GitHub makes the test merge in the background: while it has none for this head and tip, the pull request is read again after
 * a short wait (MERGE_WAITS_MS), then `preparing`; a pull request GitHub says can't merge is `conflict`. A commit that can't be read is
 * plain unsure.
 *
 * GitHub's merge pins the head but not the base, so `same` also needs the pull request's own side not to change workflows: the head against
 * its merge base with that tip. Then a base that changes before the merge (a revert of a workflow it held when checked, say) gets no
 * workflow change of the pull request's from it. The base read here goes with the verdict, and merging reads it once more first; a base
 * that moved stops the merge. Not covered (the REST merge can't pin the base): a base that merges a workflow-changing commit from the
 * head's own history in the moments between that last read and the merge call.
 * A refused read of the pull request itself is the tool's own refusal (WorkflowReadDenied).
 */
export async function mergeVerdict(
  get: RepoGet,
  number: number,
  wait: (ms: number) => Promise<void> = mergeWait,
): Promise<{ verdict: WorkflowVerdict; head: string | null; base?: MergeBase; why?: MergeUnsure }> {
  const reader = new Reader(get);
  // A rate limit on any read of the merge (the base, the test merge, its trees) is GitHub's limit, said as such: never "still preparing"
  reader.rateLimitIsDenied = true;
  let head: string | null = null;
  let base: MergeBase | undefined;
  let why: MergeUnsure | undefined;
  const verdict = await bounded(async () => {
    for (let attempt = 0; ; attempt += 1) {
      const pr = await reader.read<{ head?: { sha?: string }; base?: { ref?: string }; merge_commit_sha?: string | null; mergeable?: boolean | null }>(`/pulls/${number}`);
      if (pr.status === 403 || pr.status === 404 || pr.rateLimited) throw new WorkflowReadDenied(pr);
      head = pr.ok && typeof pr.data.head?.sha === 'string' && HEX40.test(pr.data.head.sha) ? pr.data.head.sha : null;
      const baseRef = pr.ok && typeof pr.data.base?.ref === 'string' && pr.data.base.ref ? pr.data.base.ref : null;
      if (!head || !baseRef) return 'unsure';
      if (pr.data.mergeable === false) {
        why = 'conflict';
        return 'unsure';
      }
      const merged = typeof pr.data.merge_commit_sha === 'string' && HEX40.test(pr.data.merge_commit_sha) ? pr.data.merge_commit_sha : null;
      const commit = merged ? await reader.commitOf(merged) : null;
      if (merged && !commit) return 'unsure';
      // The base branch as it is now: a test merge made on an older tip is not what merging would do now
      const tip = commit ? await reader.read<{ object?: { sha?: string } }>(`/git/ref/heads/${baseRef.split('/').map(encodeURIComponent).join('/')}`) : null;
      const ready = !!commit && pr.data.mergeable === true && commit.parents.length === 2 && commit.parents[1] === head && !!tip?.ok && tip.data.object?.sha === commit.parents[0];
      if (ready && merged && commit) {
        base = { ref: baseRef, tip: commit.parents[0] };
        const onBase = await reader.compare(commit.parents[0], merged);
        if (onBase !== 'same') return onBase;
        // The pull request's own side, so a base that changes before the merge gets no workflow change of the pull request's
        const sides = await reader.read<{ merge_base_commit?: { sha?: string } }>(`/compare/${commit.parents[0]}...${head}?per_page=1`);
        const mergeBase = sides.ok && typeof sides.data.merge_base_commit?.sha === 'string' && HEX40.test(sides.data.merge_base_commit.sha) ? sides.data.merge_base_commit.sha : null;
        return mergeBase ? reader.compare(mergeBase, head) : 'unsure';
      }
      if (attempt >= MERGE_WAITS_MS.length) {
        why = 'preparing';
        return 'unsure';
      }
      await wait(MERGE_WAITS_MS[attempt]);
    }
  });
  return { verdict, head, ...(base ? { base } : {}), ...(verdict === 'unsure' && why ? { why } : {}) };
}

export interface PushedRef {
  oldId: string;
  newId: string;
}

const ZERO = /^0{40}$/;

/**
 * A push (the relay): every new commit the pack carries, reached from a new tip, against each of its parents, and each branch's old tip
 * (a new branch: the default branch's tip) against its new tip. `pack` is the pack's bytes, null when it could not be had (too big): unsure.
 * The default branch's tip is read once for the whole push: every new branch is compared with the same tip (the one the relay checks
 * again right before the push goes), never one tip for one branch and a later tip for the next.
 */
export async function pushVerdict(get: RepoGet, updates: readonly PushedRef[], pack: Buffer | null, defaultTip: () => Promise<string | null>): Promise<WorkflowVerdict> {
  if (!pack) return 'unsure';
  let tipRead: Promise<string | null> | undefined;
  const baseline = () => (tipRead ??= defaultTip());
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
      const from = ZERO.test(update.oldId) ? await baseline() : update.oldId;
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
    // A thin pack whose bases could not all be put together within its budget leaves trees unread: what was compared is then not the whole
    // push, so it is not sure
    return sure && !objects.over ? 'same' : 'unsure';
  });
}
