import { gitHubMessage, gitHubRequest, type FetchLike, type GitHubAnswer } from '@/lib/github/api';
import { mergeVerdict, newBranchVerdict, WORKFLOW_WORDS, WorkflowReadDenied, WorkflowReadRefused, writeFilesVerdict, type MergeBase, type MergeUnsure, type RepoGet, type WorkflowVerdict } from '@/lib/github/workflow-change';

/**
 * What a Brick can do on GitHub (game #2041), always as its owner with the owner's own sign-in. Served by Orbit as an app link
 * (POST /api/ready-made/link), so the token never leaves Orbit. There is no tool that deletes a repository, a branch or a tag.
 *
 * Each tool says whether it only looks (readOnlyHint) or changes something. Universe sorts each under one of the Brick's four headings
 * itself (lib/github/actions.ts), and the person picks Right away, Asks first or Off per heading and per tool, like any App's actions.
 */

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { title: string; readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
}

const REPO = { type: 'string', description: 'The repository as owner/name, for example BAWES-Universe/workadventure-universe' };
const NUMBER = { type: 'integer', minimum: 1 };

const look = (name: string, title: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { title, readOnlyHint: true, openWorldHint: true },
});

const make = (name: string, title: string, description: string, properties: Record<string, unknown>, required: string[]): ToolDefinition => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { title, readOnlyHint: false, openWorldHint: true },
});

const change = (name: string, title: string, description: string, properties: Record<string, unknown>, required: string[], destructive = false): ToolDefinition => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { title, readOnlyHint: false, destructiveHint: destructive, openWorldHint: true },
});

export const GITHUB_TOOLS: ToolDefinition[] = [
  look('github_whoami', 'Who am I on GitHub', 'The GitHub account this Brick works as (its owner).', {}),
  look('github_list_repos', 'List repositories', 'Repositories this Brick can work on, most recently changed first.', { query: { type: 'string', description: 'Only names containing this' } }),
  look('github_get_repo', 'Read a repository', 'A repository: its default branch, whether it is private, and its description.', { repo: REPO }, ['repo']),
  look('github_list_branches', 'List branches', 'The branches of a repository.', { repo: REPO }, ['repo']),
  look('github_read_file', 'Read a file', 'A file of a repository (or the list of a folder), at a branch, tag or commit.', { repo: REPO, path: { type: 'string' }, ref: { type: 'string', description: 'Branch, tag or commit; the default branch when left out' } }, ['repo', 'path']),
  look('github_list_pull_requests', 'List pull requests', 'Pull requests of a repository.', { repo: REPO, state: { type: 'string', enum: ['open', 'closed', 'all'] } }, ['repo']),
  look('github_get_pull_request', 'Read a pull request', 'One pull request: its text, branches, whether it can be merged, and the files it changes.', { repo: REPO, number: NUMBER }, ['repo', 'number']),
  look('github_list_issues', 'List issues', 'Issues of a repository (not pull requests).', { repo: REPO, state: { type: 'string', enum: ['open', 'closed', 'all'] }, labels: { type: 'string', description: 'Comma-separated label names' } }, ['repo']),
  look('github_get_issue', 'Read an issue', 'One issue or pull request conversation, with its latest comments.', { repo: REPO, number: NUMBER }, ['repo', 'number']),
  look('github_ci_status', 'Read checks', 'The checks of a branch, pull request head or commit: each job, its result and its id (for its log).', { repo: REPO, ref: { type: 'string', description: 'Branch, tag or commit' } }, ['repo', 'ref']),
  look('github_list_ci_runs', 'List workflow runs', 'Recent workflow runs of a repository, with their ids (for running them again).', { repo: REPO, branch: { type: 'string' } }, ['repo']),
  look('github_ci_job_log', 'Read a check log', 'The end of one check’s log (the job id comes from Read checks).', { repo: REPO, job_id: NUMBER }, ['repo', 'job_id']),
  make('github_create_repo', 'Make a repository', 'A new repository in the owner’s account, or in an organization where Universe’s GitHub app works.', { name: { type: 'string' }, owner: { type: 'string', description: 'An organization; the owner’s own account when left out' }, private: { type: 'boolean' }, description: { type: 'string' } }, ['name']),
  make(
    'github_fork_repo',
    'Make my own copy',
    'A copy (fork) of a repository in the owner’s own account, to change and open a pull request from when they may only read the original. The copy is ready a few seconds later.',
    { repo: REPO, name: { type: 'string', description: 'A name for the copy; the original’s name when left out' } },
    ['repo'],
  ),
  make('github_create_branch', 'Make a branch', 'A new branch, from another branch or commit (the default branch when left out).', { repo: REPO, branch: { type: 'string' }, from: { type: 'string' } }, ['repo', 'branch']),
  make('github_write_files', 'Commit files', 'One commit on a branch that writes (or deletes) files. Makes the branch from the default branch when it does not exist yet.', {
    repo: REPO,
    branch: { type: 'string' },
    message: { type: 'string' },
    files: {
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string', description: 'The whole new text of the file' },
          delete: { type: 'boolean' },
          executable: { type: 'boolean', description: 'A new script that runs. A file that is already executable stays so without it' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  }, ['repo', 'branch', 'message', 'files']),
  make('github_create_pull_request', 'Open a pull request', 'A pull request from a branch.', { repo: REPO, head: { type: 'string', description: 'The branch with the changes' }, base: { type: 'string', description: 'Where it goes; the default branch when left out' }, title: { type: 'string' }, body: { type: 'string' }, draft: { type: 'boolean' } }, ['repo', 'head', 'title']),
  make('github_create_issue', 'Open an issue', 'A new issue.', { repo: REPO, title: { type: 'string' }, body: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } } }, ['repo', 'title']),
  make('github_comment', 'Comment', 'A comment on an issue or pull request.', { repo: REPO, number: NUMBER, body: { type: 'string' } }, ['repo', 'number', 'body']),
  change('github_merge_pull_request', 'Merge a pull request', 'Merges a pull request.', { repo: REPO, number: NUMBER, method: { type: 'string', enum: ['merge', 'squash', 'rebase'] } }, ['repo', 'number']),
  change('github_update_issue', 'Change an issue', 'Changes an issue or pull request: its title, text, labels, or open or closed.', { repo: REPO, number: NUMBER, title: { type: 'string' }, body: { type: 'string' }, state: { type: 'string', enum: ['open', 'closed'] }, labels: { type: 'array', items: { type: 'string' } } }, ['repo', 'number'], true),
  change('github_rerun_ci', 'Run checks again', 'Runs a workflow run again (only its failed jobs, unless all is asked). A run that was started by hand, like a deploy, is run again with Run a workflow instead.', { repo: REPO, run_id: NUMBER, all: { type: 'boolean' } }, ['repo', 'run_id']),
  change(
    'github_run_workflow',
    'Run a workflow',
    'Starts a workflow that is started by hand, like a deploy (its file must allow workflow_dispatch). Read a file on .github/workflows lists the workflow files. List workflow runs shows the run a few seconds later.',
    {
      repo: REPO,
      workflow: { type: 'string', description: 'The workflow file name in .github/workflows (for example deploy.yml), or its id' },
      branch: { type: 'string', description: 'The branch or tag it runs on; the default branch when left out' },
      // A list of plain name and value pairs, not a map: every model provider takes this shape (some refuse maps and mixed types)
      inputs: {
        type: 'array',
        description: 'The workflow’s inputs, when it has some: each with its name and its value as text (true, false and numbers written as text)',
        items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } }, required: ['name', 'value'] },
      },
    },
    ['repo', 'workflow'],
  ),
];

const NAMES = new Set(GITHUB_TOOLS.map((tool) => tool.name));
export const isGitHubTool = (name: string) => NAMES.has(name);

/** Tools whose own definition works on one repository (its `repo` argument). Make my own copy is not one: the copy lands in the
 * account of the token that makes it, so it always runs with the person's own sign-in. */
const ON_ONE_REPO = new Set(
  GITHUB_TOOLS.filter((tool) => tool.name !== 'github_fork_repo' && 'repo' in ((tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {})).map((tool) => tool.name),
);

/**
 * The repository a call works on, when its tool takes one: only then may a key saved for one repository run it. An extra `repo` on a
 * tool that takes none (Who am I, List my repositories, Make a repository) is ignored, so no saved key is ever used for a call that is
 * not about its repository.
 */
/** Whether a tool works on one repository (so a key saved for that repository can run it). */
export const takesOneRepo = (name: string): boolean => ON_ONE_REPO.has(name);

export function repoOfCall(name: string, args: Record<string, unknown>): unknown {
  return ON_ONE_REPO.has(name) ? args.repo : undefined;
}

/** The most text a tool hands back: a long file or log is cut, and says so. */
const MAX_TEXT = 60_000;
const LOG_TAIL = 30_000;

export interface ToolResult {
  text: string;
  isError: boolean;
  /** GitHub did not confirm the whole result. A partial read can still contain useful data. */
  unconfirmed?: true;
  /** GitHub refused the token itself: the person must sign in again. */
  unauthorized?: boolean;
  /**
   * Certain that nothing changed on GitHub: no change was sent (a read, answered or not), or GitHub turned down every change it was
   * sent. This tells the person whether a fresh request is safe. A read can still be unconfirmed, and its call ID stays used.
   */
  changedNothing?: boolean;
  /** GitHub refused the call on the repository (403, or 404 that may be one): Universe looks at why, for the person's card. */
  denied?: 403 | 404;
}

class ToolError extends Error {
  constructor(
    message: string,
    /** GitHub refused the token itself, found by a step inside a tool: kept so the person is still asked to sign in again. */
    readonly unauthorized = false,
    /** GitHub refused a step on the repository (403 or 404): kept so Universe can look at why. */
    readonly denied?: 403 | 404,
  ) {
    super(message);
  }
}

/** Stops the tool with GitHub's refusal, keeping whether it was the sign-in itself that GitHub turned down. */
function refused(answer: GitHubAnswer, what: string): never {
  const result = refusal(answer, what);
  throw new ToolError(result.text, result.unauthorized === true, result.denied);
}

/** A list of label names: every entry must be text (an empty list is allowed and clears them). Undefined when not given. */
function labelList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((label) => typeof label !== 'string')) throw new ToolError('labels must be a list of label names.');
  return value as string[];
}

/** owner/name; a name of only . or .. would step out of /repos once the address is read (GitHub allows neither). */
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

function repoPath(value: unknown): string {
  if (typeof value !== 'string' || !REPO_RE.test(value.trim())) throw new ToolError('Give the repository as owner/name.');
  const [owner, name] = value.trim().split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function text(value: unknown, field: string, required = true): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new ToolError(`${field} is needed.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolError(`${field} must be text.`);
  return value;
}

function whole(value: unknown, field: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new ToolError(`${field} must be a whole number.`);
  return n;
}

/** A workflow as it goes in a path: its file name in .github/workflows (deploy.yml), or its id. */
function workflowPath(value: unknown): string {
  const workflow = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim().replace(/^\.github\/workflows\//, '') : '';
  if (/^[1-9][0-9]{0,18}$/.test(workflow) || /^[A-Za-z0-9._-]{1,200}\.ya?ml$/.test(workflow)) return encodeURIComponent(workflow);
  throw new ToolError('Give the workflow as its file name in .github/workflows (for example deploy.yml) or its id.');
}

/** A workflow's inputs: names to text, numbers or true/false (sent as text, which is what GitHub takes). Undefined when not given. */
function workflowInputs(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') throw new ToolError('inputs must be a list of the workflow’s inputs, each with its name and value.');
  // The list the tool asks for; inputs by name are taken too
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((entry, index) => {
        const pair = entry as { name?: unknown; value?: unknown } | null;
        if (!pair || typeof pair !== 'object' || typeof pair.name !== 'string' || !pair.name) throw new ToolError(`Input ${index + 1} needs a name and a value.`);
        return [pair.name, pair.value];
      })
    : Object.entries(value as Record<string, unknown>);
  if (entries.length > 25) throw new ToolError('A workflow takes at most 25 inputs.');
  const inputs: Record<string, string> = {};
  for (const [key, item] of entries) {
    if (typeof item === 'string') inputs[key] = item;
    else if (typeof item === 'number' || typeof item === 'boolean') inputs[key] = String(item);
    else throw new ToolError(`Input ${key} must be text, a number or true/false.`);
  }
  return inputs;
}

/** A `.` or `..` part would step out of the repository once the address is read (a key saved for one repository goes along). */
const STEP_OUT = /^\.{1,2}$/;

const filePath = (path: string) => {
  const parts = path.replace(/^\/+/, '').split('/').filter(Boolean);
  if (parts.some((part) => STEP_OUT.test(part))) throw new ToolError('A path may not have . or .. in it: give it from the top of the repository.');
  return parts.map(encodeURIComponent).join('/');
};

/** A ref name as it goes in a path (branch names keep their slashes; git allows no . or .. part in them either). */
const refPath = (ref: string) => {
  const parts = ref.split('/');
  if (parts.some((part) => STEP_OUT.test(part))) throw new ToolError('A branch name may not have . or .. in it.');
  return parts.map(encodeURIComponent).join('/');
};

const cut = (value: string, max = MAX_TEXT) => (value.length > max ? `${value.slice(0, max)}\n… (cut: ${value.length - max} more characters)` : value);

const out = (value: unknown, complete = true): ToolResult => ({
  text: cut(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
  isError: false,
  ...(!complete ? { unconfirmed: true as const } : {}),
});

// GitHub may have accepted a write even if its reply was truncated or unreadable. A successful HTTP status alone
// is evidence only where the endpoint explicitly answers without a body.
class UnconfirmedReply extends Error {}

function confirmReply(valid: unknown): asserts valid {
  if (!valid) throw new UnconfirmedReply();
}

const named = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const gitHubUrl = (value: unknown): value is string => typeof value === 'string' && /^https:\/\/github\.com\/[^\s]+$/.test(value);
const gitSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const validLabels = (labels: unknown): boolean => Array.isArray(labels) && labels.every((label) => named(label?.name));
const validAuthor = (user: { login: string } | null | undefined): boolean => user == null || named(user.login);

function matchesPage(url: unknown, repo: unknown, number: number, kind: 'issues' | 'pull' | 'either' | 'comment'): boolean {
  if (!gitHubUrl(url) || typeof repo !== 'string' || !positiveId(number)) return false;
  const page = kind === 'comment' ? url.replace(/#issuecomment-[1-9]\d*$/, '') : url;
  if (kind === 'comment' && page === url) return false;
  return ['issues', 'pull'].some((part) => (kind === 'either' || kind === 'comment' || kind === part)
    && page.toLowerCase() === `https://github.com/${repo.trim().toLowerCase()}/${part}/${number}`);
}

function confirmRef(answer: GitHubAnswer, made: boolean, branch: string, sha: string): void {
  const data = answer.data as { ref?: unknown; object?: { sha?: unknown } } | null;
  confirmReply(answer.status === (made ? 201 : 200) && data?.ref === `refs/heads/${branch}` && data.object?.sha === sha);
}

/** What GitHub's refusal means, in words a Brick can pass on. */
function refusal(answer: GitHubAnswer, what: string): ToolResult {
  const message = gitHubMessage(answer);
  if (answer.status === 401) return { text: 'GitHub no longer takes this sign-in. The owner needs to reconnect GitHub in Apps.', isError: true, unauthorized: true };
  // GitHub's limit on how often it is asked (a 403 can be one): nothing about access, so no card; it works again in a while
  if (answer.rateLimited) return { text: `GitHub is limiting how often it can be asked just now, so ${what} did not happen. Try again in a few minutes.`, isError: true };
  if (answer.status === 404 || answer.status === 403) {
    // Universe then looks at why (lib/github/link.ts, lib/github/access.ts) and adds plain words, and the person gets a card when it is a way in
    return {
      text: `GitHub said no to ${what} (${answer.status}: ${message}).`,
      isError: true,
      denied: answer.status,
    };
  }
  return { text: `GitHub said no to ${what} (${answer.status}: ${message}).`, isError: true };
}

type Request = <T = unknown>(path: string, init?: { method?: string; body?: unknown; accept?: string }) => Promise<GitHubAnswer<T>>;

/** Runs one tool as the person whose token this is. Never throws: a failure is a result the Brick reads. */
export interface RunOptions {
  /**
   * Set when a run that was started by hand (like a deploy) may not be run again with Run checks again, because Run a workflow is not
   * Right away for this Brick: the words the Brick reads. Running such a run again is the same as starting it, so it goes through Run a
   * workflow and its choice instead (it may ask first). Left out, any run may be run again.
   */
  handStartedRerun?: string;
  /**
   * Set when Commit files may not make a branch that is not there yet, because Make a branch is not Right away for this Brick: the words
   * the Brick reads. A commit onto a branch that is there runs as usual. Left out, Commit files makes a new branch as it always did.
   */
  newBranchStop?: string;
  /**
   * What a workflow check read (checkWorkflows), used as it was read so what was checked is what is changed: Make a branch starts at this
   * commit, and Merge a pull request merges only this head (GitHub refuses the merge if the head moved since).
   */
  pins?: WorkflowPins;
  /**
   * Set when a workflow change was let through by an approval card that only counts while its attempt's lease runs: asked once more right
   * before the change that moves a branch (the ref update, or the merge), and false means the approval ran out, so the branch is not moved.
   */
  stillApproved?: () => Promise<boolean>;
}

export interface WorkflowPins {
  /** Make a branch: the commit it starts at. */
  from?: string;
  /** Merge a pull request: the head it was read at. */
  head?: string;
  /** Merge a pull request: the base it was judged on; the merge reads it once more and does not go if it moved. */
  base?: MergeBase;
  /** Make a branch: the default branch and its tip it was compared with; read once more before the branch is made. */
  defaultTip?: MergeBase;
}

/** The tools that can change what a branch holds, so a workflow (lib/github/workflow-change.ts). */
export const WORKFLOW_TOOLS: ReadonlySet<string> = new Set(['github_write_files', 'github_create_branch', 'github_merge_pull_request']);

export type WorkflowCheck = { verdict: WorkflowVerdict; pins: WorkflowPins; why?: MergeUnsure } | { failed: ToolResult };

/**
 * Whether this call would change the repository's workflows, read before anything is sent (only reads). What it read goes with the call
 * (`pins`). A call that can't be read (a bad argument, GitHub saying no) is the tool's own answer, so the Brick reads the same as it would
 * from the tool; a token GitHub turned away is that too.
 */
export async function checkWorkflows(token: string, name: string, args: Record<string, unknown>, fetchImpl: FetchLike = fetch): Promise<WorkflowCheck> {
  const request: Request = <T = unknown>(path: string, init?: { method?: string; body?: unknown; accept?: string }) => gitHubRequest<T>(token, path, init ?? {}, fetchImpl);
  try {
    switch (name) {
      case 'github_write_files':
        return { verdict: writeFilesVerdict(filesOf(args).map((file) => file.path)), pins: {} };
      case 'github_create_branch': {
        const repo = repoPath(args.repo);
        const branch = await defaultBranch(request, repo);
        const tip = await headOf(request, repo, branch);
        const from = await startOf(request, repo, args);
        if (!tip) return { verdict: 'unsure', pins: { from } };
        return { verdict: await newBranchVerdict(repoGetOf(request, repo), from, tip), pins: { from, defaultTip: { ref: branch, tip } } };
      }
      case 'github_merge_pull_request': {
        const checked = await mergeVerdict(repoGetOf(request, repoPath(args.repo)), whole(args.number, 'number'));
        const pins: WorkflowPins = { ...(checked.head ? { head: checked.head } : {}), ...(checked.base ? { base: checked.base } : {}) };
        return { verdict: checked.verdict, pins, ...(checked.why ? { why: checked.why } : {}) };
      }
      default:
        return { verdict: 'same', pins: {} };
    }
  } catch (error) {
    // Nothing was sent yet: the call can be tried again once the sign-in or key is put right (its call id is not kept as used)
    if (error instanceof WorkflowReadRefused) return { failed: { ...refusal(error.answer, 'checking the workflows'), changedNothing: true } };
    // GitHub said no to reading the pull request (a way in, or its rate limit): the same answer the tool itself would give
    if (error instanceof WorkflowReadDenied) return { failed: { ...refusal(error.answer, 'reading the pull request'), changedNothing: true } };
    if (error instanceof ToolError) {
      const failed: ToolResult = error.unauthorized ? { text: error.message, isError: true, unauthorized: true } : { text: error.message, isError: true };
      if (error.denied) failed.denied = error.denied;
      return { failed: { ...failed, changedNothing: true } };
    }
    console.error('[GitHub] Workflow check failed:', name, error instanceof Error ? error.message : 'unknown');
    return { verdict: 'unsure', pins: {} };
  }
}

const repoGetOf = (request: Request, repo: string): RepoGet => (path) => request(`${repo}${path}`);

/** Where Make a branch starts: its `from` (a branch or a commit), else the default branch. */
async function startOf(request: Request, repo: string, args: Record<string, unknown>): Promise<string> {
  const from = text(args.from, 'from', false) ?? (await defaultBranch(request, repo));
  return (await headOf(request, repo, from)) ?? (await shaOf(request, repo, from));
}

// Only an explicit rejection confirms failure. A redirect, timeout or gateway response can leave a read unconfirmed too.
const EXPLICIT_REFUSALS = new Set([400, 401, 403, 404, 405, 406, 409, 410, 412, 413, 415, 422, 429, 451]);

export async function runGitHubTool(token: string, name: string, args: Record<string, unknown>, fetchImpl: FetchLike = fetch, options: RunOptions = {}): Promise<ToolResult> {
  // Whether a change may have happened: set once a change is sent and GitHub does not plainly turn it down
  let mayHaveChanged = false;
  let unconfirmed = false;
  const request: Request = async <T = unknown>(path: string, init?: { method?: string; body?: unknown; accept?: string }) => {
    const changes = isChange(path, init?.method);
    try {
      const answer = await gitHubRequest<T>(token, path, init ?? {}, fetchImpl);
      const logRedirect = name === 'github_ci_job_log' && answer.status === 302 && answer.location;
      if (!answer.ok && !logRedirect && !EXPLICIT_REFUSALS.has(answer.status)) unconfirmed = true;
      if (changes && (answer.ok || answer.status >= 500)) mayHaveChanged = true;
      if (answer.ok && !init?.method) confirmReply(answer.status === 200);
      return answer;
    } catch (error) {
      unconfirmed = true;
      if (changes) mayHaveChanged = true;
      throw error;
    }
  };
  let result: ToolResult;
  try {
    result = await run(request, name, args ?? {}, fetchImpl, options);
  } catch (error) {
    if (error instanceof UnconfirmedReply) {
      result = { text: 'GitHub returned an incomplete answer. The result could not be confirmed.', isError: true, unconfirmed: true };
    } else if (error instanceof ToolError) {
      result = error.unauthorized ? { text: error.message, isError: true, unauthorized: true } : { text: error.message, isError: true };
      if (error.denied) result.denied = error.denied;
    }
    else {
      console.error('[GitHub] Tool failed:', name, error instanceof Error ? error.message : 'unknown');
      result = {
        text: mayHaveChanged
          ? 'GitHub did not answer in time, so this may or may not have happened. Check on GitHub before asking for it again.'
          : 'GitHub could not be reached just now. Try again in a moment.',
        isError: true,
        unconfirmed: true,
      };
    }
  }
  if (result.isError && mayHaveChanged && !result.text.includes('Check on GitHub')) {
    result = { ...result, text: `${result.text} It may still have happened: check on GitHub before asking for it again.` };
  }
  // Even when one of two reads returns an explicit refusal, the other may still be unconfirmed.
  if (unconfirmed) result = { ...result, unconfirmed: true };
  return mayHaveChanged ? result : { ...result, changedNothing: true };
}

/** What the Brick reads when the card's approval ran out before the change was made. */
const APPROVAL_RAN_OUT = "The person's OK for this change ran out before it could be made, so nothing was changed on GitHub. Ask for it again: the person gets a new card.";

/**
 * A request that changes something people can see. Writing git trees and commits is not one: those objects belong to no branch until
 * a branch is moved to them, and that move is its own request.
 */
function isChange(path: string, method = 'GET'): boolean {
  if (method === 'GET' || method === 'HEAD') return false;
  return !/\/git\/(?:trees|commits|blobs)$/.test(path);
}

/**
 * Two reads sent together. When one of them fails to arrive (a timeout) but the other came back 401, the 401 still counts (the token is
 * turned away, so a refused key is forgotten); otherwise a read that failed to arrive fails the tool as it always did.
 */
async function bothRead<A extends GitHubAnswer | null, B extends GitHubAnswer | null>(first: Promise<A> | A, second: Promise<B> | B): Promise<[A, B]> {
  const settled = await Promise.allSettled([first, second]);
  const [one, two] = settled;
  const turnedAway = settled.find((read) => read.status === 'fulfilled' && read.value?.status === 401);
  if (turnedAway?.status === 'fulfilled') return [one.status === 'fulfilled' ? one.value : (turnedAway.value as A), two.status === 'fulfilled' ? two.value : (turnedAway.value as B)];
  if (one.status === 'rejected') throw one.reason;
  if (two.status === 'rejected') throw two.reason;
  return [one.value, two.value];
}

/** Keep the refusal for access handling even when another read returned malformed data. */
function pairedReadError(refusedRead: GitHubAnswer | undefined, what: string, validReplies: boolean): ToolResult | undefined {
  if (refusedRead) {
    const result = refusal(refusedRead, what);
    return validReplies ? result : { ...result, unconfirmed: true };
  }
  confirmReply(validReplies);
  return undefined;
}

async function defaultBranch(request: Request, repo: string): Promise<string> {
  const answer = await request<{ default_branch?: string }>(repo);
  if (!answer.ok) refused(answer, 'reading the repository');
  confirmReply(named(answer.data?.default_branch));
  return answer.data.default_branch;
}

async function headOf(request: Request, repo: string, branch: string): Promise<string | null> {
  const answer = await request<{ object?: { sha?: string } }>(`${repo}/git/ref/heads/${refPath(branch)}`);
  if (answer.status === 404) return null;
  if (!answer.ok) refused(answer, `reading branch ${branch}`);
  confirmReply(named(answer.data?.object?.sha));
  return answer.data.object.sha;
}

async function shaOf(request: Request, repo: string, ref: string): Promise<string> {
  const answer = await request<{ sha?: string }>(`${repo}/commits/${refPath(ref)}`);
  if (!answer.ok) refused(answer, `finding ${ref}`);
  confirmReply(named(answer.data?.sha));
  return answer.data.sha;
}

async function run(request: Request, name: string, args: Record<string, unknown>, fetchImpl: FetchLike, options: RunOptions): Promise<ToolResult> {
  switch (name) {
    case 'github_whoami': {
      const answer = await request<{ login?: string; name?: string; html_url?: string }>('/user');
      if (answer.ok) confirmReply(named(answer.data?.login));
      return answer.ok ? out({ login: answer.data.login, name: answer.data.name, url: answer.data.html_url }) : refusal(answer, 'saying who this is');
    }
    case 'github_list_repos': {
      const query = text(args.query, 'query', false)?.toLowerCase();
      type Repo = { full_name: string; private: boolean; default_branch: string; description: string | null; pushed_at: string };
      const answer = await request<Repo[]>('/user/repos?per_page=100&sort=pushed');
      if (!answer.ok) return refusal(answer, 'listing repositories');
      confirmReply(Array.isArray(answer.data) && answer.data.every((row) => named(row?.full_name)));
      // A name looked for is looked for beyond the first hundred (up to five pages): GitHub gives at most a hundred at a time
      const all: Repo[] = [...answer.data];
      for (let page = 2; query && page <= 5 && all.length === (page - 1) * 100; page += 1) {
        const more = await request<Repo[]>(`/user/repos?per_page=100&sort=pushed&page=${page}`);
        // A page that could not be read is an unavailable search, never "nothing matches" from the pages that were read
        if (!more.ok) return refusal(more, 'listing repositories');
        confirmReply(Array.isArray(more.data) && more.data.every((row) => named(row?.full_name)));
        all.push(...more.data);
      }
      const rows = all.filter((repo) => !query || repo.full_name.toLowerCase().includes(query));
      return out(rows.map((repo) => ({ repo: repo.full_name, private: repo.private, defaultBranch: repo.default_branch, description: repo.description, lastPush: repo.pushed_at })));
    }
    case 'github_get_repo': {
      const answer = await request<Record<string, unknown>>(repoPath(args.repo));
      if (!answer.ok) return refusal(answer, 'reading the repository');
      const repo = answer.data;
      confirmReply(named(repo?.full_name) && REPO_RE.test(repo.full_name));
      return out({ repo: repo.full_name, private: repo.private, defaultBranch: repo.default_branch, description: repo.description, url: repo.html_url, openIssues: repo.open_issues_count, permissions: repo.permissions });
    }
    case 'github_list_branches': {
      const answer = await request<{ name: string; protected: boolean }[]>(`${repoPath(args.repo)}/branches?per_page=100`);
      if (answer.ok) confirmReply(Array.isArray(answer.data) && answer.data.every((branch) => named(branch?.name)));
      return answer.ok ? out(answer.data.map((branch) => ({ name: branch.name, protected: branch.protected }))) : refusal(answer, 'listing branches');
    }
    case 'github_read_file': {
      const ref = text(args.ref, 'ref', false);
      const answer = await request<unknown>(`${repoPath(args.repo)}/contents/${filePath(text(args.path, 'path') as string)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`);
      if (!answer.ok) return refusal(answer, 'reading the file');
      if (Array.isArray(answer.data)) {
        confirmReply(answer.data.every((entry) => named(entry?.type) && named(entry.path)));
        return out(answer.data.map((entry) => ({ path: entry.path, type: entry.type })));
      }
      const file = answer.data as { type?: string; encoding?: string; content?: string; size?: number; sha?: string };
      confirmReply(named(file?.type) && ['file', 'dir', 'symlink', 'submodule'].includes(file.type));
      if (file.type !== 'file') return out({ type: file.type });
      confirmReply(named(file.encoding) && typeof file.content === 'string');
      if (file.encoding !== 'base64') return { text: `This file is too big to read here (${file.size ?? '?'} bytes).`, isError: true };
      const decoded = Buffer.from(file.content, 'base64');
      confirmReply(decoded.toString('base64') === file.content.replace(/\s/g, ''));
      return out(decoded.toString('utf8'));
    }
    case 'github_list_pull_requests': {
      const state = text(args.state, 'state', false) ?? 'open';
      const answer = await request<{ number: number; title: string; state: string; draft: boolean; user: { login: string } | null; head: { ref: string }; base: { ref: string }; html_url: string; updated_at: string }[]>(
        `${repoPath(args.repo)}/pulls?state=${encodeURIComponent(state)}&per_page=50&sort=updated&direction=desc`,
      );
      if (!answer.ok) return refusal(answer, 'listing pull requests');
      confirmReply(Array.isArray(answer.data) && answer.data.every((pr) => positiveId(pr?.number) && named(pr.head?.ref) && named(pr.base?.ref) && validAuthor(pr.user)));
      return out(answer.data.map((pr) => ({ number: pr.number, title: pr.title, state: pr.state, draft: pr.draft, by: pr.user?.login, head: pr.head.ref, base: pr.base.ref, url: pr.html_url, updated: pr.updated_at })));
    }
    case 'github_get_pull_request': {
      const repo = repoPath(args.repo);
      const number = whole(args.number, 'number');
      const answer = await request<Record<string, unknown> & { head: { ref: string; sha: string }; base: { ref: string }; user: { login: string } | null }>(`${repo}/pulls/${number}`);
      if (!answer.ok) return refusal(answer, 'reading the pull request');
      const pr = answer.data;
      confirmReply(pr?.number === number && named(pr.head?.ref) && named(pr.base?.ref) && validAuthor(pr.user));
      const files = await request<{ filename: string; status: string; additions: number; deletions: number }[]>(`${repo}/pulls/${number}/files?per_page=100`);
      // A token GitHub turns away part way is turned away, so a refused key is forgotten now (any other failed part is just "not read")
      if (files.status === 401) return refusal(files, 'reading the pull request');
      if (files.ok) confirmReply(Array.isArray(files.data) && files.data.every((file) => named(file?.filename)));
      return out({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        draft: pr.draft,
        merged: pr.merged,
        mergeable: pr.mergeable,
        mergeableState: pr.mergeable_state,
        by: pr.user?.login,
        head: pr.head.ref,
        headSha: pr.head.sha,
        base: pr.base.ref,
        url: pr.html_url,
        body: pr.body,
        files: files.ok ? files.data.map((file) => ({ path: file.filename, status: file.status, added: file.additions, removed: file.deletions })) : 'not read',
      }, files.ok);
    }
    case 'github_list_issues': {
      const state = text(args.state, 'state', false) ?? 'open';
      const labels = text(args.labels, 'labels', false);
      const answer = await request<{ number: number; title: string; state: string; labels: { name: string }[]; user: { login: string } | null; html_url: string; pull_request?: unknown }[]>(
        `${repoPath(args.repo)}/issues?state=${encodeURIComponent(state)}&per_page=50${labels ? `&labels=${encodeURIComponent(labels)}` : ''}`,
      );
      if (!answer.ok) return refusal(answer, 'listing issues');
      confirmReply(Array.isArray(answer.data) && answer.data.every((issue) => positiveId(issue?.number) && validLabels(issue.labels) && validAuthor(issue.user)));
      return out(answer.data.filter((issue) => !issue.pull_request).map((issue) => ({ number: issue.number, title: issue.title, state: issue.state, labels: issue.labels.map((label) => label.name), by: issue.user?.login, url: issue.html_url })));
    }
    case 'github_get_issue': {
      const repo = repoPath(args.repo);
      const number = whole(args.number, 'number');
      const answer = await request<{ number: number; title: string; state: string; body: string | null; labels: { name: string }[]; user: { login: string } | null; html_url: string; comments: number }>(`${repo}/issues/${number}`);
      if (!answer.ok) return refusal(answer, 'reading the issue');
      const issue = answer.data;
      confirmReply(issue?.number === number && validLabels(issue.labels) && validAuthor(issue.user) && Number.isSafeInteger(issue.comments) && issue.comments >= 0);
      // The latest 30 comments: the last page of 30, and the one before it when the last is short
      type Comment = { user: { login: string } | null; body: string; created_at: string };
      const last = Math.max(1, Math.ceil(issue.comments / 30));
      const pageOf = (page: number) => request<Comment[]>(`${repo}/issues/${number}/comments?per_page=30&page=${page}`);
      // Whether every page it needs was read: a page that failed leaves what the other gave, and says so
      let comments: { complete: boolean; data: Comment[] } | null = null;
      if (issue.comments) {
        const [before, end] = await bothRead(last > 1 && issue.comments % 30 !== 0 ? pageOf(last - 1) : null, pageOf(last));
        // A token GitHub turns away part way is turned away (so a refused key is forgotten now); any other failed page is "unavailable"
        const pages = [before, end];
        const valid = pages.every((page) => !page?.ok || (Array.isArray(page.data) && page.data.every((comment) => typeof comment?.body === 'string' && validAuthor(comment.user))));
        const error = pairedReadError(pages.find((page) => page?.status === 401) ?? undefined, 'reading the issue', valid);
        if (error) return error;
        comments = { complete: end.ok && (before === null || before.ok), data: [...(before?.ok ? before.data : []), ...(end.ok ? end.data : [])].slice(-30) };
      }
      return out({
        number: issue.number,
        title: issue.title,
        state: issue.state,
        labels: issue.labels.map((label) => label.name),
        by: issue.user?.login,
        url: issue.html_url,
        body: issue.body,
        comments: comments ? comments.data.map((comment) => ({ by: comment.user?.login, at: comment.created_at, body: comment.body })) : [],
        // Comments that could not be read, in whole or in part, are not an issue with none (or with only some)
        ...(comments && !comments.complete ? { commentsUnavailable: true } : {}),
      }, comments?.complete ?? true);
    }
    case 'github_ci_status': {
      const repo = repoPath(args.repo);
      const ref = refPath(text(args.ref, 'ref') as string);
      const [checks, statuses] = await bothRead(
        request<{ check_runs?: { id: number; name: string; status: string; conclusion: string | null; html_url: string }[] }>(`${repo}/commits/${ref}/check-runs?per_page=100`),
        request<{ state?: string; statuses?: { context: string; state: string; target_url: string | null }[] }>(`${repo}/commits/${ref}/status`),
      );
      // A token GitHub turned away on either read is turned away (so a refused key is forgotten), before any other failure
      const turnedAway = [checks, statuses].find((answer) => answer.status === 401);
      const validChecks = !checks.ok || (Array.isArray(checks.data?.check_runs) && checks.data.check_runs.every((run) => positiveId(run?.id)));
      const validStatuses = !statuses.ok || (Array.isArray(statuses.data?.statuses) && statuses.data.statuses.every((status) => named(status?.context)));
      const error = pairedReadError(turnedAway ?? (checks.ok ? undefined : checks), 'reading CI', validChecks && validStatuses);
      if (error) return error;
      return out({
        checks: (checks.data.check_runs ?? []).map((run) => ({ jobId: run.id, name: run.name, status: run.status, result: run.conclusion, url: run.html_url })),
        statuses: statuses.ok ? (statuses.data.statuses ?? []).map((status) => ({ name: status.context, state: status.state, url: status.target_url })) : [],
        overall: statuses.ok ? statuses.data.state : undefined,
        ...(!statuses.ok ? { statusesUnavailable: true } : {}),
      }, statuses.ok);
    }
    case 'github_list_ci_runs': {
      const branch = text(args.branch, 'branch', false);
      const answer = await request<{ workflow_runs?: { id: number; name: string; head_branch: string; head_sha: string; status: string; conclusion: string | null; html_url: string; created_at: string }[] }>(
        `${repoPath(args.repo)}/actions/runs?per_page=20${branch ? `&branch=${encodeURIComponent(branch)}` : ''}`,
      );
      if (!answer.ok) return refusal(answer, 'listing CI runs');
      confirmReply(Array.isArray(answer.data?.workflow_runs) && answer.data.workflow_runs.every((run) => positiveId(run?.id)));
      return out((answer.data.workflow_runs ?? []).map((run) => ({ runId: run.id, name: run.name, branch: run.head_branch, sha: run.head_sha, status: run.status, result: run.conclusion, url: run.html_url, started: run.created_at })));
    }
    case 'github_ci_job_log': {
      const answer = await request(`${repoPath(args.repo)}/actions/jobs/${whole(args.job_id, 'job_id')}/logs`);
      if (answer.status !== 302 || !answer.location) {
        if (!answer.ok) return refusal(answer, 'reading the log');
        confirmReply(typeof answer.data === 'string');
        return out(answer.data.slice(-LOG_TAIL));
      }
      // The log is kept elsewhere for a minute, at an address that needs no token: fetched without one
      const location = new URL(answer.location);
      if (location.protocol !== 'https:') return { text: 'The log could not be read.', isError: true, unconfirmed: true };
      const log = await fetchImpl(location.toString(), { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
      if (!log.ok) return { text: `The log could not be read (${log.status}).`, isError: true, ...(!EXPLICIT_REFUSALS.has(log.status) ? { unconfirmed: true as const } : {}) };
      confirmReply(log.status === 200);
      const body = await log.text();
      return { text: body.length > LOG_TAIL ? `… (only the end)\n${body.slice(-LOG_TAIL)}` : body, isError: false };
    }
    case 'github_create_repo': {
      const owner = text(args.owner, 'owner', false);
      if (args.private !== undefined && typeof args.private !== 'boolean') throw new ToolError('private must be true or false.');
      // Private unless the Brick says otherwise in so many words
      const body = { name: text(args.name, 'name'), private: args.private !== false, description: text(args.description, 'description', false), auto_init: true };
      const me = owner ? await request<{ login?: string }>('/user') : null;
      if (me && !me.ok) return refusal(me, 'reading the repository owner');
      if (me) confirmReply(named(me.data?.login));
      const toOrg = owner && me?.data.login?.toLowerCase() !== owner.toLowerCase();
      const answer = await request<{ full_name: string; html_url: string; default_branch: string }>(toOrg ? `/orgs/${encodeURIComponent(owner as string)}/repos` : '/user/repos', { method: 'POST', body });
      if (!answer.ok) return refusal(answer, 'making the repository');
      confirmReply(answer.status === 201 && named(answer.data?.full_name) && REPO_RE.test(answer.data.full_name) && gitHubUrl(answer.data.html_url) && named(answer.data.default_branch));
      return out({ repo: answer.data.full_name, url: answer.data.html_url, defaultBranch: answer.data.default_branch });
    }
    case 'github_fork_repo': {
      const repo = repoPath(args.repo);
      const name = text(args.name, 'name', false)?.trim();
      if (name !== undefined && !/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new ToolError('A name may hold letters, digits, dots, dashes and underscores only.');
      const answer = await request<{ full_name?: string; html_url?: string }>(`${repo}/forks`, { method: 'POST', body: { default_branch_only: true, ...(name ? { name } : {}) } });
      if (answer.ok) confirmReply(answer.status === 202 && named(answer.data?.full_name) && REPO_RE.test(answer.data.full_name) && gitHubUrl(answer.data.html_url));
      return answer.ok ? out({ repo: answer.data.full_name, url: answer.data.html_url, note: 'The copy may take a few seconds before it can be written to.' }) : refusal(answer, 'making a copy');
    }
    case 'github_create_branch': {
      const repo = repoPath(args.repo);
      const branch = text(args.branch, 'branch') as string;
      const from = text(args.from, 'from', false) ?? (await defaultBranch(request, repo));
      // Where the workflow check read it, when one was made: the branch starts exactly there
      const sha = options.pins?.from ?? (await headOf(request, repo, from)) ?? (await shaOf(request, repo, from));
      // The default branch it was compared with, read once more right before: if another branch became the default, or the one compared
      // moved, what was checked is not what this makes
      if (options.pins?.defaultTip) {
        const pinned = options.pins.defaultTip;
        if ((await defaultBranch(request, repo)) !== pinned.ref || (await headOf(request, repo, pinned.ref)) !== pinned.tip) return { text: WORKFLOW_WORDS.moved, isError: true };
      }
      if (options.stillApproved && !(await options.stillApproved())) return { text: APPROVAL_RAN_OUT, isError: true };
      const answer = await request(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha } });
      if (answer.ok) confirmRef(answer, true, branch, sha);
      return answer.ok ? out({ branch, from, sha }) : refusal(answer, `making branch ${branch}`);
    }
    case 'github_write_files':
      return writeFiles(request, args, options);
    case 'github_create_pull_request': {
      const repo = repoPath(args.repo);
      const base = text(args.base, 'base', false) ?? (await defaultBranch(request, repo));
      const answer = await request<{ number: number; html_url: string }>(`${repo}/pulls`, {
        method: 'POST',
        body: { head: text(args.head, 'head'), base, title: text(args.title, 'title'), body: text(args.body, 'body', false), draft: args.draft === true },
      });
      if (answer.ok) confirmReply(answer.status === 201 && matchesPage(answer.data?.html_url, args.repo, answer.data?.number, 'pull'));
      return answer.ok ? out({ number: answer.data.number, url: answer.data.html_url }) : refusal(answer, 'opening the pull request');
    }
    case 'github_create_issue': {
      const labels = labelList(args.labels);
      const answer = await request<{ number: number; html_url: string }>(`${repoPath(args.repo)}/issues`, { method: 'POST', body: { title: text(args.title, 'title'), body: text(args.body, 'body', false), labels } });
      if (answer.ok) confirmReply(answer.status === 201 && matchesPage(answer.data?.html_url, args.repo, answer.data?.number, 'issues'));
      return answer.ok ? out({ number: answer.data.number, url: answer.data.html_url }) : refusal(answer, 'opening the issue');
    }
    case 'github_comment': {
      const number = whole(args.number, 'number');
      const answer = await request<{ html_url: string }>(`${repoPath(args.repo)}/issues/${number}/comments`, { method: 'POST', body: { body: text(args.body, 'body') } });
      if (answer.ok) confirmReply(answer.status === 201 && matchesPage(answer.data?.html_url, args.repo, number, 'comment'));
      return answer.ok ? out({ url: answer.data.html_url }) : refusal(answer, 'commenting');
    }
    case 'github_merge_pull_request': {
      const method = text(args.method, 'method', false) ?? 'merge';
      if (!['merge', 'squash', 'rebase'].includes(method)) throw new ToolError('method is merge, squash or rebase.');
      // Only the head the workflow check read, when one was made: GitHub refuses the merge (409) if the head moved since
      const body = { merge_method: method, ...(options.pins?.head ? { sha: options.pins.head } : {}) };
      // GitHub's merge can't pin the base, so the base it was judged on is read once more right before (mergeVerdict also judges the
      // pull request's own side; what neither can cover is said there)
      // A pull request can be pointed at another branch after it was checked: the branch it goes into now must still be the one judged
      if (options.pins?.base) {
        const repo = repoPath(args.repo);
        const pull = await request<{ base?: { ref?: string } }>(`${repo}/pulls/${whole(args.number, 'number')}`);
        if (!pull.ok) return refusal(pull, 'reading the pull request');
        confirmReply(named(pull.data?.base?.ref));
        if (pull.data.base.ref !== options.pins.base.ref || (await headOf(request, repo, options.pins.base.ref)) !== options.pins.base.tip) return { text: WORKFLOW_WORDS.moved, isError: true };
      }
      if (options.stillApproved && !(await options.stillApproved())) return { text: APPROVAL_RAN_OUT, isError: true };
      const answer = await request<{ sha?: string; merged?: boolean; message?: string }>(`${repoPath(args.repo)}/pulls/${whole(args.number, 'number')}/merge`, { method: 'PUT', body });
      if (answer.ok) confirmReply(answer.status === 200 && answer.data?.merged === true && gitSha(answer.data.sha));
      return answer.ok ? out({ merged: answer.data.merged, sha: answer.data.sha }) : refusal(answer, 'merging');
    }
    case 'github_update_issue': {
      const body: Record<string, unknown> = {};
      for (const field of ['title', 'state'] as const) if (args[field] !== undefined) body[field] = text(args[field], field);
      // An empty body clears it
      if (args.body === '' || args.body === null) body.body = '';
      else if (args.body !== undefined) body.body = text(args.body, 'body');
      const labels = labelList(args.labels);
      if (labels) body.labels = labels;
      if (Object.keys(body).length === 0) throw new ToolError('Say what to change: title, body, state or labels.');
      const number = whole(args.number, 'number');
      const answer = await request<{ number: number; html_url: string; state: string }>(`${repoPath(args.repo)}/issues/${number}`, { method: 'PATCH', body });
      if (answer.ok) confirmReply(answer.status === 200 && answer.data?.number === number && ['open', 'closed'].includes(answer.data.state) && matchesPage(answer.data.html_url, args.repo, number, 'either'));
      return answer.ok ? out({ number: answer.data.number, state: answer.data.state, url: answer.data.html_url }) : refusal(answer, 'changing it');
    }
    case 'github_rerun_ci': {
      const run = `${repoPath(args.repo)}/actions/runs/${whole(args.run_id, 'run_id')}`;
      if (options.handStartedRerun) {
        // Only a run known not to be started by hand is run again here: one that cannot be read is not run
        const found = await request<{ event?: string }>(run);
        if (!found.ok) return refusal(found, 'reading the run');
        confirmReply(named(found.data?.event));
        if (found.data.event === 'workflow_dispatch') return { text: options.handStartedRerun, isError: true };
      }
      const answer = await request(`${run}/${args.all === true ? 'rerun' : 'rerun-failed-jobs'}`, { method: 'POST', body: {} });
      if (answer.ok) {
        const data = answer.data;
        confirmReply(answer.status === 201 && (data === '' || (data && typeof data === 'object' && !Array.isArray(data) && !Object.keys(data).length)));
      }
      return answer.ok ? out({ started: true }) : refusal(answer, 'running the checks again');
    }
    case 'github_run_workflow': {
      const repo = repoPath(args.repo);
      const workflow = workflowPath(args.workflow);
      const ref = text(args.branch, 'branch', false) ?? (await defaultBranch(request, repo));
      const inputs = workflowInputs(args.inputs);
      const answer = await request<{ workflow_run_id?: number; html_url?: string } | string>(`${repo}/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: { ref, ...(inputs ? { inputs } : {}) } });
      if (!answer.ok) return refusal(answer, `running workflow ${String(args.workflow).trim()}`);
      // GitHub answers 204 with nothing, or (newer) the run it started: said when it is there, else the Brick looks with List workflow runs
      const run = typeof answer.data === 'object' && answer.data ? answer.data : {};
      confirmReply(answer.status === 204 || (answer.status === 200 && positiveId(run.workflow_run_id) && (run.html_url === undefined || gitHubUrl(run.html_url))));
      return out({ started: true, workflow: String(args.workflow).trim(), branch: ref, ...(run.workflow_run_id ? { runId: run.workflow_run_id } : {}), ...(run.html_url ? { url: run.html_url } : {}) });
    }
    default:
      return { text: `There is no GitHub tool called ${name}.`, isError: true };
  }
}

const FILE_MODES = new Set(['100644', '100755', '120000']);

type TreeEntry = { path: string; mode: string; type: string; sha?: string };
type TreeReply = { tree?: TreeEntry[]; truncated?: boolean };

// A missing mode could silently turn a script into a plain file. An unreadable folder must never look empty.
function confirmTree(data: TreeReply): asserts data is TreeReply & { tree: TreeEntry[] } {
  confirmReply(Array.isArray(data?.tree) && (data.truncated === undefined || typeof data.truncated === 'boolean'));
  for (const entry of data.tree) {
    confirmReply(named(entry?.path));
    if (entry.type === 'blob') confirmReply(FILE_MODES.has(entry.mode));
    else if (entry.type === 'tree') confirmReply(entry.mode === '040000' && named(entry.sha));
    else confirmReply(entry.type === 'commit' && entry.mode === '160000');
  }
}

/**
 * The mode (100644, 100755 or 120000) of each of these paths that is already in the tree; a path not there is new. The whole tree
 * is read once; when it is too big for one answer, each path's own folders are read instead. Stops the tool when the modes cannot
 * be known, so a script is never quietly made a plain file.
 */
async function modesOf(request: Request, repo: string, treeSha: string, paths: string[]): Promise<Map<string, string>> {
  const wanted = new Set(paths);
  const modes = new Map<string, string>();
  const keep = (path: string, entry: TreeEntry) => {
    if (entry.type === 'blob') modes.set(path, entry.mode);
  };
  const whole = await request<TreeReply>(`${repo}/git/trees/${treeSha}?recursive=1`);
  if (!whole.ok) refused(whole, 'reading the files already there');
  confirmTree(whole.data);
  if (!whole.data.truncated) {
    for (const entry of whole.data.tree) if (wanted.has(entry.path)) keep(entry.path, entry);
    return modes;
  }
  const folders = new Map<string, TreeEntry[]>();
  const folder = async (sha: string): Promise<TreeEntry[]> => {
    const known = folders.get(sha);
    if (known) return known;
    const answer = await request<TreeReply>(`${repo}/git/trees/${sha}`);
    if (!answer.ok) refused(answer, 'reading the files already there');
    confirmTree(answer.data);
    if (answer.data.truncated) throw new ToolError('This folder is too big for GitHub to list, so the files cannot be written safely.');
    folders.set(sha, answer.data.tree);
    return answer.data.tree;
  };
  for (const path of wanted) {
    const parts = path.split('/');
    let sha = treeSha;
    for (let i = 0; i < parts.length; i += 1) {
      const entry = (await folder(sha)).find((item) => item.path === parts[i]);
      if (!entry) break;
      if (i === parts.length - 1) keep(path, entry);
      else if (entry.type === 'tree' && typeof entry.sha === 'string') sha = entry.sha;
      else break;
    }
  }
  return modes;
}

/** The files of Commit files, read and checked: each path from the top of the repository, never inside .git. */
function filesOf(args: Record<string, unknown>): ({ path: string; delete: true } | { path: string; content: string; executable: boolean })[] {
  if (!Array.isArray(args.files) || args.files.length === 0 || args.files.length > 100) throw new ToolError('files is a list of 1 to 100 files.');
  return args.files.map((file, index) => {
    if (!file || typeof file !== 'object') throw new ToolError(`File ${index + 1} is not a file.`);
    const entry = file as { path?: unknown; content?: unknown; delete?: unknown; executable?: unknown };
    const path = text(entry.path, `files[${index}].path`) as string;
    const clean = path.replace(/^\/+/, '');
    if (!clean || clean.split('/').some((part) => part === '..' || part === '.' || part === '')) throw new ToolError(`${path} is not a file path.`);
    if (clean === '.git' || clean.startsWith('.git/')) throw new ToolError(`${path} cannot be written.`);
    if (entry.delete === true) return { path: clean, delete: true as const };
    if (typeof entry.content !== 'string') throw new ToolError(`files[${index}] needs content (or delete: true).`);
    return { path: clean, content: entry.content, executable: entry.executable === true };
  });
}

/** One commit that writes (or deletes) files on a branch, through GitHub's git data API. The branch is made when it is new. */
async function writeFiles(request: Request, args: Record<string, unknown>, options: RunOptions): Promise<ToolResult> {
  const repo = repoPath(args.repo);
  const branch = text(args.branch, 'branch') as string;
  const message = text(args.message, 'message') as string;
  const files = filesOf(args);

  let parent = await headOf(request, repo, branch);
  let made = false;
  if (!parent) {
    // Making the branch is Make a branch: it follows that action's choice (the same as a push from the Brick's computer)
    if (options.newBranchStop) return { text: options.newBranchStop, isError: true };
    parent = await headOf(request, repo, await defaultBranch(request, repo));
    if (!parent) throw new ToolError('The repository has no commits to start a branch from.');
    made = true;
  }
  const commit = await request<{ tree?: { sha?: string } }>(`${repo}/git/commits/${parent}`);
  if (!commit.ok) return refusal(commit, 'reading the branch');
  confirmReply(named(commit.data?.tree?.sha));

  // A file that is already there keeps its mode (a script stays executable, a link stays a link); a new one is a plain file
  const modes = await modesOf(request, repo, commit.data.tree.sha, files.map((file) => file.path));
  const tree = files.map((file) => {
    const mode = modes.get(file.path) ?? '100644';
    if ('delete' in file) return { path: file.path, mode, type: 'blob', sha: null };
    return { path: file.path, mode: file.executable ? '100755' : mode, type: 'blob', content: file.content };
  });
  const newTree = await request<{ sha?: string }>(`${repo}/git/trees`, { method: 'POST', body: { base_tree: commit.data.tree.sha, tree } });
  if (!newTree.ok) return refusal(newTree, 'writing the files');
  confirmReply(newTree.status === 201 && gitSha(newTree.data?.sha));
  const newCommit = await request<{ sha?: string; html_url?: string }>(`${repo}/git/commits`, { method: 'POST', body: { message, tree: newTree.data.sha, parents: [parent] } });
  if (!newCommit.ok) return refusal(newCommit, 'making the commit');
  confirmReply(newCommit.status === 201 && gitSha(newCommit.data?.sha));
  // The last step before the branch moves: an approval that ran out while the files were being made moves nothing. What was made so far
  // (the files' objects and this commit) belongs to no branch, so nothing is visible on GitHub
  if (options.stillApproved && !(await options.stillApproved())) return { text: `${APPROVAL_RAN_OUT} The commit was prepared (${newCommit.data.sha.slice(0, 7)}) but no branch was moved to it.`, isError: true };
  const moved = made
    ? await request(`${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: newCommit.data.sha } })
    : // Never forced: if someone pushed to the branch meanwhile, GitHub refuses and nothing of theirs is lost
      await request(`${repo}/git/refs/heads/${refPath(branch)}`, { method: 'PATCH', body: { sha: newCommit.data.sha, force: false } });
  if (!moved.ok) return refusal(moved, `moving branch ${branch}`);
  confirmRef(moved, made, branch, newCommit.data.sha);
  return out({ branch, commit: newCommit.data.sha, url: newCommit.data.html_url, newBranch: made, files: files.length });
}
