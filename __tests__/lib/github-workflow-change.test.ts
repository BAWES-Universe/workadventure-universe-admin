/**
 * Whether a change changes a repository's GitHub Actions workflows (lib/github/workflow-change.ts, consensus 9 Dec 2026): from the paths
 * Commit files writes, git trees for a new branch, GitHub's test merge (against its first parent) plus the pull request's own side for a
 * merge, and a push's own pack. Pushes are made by a real git, thin as `git push` sends them, and "GitHub" answers only for what the
 * repository had before the push, as GitHub would. No list of changed files is read.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync, renameSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import type { GitHubAnswer } from '@/lib/github/api';
import { PackObjects } from '@/lib/github/pack-commits';
import { MERGE_WAITS_MS, mergeVerdict, newBranchVerdict, pathTouchesWorkflows, pushVerdict, writeFilesVerdict, WorkflowReadDenied, WorkflowReadRefused, type RepoGet } from '@/lib/github/workflow-change';

const answer = <T,>(status: number, data: T): GitHubAnswer<T> => ({ status, ok: status >= 200 && status < 300, data, location: null });

describe('which paths are workflows', () => {
  it('counts the workflows folder, anything in it, and .github itself (a file there replaces the folder)', () => {
    for (const path of ['.github/workflows/ci.yml', '.github/workflows', '.github', '/.github/workflows/deep/x.yml', '.GitHub/Workflows/ci.yml', '.github/workflows/']) {
      expect(pathTouchesWorkflows(path)).toBe(true);
    }
    for (const path of ['.github/dependabot.yml', '.github/ISSUE_TEMPLATE/bug.md', 'docs/.github/workflows/ci.yml', 'workflows/ci.yml', '.githubx/workflows/a.yml']) {
      expect(pathTouchesWorkflows(path)).toBe(false);
    }
  });

  it('judges Commit files by the paths it writes or deletes', () => {
    expect(writeFilesVerdict(['README.md', 'src/a.ts'])).toBe('same');
    expect(writeFilesVerdict(['README.md', '.github/workflows/deploy.yml'])).toBe('changes');
  });
});

/** A repository on disk, its history made with real git. */
class Repo {
  readonly dir = mkdtempSync(join(tmpdir(), 'wf-'));
  constructor() {
    // The ids here are 40 hex digits (what GitHub's REST API speaks): a machine whose git defaults to another object format must not change them
    this.git('init', '-q', '-b', 'main', '--object-format=sha1');
    this.git('config', 'user.email', 't@example.test');
    this.git('config', 'user.name', 't');
    this.git('config', 'commit.gpgsign', 'false');
    // A thin pack needs git to look for deltas in a window wide enough to find them, whatever the machine's own default is
    this.git('config', 'pack.window', '250');
    this.git('config', 'pack.depth', '50');
  }
  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: this.dir } }).trim();
  }
  write(path: string, text: string) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }
  remove(path: string) {
    unlinkSync(join(this.dir, path));
  }
  move(from: string, to: string) {
    mkdirSync(dirname(join(this.dir, to)), { recursive: true });
    renameSync(join(this.dir, from), join(this.dir, to));
  }
  commit(message: string): string {
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }
  /** A thin pack of what `tip` has and `have` (what GitHub has) does not, as `git push` sends it. */
  pack(tip: string, have: string[]): Buffer {
    const input = [tip, ...have.map((id) => `^${id}`)].join('\n') + '\n';
    return execFileSync('git', ['pack-objects', '--stdout', '--thin', '--revs', '-q'], { cwd: this.dir, input, env: { ...process.env, HOME: this.dir } });
  }
  /** GitHub as it is before the push: it answers only for objects reachable from `have`. */
  gitHub(have: string[], options: { refuseTrees?: boolean; status401?: boolean } = {}): RepoGet & jest.Mock {
    const known = new Set(have.length ? this.git('rev-list', '--objects', ...have).split('\n').map((line) => line.split(' ')[0]) : []);
    const type = (id: string) => this.git('cat-file', '-t', id);
    return jest.fn(async (path: string) => {
      if (options.status401) return answer(401, { message: 'Bad credentials' });
      if (path === '') return answer(200, { default_branch: 'main' });
      const ref = /^\/git\/ref\/heads\/(.+)$/.exec(path);
      if (ref) return answer(200, { object: { sha: have[0] } });
      const tree = /^\/git\/trees\/([0-9a-f]{40})$/.exec(path);
      if (tree) {
        if (options.refuseTrees || !known.has(tree[1]) || type(tree[1]) !== 'tree') return answer(404, { message: 'Not Found' });
        const entries = this.git('ls-tree', tree[1])
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [meta, name] = line.split('\t');
            const [mode, kind, sha] = meta.split(' ');
            return { path: name, mode, type: kind, sha };
          });
        return answer(200, { sha: tree[1], truncated: false, tree: entries });
      }
      const commit = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path);
      if (commit) {
        if (!known.has(commit[1])) return answer(404, { message: 'Not Found' });
        return answer(200, { sha: commit[1], tree: { sha: this.git('rev-parse', `${commit[1]}^{tree}`) } });
      }
      return answer(404, { message: 'Not Found' });
    }) as unknown as RepoGet & jest.Mock;
  }
  close() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const ZERO = '0'.repeat(40);

describe('a push, from its own pack', () => {
  let repo: Repo;
  let base: string;
  beforeEach(() => {
    repo = new Repo();
    // Big enough that git stores changed files and folders as deltas of the ones GitHub has (a thin pack, as `git push` sends)
    repo.write('README.md', 'hello\n');
    for (let i = 0; i < 40; i += 1) repo.write(`file-${i}.txt`, `${'line\n'.repeat(50)}${i}\n`);
    for (let i = 0; i < 20; i += 1) repo.write(`.github/note-${i}.md`, `${'note\n'.repeat(50)}${i}\n`);
    repo.write('src/a.ts', `${'// padding line for a delta\n'.repeat(80)}export const a = 1;\n`);
    repo.write('.github/workflows/ci.yml', 'on: push\n');
    repo.write('.github/dependabot.yml', 'version: 2\n');
    base = repo.commit('base');
  });
  afterEach(() => repo.close());

  const verdictOf = (tip: string, old = base, have = [base], options: { refuseTrees?: boolean } = {}) =>
    pushVerdict(repo.gitHub(have, options), [{ oldId: old, newId: tip }], repo.pack(tip, have), async () => base);

  it('lets a push that changes no workflow be sure (a thin pack is put together from what GitHub has)', async () => {
    repo.write('src/a.ts', `${'// padding line for a delta\n'.repeat(80)}export const a = 2;\n`);
    repo.write('.github/dependabot.yml', 'version: 3\n');
    const tip = repo.commit('code only');
    // The pack really is thin: some of its objects are deltas of objects only GitHub has
    expect(PackObjects.read(repo.pack(tip, [base]))!.missingBases().length).toBeGreaterThan(0);
    await expect(verdictOf(tip)).resolves.toBe('same');
  });

  it('sees a workflow added, changed, deleted, and renamed into or out of the folder', async () => {
    repo.write('.github/workflows/deploy.yml', 'on: push\n');
    await expect(verdictOf(repo.commit('add'))).resolves.toBe('changes');
    repo.git('reset', '-q', '--hard', base);
    repo.write('.github/workflows/ci.yml', 'on: [push, pull_request]\n');
    await expect(verdictOf(repo.commit('change'))).resolves.toBe('changes');
    repo.git('reset', '-q', '--hard', base);
    repo.remove('.github/workflows/ci.yml');
    await expect(verdictOf(repo.commit('delete'))).resolves.toBe('changes');
    repo.git('reset', '-q', '--hard', base);
    repo.move('.github/workflows/ci.yml', 'docs/ci.yml');
    await expect(verdictOf(repo.commit('rename out'))).resolves.toBe('changes');
    repo.git('reset', '-q', '--hard', base);
    repo.move('README.md', '.github/workflows/readme.yml');
    await expect(verdictOf(repo.commit('rename in'))).resolves.toBe('changes');
  });

  it('checks every new commit against its parent: a workflow added and taken out again in the same push is still a change', async () => {
    repo.write('.github/workflows/evil.yml', 'on: push\n');
    repo.commit('add');
    repo.remove('.github/workflows/evil.yml');
    const tip = repo.commit('take out');
    await expect(verdictOf(tip)).resolves.toBe('changes');
  });

  it('sees a merge commit that brings a workflow in from another line', async () => {
    repo.git('checkout', '-q', '-b', 'side');
    repo.write('.github/workflows/side.yml', 'on: push\n');
    const side = repo.commit('side workflow');
    repo.git('checkout', '-q', 'main');
    repo.write('src/b.ts', 'b\n');
    repo.commit('main work');
    repo.git('merge', '-q', '--no-edit', 'side');
    const tip = repo.git('rev-parse', 'HEAD');
    // GitHub has the side branch already: only main's new commits and the merge are in the pack
    await expect(verdictOf(tip, base, [base, side])).resolves.toBe('changes');
  });

  it('compares a new branch with the default branch’s tip, also when the push carries nothing (a commit GitHub has)', async () => {
    repo.write('.github/workflows/ci.yml', 'on: pull_request\n');
    const newer = repo.commit('newer workflow on main');
    // A new branch at the older commit: its workflow differs from main's tip
    const get = repo.gitHub([newer]);
    await expect(pushVerdict(get, [{ oldId: ZERO, newId: base }], repo.pack(base, [newer]), async () => newer)).resolves.toBe('changes');
    // And at main's tip itself: the same
    await expect(pushVerdict(repo.gitHub([newer]), [{ oldId: ZERO, newId: newer }], repo.pack(newer, [newer]), async () => newer)).resolves.toBe('same');
  });

  it('compares every new branch of one push with the same default tip, read once, even when main moves between them', async () => {
    repo.write('.github/workflows/ci.yml', 'on: pull_request\n');
    const newer = repo.commit('newer workflow on main');
    // x at A (base) and y at B (newer); main moves from A to B between the two comparisons
    const tips = [base, newer];
    const defaultTip = jest.fn(async () => tips.shift() ?? newer);
    const updates = [
      { oldId: ZERO, newId: base },
      { oldId: ZERO, newId: newer },
    ];
    // Both against A: y's workflow differs from A's (one tip per branch would have said "same" for both)
    await expect(pushVerdict(repo.gitHub([newer]), updates, repo.pack(newer, [newer]), defaultTip)).resolves.toBe('changes');
    expect(defaultTip).toHaveBeenCalledTimes(1);
    // Two new branches at the same, stable tip still go
    const stable = jest.fn(async () => newer);
    await expect(
      pushVerdict(repo.gitHub([newer]), [{ oldId: ZERO, newId: newer }, { oldId: ZERO, newId: newer }], repo.pack(newer, [newer]), stable)
    ).resolves.toBe('same');
    expect(stable).toHaveBeenCalledTimes(1);
  });

  it('is unsure when a delta’s base can’t be read, the pack is cut or bent, or the push was too big to read', async () => {
    repo.write('src/a.ts', 'export const a = 3;\n');
    const tip = repo.commit('code');
    await expect(verdictOf(tip, base, [base], { refuseTrees: true })).resolves.toBe('unsure');
    const pack = repo.pack(tip, [base]);
    await expect(pushVerdict(repo.gitHub([base]), [{ oldId: base, newId: tip }], pack.subarray(0, pack.length - 30), async () => base)).resolves.toBe('unsure');
    await expect(pushVerdict(repo.gitHub([base]), [{ oldId: base, newId: tip }], Buffer.from('PACK nonsense'), async () => base)).resolves.toBe('unsure');
    await expect(pushVerdict(repo.gitHub([base]), [{ oldId: base, newId: tip }], null, async () => base)).resolves.toBe('unsure');
  });

  it('is unsure when the root .github is a symlink (what it points at can’t be read), and sees a .github folder turned into a file', async () => {
    rmSync(join(repo.dir, '.github'), { recursive: true, force: true });
    repo.write('ci/workflows/ci.yml', 'on: push\n');
    symlinkSync('ci', join(repo.dir, '.github'));
    // The folder becomes a symlink
    const linked = repo.commit('symlinked .github');
    await expect(verdictOf(linked)).resolves.toBe('unsure');
    // A symlinked .github already on GitHub, its target's workflow edited: still not sure
    repo.write('ci/workflows/ci.yml', 'on: [push, pull_request]\n');
    const edited = repo.commit('edit through the symlink');
    await expect(verdictOf(edited, linked, [linked])).resolves.toBe('unsure');
    repo.git('reset', '-q', '--hard', base);
    rmSync(join(repo.dir, '.github'), { recursive: true, force: true });
    repo.write('.github', 'not a folder\n');
    await expect(verdictOf(repo.commit('.github as a file'))).resolves.toBe('changes');
  });

  it('is not sure of a deleted branch (the relay refuses every delete before reading the push)', async () => {
    await expect(pushVerdict(repo.gitHub([base]), [{ oldId: base, newId: ZERO }], repo.pack(base, [base]), async () => base)).resolves.toBe('unsure');
  });

  it('is unsure when a tip is in neither the pack nor GitHub', async () => {
    await expect(pushVerdict(repo.gitHub([base]), [{ oldId: base, newId: 'e'.repeat(40) }], repo.pack(base, [base]), async () => base)).resolves.toBe('unsure');
  });

  it('puts a tree together after GitHub had no copy of it, when a later base completes the pack’s chain of deltas', async () => {
    // A hand-made pack: tree X is a delta of tree B, which is itself in the pack as a delta of tree E (GitHub has E). Reading X first asks
    // GitHub for B too (it has none); E then completes B and X. B, read next, must come from the pack, not from that earlier miss
    const hash = (type: string, data: Buffer) => createHash('sha1').update(Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data])).digest('hex');
    const treeOf = (blob: string) => Buffer.concat([Buffer.from('100644 a.txt\0'), Buffer.from(blob.repeat(40), 'hex')]);
    const [treeE, treeB, treeX] = [treeOf('c'), treeOf('d'), treeOf('e')];
    const [e, b, x] = [hash('tree', treeE), hash('tree', treeB), hash('tree', treeX)];
    const commitText = (tree: string, parent: string) => Buffer.from(`tree ${tree}\nparent ${parent}\nauthor a <a@a> 0 +0000\ncommitter a <a@a> 0 +0000\n\nm\n`);
    const onGitHub = 'f'.repeat(40);
    const first = commitText(x, onGitHub);
    const firstId = hash('commit', first);
    const second = commitText(b, firstId);
    const secondId = hash('commit', second);
    const varint = (n: number) => {
      const out: number[] = [];
      do {
        let byte = n & 0x7f;
        n >>>= 7;
        if (n) byte |= 0x80;
        out.push(byte);
      } while (n);
      return Buffer.from(out);
    };
    // A delta that inserts the whole result (valid git, whatever the base holds)
    const deltaOf = (base: Buffer, result: Buffer) => Buffer.concat([varint(base.length), varint(result.length), Buffer.from([result.length]), result]);
    const header = (type: number, size: number) => {
      const out = [(type << 4) | (size & 15) | (size > 15 ? 0x80 : 0)];
      for (let rest = size >>> 4; rest; rest >>>= 7) out.push((rest & 0x7f) | (rest >>> 7 ? 0x80 : 0));
      return Buffer.from(out);
    };
    const whole = (type: number, data: Buffer) => Buffer.concat([header(type, data.length), deflateSync(data)]);
    const refDelta = (baseId: string, delta: Buffer) => Buffer.concat([header(7, delta.length), Buffer.from(baseId, 'hex'), deflateSync(delta)]);
    const body = Buffer.concat([
      Buffer.from('PACK'),
      Buffer.from([0, 0, 0, 2, 0, 0, 0, 4]),
      whole(1, first),
      whole(1, second),
      refDelta(b, deltaOf(treeB, treeX)),
      refDelta(e, deltaOf(treeE, treeB)),
    ]);
    const pack = Buffer.concat([body, createHash('sha1').update(body).digest()]);
    const asked: string[] = [];
    const github = (async (path: string) => {
      asked.push(path);
      if (path === `/git/commits/${onGitHub}`) return answer(200, { sha: onGitHub, tree: { sha: e }, parents: [] });
      if (path === `/git/trees/${e}`) return answer(200, { sha: e, truncated: false, tree: [{ path: 'a.txt', mode: '100644', sha: 'c'.repeat(40) }] });
      return answer(404, { message: 'Not Found' });
    }) as RepoGet;
    await expect(pushVerdict(github, [{ oldId: onGitHub, newId: secondId }], pack, async () => onGitHub)).resolves.toBe('same');
    // GitHub was asked for B once (the miss), never again once the pack had it
    expect(asked.filter((path) => path === `/git/trees/${b}`)).toHaveLength(1);
  });

  it('is not sure when the pack asked for more than may be put together (a base that did not fit leaves trees unread), even if what was compared agrees', async () => {
    repo.write('src/a.ts', `${'// padding line for a delta\n'.repeat(80)}export const a = 4;\n`);
    const tip = repo.commit('code only');
    await expect(verdictOf(tip)).resolves.toBe('same');
    const real = PackObjects.read.bind(PackObjects);
    // The pack ran out of budget only after every read was answered: the verdict's own last look at it (not the pack's own reads) sees it
    const spy = jest.spyOn(PackObjects, 'read').mockImplementation((pack) => {
      const objects = real(pack);
      if (objects) Object.defineProperty(objects, 'over', { get: () => (new Error().stack ?? '').split('\n')[2]?.includes('workflow-change') ?? false, set: () => undefined });
      return objects;
    });
    try {
      await expect(verdictOf(tip)).resolves.toBe('unsure');
    } finally {
      spy.mockRestore();
    }
  });

  it('works out a root once however many commits share it, and asks GitHub for its tree once', async () => {
    const github = repo.gitHub([base]);
    let tip = base;
    for (let i = 0; i < 5; i += 1) {
      repo.write(`file-${i}.txt`, `changed ${i}\n`);
      tip = repo.commit(`only a file ${i}`);
    }
    const baseRoot = repo.git('rev-parse', `${base}^{tree}`);
    await expect(pushVerdict(github, [{ oldId: base, newId: tip }], repo.pack(tip, [base]), async () => base)).resolves.toBe('same');
    expect(github.mock.calls.filter(([path]) => path === `/git/trees/${baseRoot}`).length).toBeLessThanOrEqual(1);
  });

  it('passes a token GitHub turned away on, never as unsure', async () => {
    repo.write('src/a.ts', 'x\n');
    const tip = repo.commit('code');
    await expect(pushVerdict(repo.gitHub([base], { status401: true } as never), [{ oldId: base, newId: tip }], repo.pack(tip, [base]), async () => base)).rejects.toBeInstanceOf(WorkflowReadRefused);
  });
});

describe('Make a branch from another commit', () => {
  it('reads a .github folder shared by several roots once, and still sees its root name change only in case', async () => {
    const [lower, upper, other, folder, flows] = ['1', '2', '3', '4', '5'].map((digit) => digit.repeat(40));
    const roots: Record<string, { name: string; extra: string }> = { a: { name: '.github', extra: 'c' }, b: { name: '.GitHub', extra: 'c' }, c: { name: '.github', extra: 'd' } };
    const rootIds: Record<string, string> = { a: lower, b: upper, c: other };
    const asked: string[] = [];
    const get = (async (path: string) => {
      asked.push(path);
      const commit = /^\/git\/commits\/([abc])\1{39}$/.exec(path);
      if (commit) return answer(200, { sha: commit[1].repeat(40), tree: { sha: rootIds[commit[1]] }, parents: [] });
      for (const [key, id] of Object.entries(rootIds)) {
        if (path === `/git/trees/${id}`) return answer(200, { sha: id, truncated: false, tree: [{ path: roots[key].name, mode: '040000', sha: folder }, { path: 'README.md', mode: '100644', sha: roots[key].extra.repeat(40) }] });
      }
      if (path === `/git/trees/${folder}`) return answer(200, { sha: folder, truncated: false, tree: [{ path: 'workflows', mode: '040000', sha: flows }, { path: 'dependabot.yml', mode: '100644', sha: 'e'.repeat(40) }] });
      return answer(404, { message: 'Not Found' });
    }) as RepoGet;
    // Only the root's name changed case: a change (GitHub reads .github in any case, but the line keeps the root's own name)
    await expect(newBranchVerdict(get, 'b'.repeat(40), 'a'.repeat(40))).resolves.toBe('changes');
    // Another file changed, the same .github: the same workflows
    await expect(newBranchVerdict(get, 'c'.repeat(40), 'a'.repeat(40))).resolves.toBe('same');
  });

  it('compares where it starts with the default branch’s tip', async () => {
    const repo = new Repo();
    try {
      repo.write('.github/workflows/ci.yml', 'on: push\n');
      const old = repo.commit('old');
      repo.write('.github/workflows/ci.yml', 'on: pull_request\n');
      const tip = repo.commit('tip');
      repo.write('README.md', 'more\n');
      const later = repo.commit('later, same workflows');
      await expect(newBranchVerdict(repo.gitHub([later]), old, later)).resolves.toBe('changes');
      await expect(newBranchVerdict(repo.gitHub([later]), tip, later)).resolves.toBe('same');
      // GitHub can't show one of them: unsure
      await expect(newBranchVerdict(repo.gitHub([later]), 'f'.repeat(40), later)).resolves.toBe('unsure');
    } finally {
      repo.close();
    }
  });
});

/** `git merge-tree --write-tree` (the test merge these tests stand in for) came in git 2.38: say so plainly, rather than fail with a git usage error. */
function requireGit(major: number, minor: number) {
  const version = /git version (\d+)\.(\d+)/.exec(execFileSync('git', ['--version'], { encoding: 'utf8' }));
  if (!version || Number(version[1]) < major || (Number(version[1]) === major && Number(version[2]) < minor)) {
    throw new Error(`These tests need git ${major}.${minor} or newer (merge-tree --write-tree); this machine has ${version?.[0] ?? 'no git'}. Upgrade git to run them.`);
  }
}

describe('Merge a pull request', () => {
  let repo: Repo;
  let base: string;
  beforeAll(() => requireGit(2, 38));
  beforeEach(() => {
    repo = new Repo();
    repo.write('README.md', 'hello\n');
    repo.write('.github/workflows/ci.yml', 'on: push\n');
    base = repo.commit('base');
  });
  afterEach(() => repo.close());

  /** GitHub's test merge of `head` onto main as it is: first parent main, second parent the head. */
  const testMerge = (head: string, onto = repo.git('rev-parse', 'main')) => {
    const tree = repo.git('merge-tree', '--write-tree', onto, head).split('\n')[0];
    return repo.git('commit-tree', tree, '-p', onto, '-p', head, '-m', 'test merge');
  };

  /** GitHub with pull request 7 from `head` onto main, its test merge `merged`; the base branch tip is `tip` (main now, unless told). */
  const withPull = (head: string, merged: string | null, options: { tip?: string; mergeable?: boolean | null; later?: string } = {}) => {
    const tip = options.tip ?? repo.git('rev-parse', 'main');
    const exists = (id: string) => spawnSync('git', ['cat-file', '-e', id], { cwd: repo.dir }).status === 0;
    const plain = repo.gitHub([...(merged ? [merged] : []), ...(options.later ? [options.later] : []), head, tip].filter(exists));
    const asked: string[] = [];
    let reads = 0;
    const get = (async (path: string) => {
      asked.push(path);
      if (path === '/pulls/7') {
        reads += 1;
        // GitHub still making the test merge on the first read, when told to have it `later`
        const now = options.later && reads > 1 ? options.later : merged;
        const mergeable = options.mergeable === undefined ? (now ? true : null) : options.mergeable;
        return answer(200, { head: { sha: head }, base: { ref: 'main', sha: base }, merge_commit_sha: now, mergeable });
      }
      if (path === '/git/ref/heads/main') return answer(200, { object: { sha: tip } });
      const sides = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?per_page=1$/.exec(path);
      if (sides) return answer(200, { merge_base_commit: { sha: repo.git('merge-base', sides[1], sides[2]) } });
      const commit = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path);
      if (commit && (commit[1] === merged || commit[1] === options.later) && exists(commit[1])) {
        const parents = repo.git('rev-list', '--parents', '-n', '1', commit[1]).split(' ').slice(1);
        return answer(200, { sha: commit[1], tree: { sha: repo.git('rev-parse', `${commit[1]}^{tree}`) }, parents: parents.map((sha) => ({ sha })) });
      }
      return plain(path);
    }) as RepoGet;
    return { get, asked };
  };

  it('judges GitHub’s test merge against the base it merged onto, and keeps the head it pins', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('src/a.ts', 'a\n');
    const code = repo.commit('code only');
    repo.write('.github/workflows/deploy.yml', 'on: push\n');
    const workflow = repo.commit('adds a workflow');
    repo.git('checkout', '-q', 'main');
    const one = withPull(code, testMerge(code));
    const tip = { ref: 'main', tip: repo.git('rev-parse', 'main') };
    await expect(mergeVerdict(one.get, 7)).resolves.toEqual({ verdict: 'same', head: code, base: tip });
    await expect(mergeVerdict(withPull(workflow, testMerge(workflow)).get, 7)).resolves.toEqual({ verdict: 'changes', head: workflow, base: tip });
    // No list of files is read: a list is of the pull request "now", not of the head the merge pins (compare only for its merge base)
    expect(one.asked.some((path) => path.includes('/files'))).toBe(false);
  });

  it('does not count a workflow the base branch changed since the pull request left it', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('src/a.ts', 'a\n');
    const head = repo.commit('code only');
    repo.git('checkout', '-q', 'main');
    repo.write('.github/workflows/ci.yml', 'on: [push, pull_request]\n');
    repo.commit('main changed its workflow');
    await expect(mergeVerdict(withPull(head, testMerge(head)).get, 7)).resolves.toMatchObject({ verdict: 'same', head });
  });

  it('counts a workflow change the pull request makes even when the base already holds it, so a later revert on the base can’t let it in', async () => {
    // The head changes the workflow; main took the same change on its own (a cherry-pick), so the test merge changes nothing on main now.
    // Were main to revert it before the merge (GitHub's merge can't pin the base), merging would bring it back: it is a change
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('.github/workflows/ci.yml', 'on: [push, pull_request]\n');
    const head = repo.commit('changes the workflow');
    repo.git('checkout', '-q', 'main');
    repo.write('README.md', 'main moved on\n');
    repo.commit('main moves on');
    repo.git('cherry-pick', head);
    const merged = testMerge(head);
    expect(repo.git('rev-parse', `${merged}^{tree}`)).toBe(repo.git('rev-parse', 'main^{tree}'));
    await expect(mergeVerdict(withPull(head, merged).get, 7)).resolves.toEqual({ verdict: 'changes', head, base: { ref: 'main', tip: repo.git('rev-parse', 'main') } });
  });

  it('answers a refused read of the pull request as a refusal (a way in, or the rate limit), never as unsure', async () => {
    const notFound = (async () => answer(404, { message: 'Not Found' })) as RepoGet;
    await expect(mergeVerdict(notFound, 7)).rejects.toBeInstanceOf(WorkflowReadDenied);
    const forbidden = (async () => answer(403, { message: 'Resource not accessible by integration' })) as RepoGet;
    await expect(mergeVerdict(forbidden, 7)).rejects.toBeInstanceOf(WorkflowReadDenied);
    const limited = (async () => ({ ...answer(403, { message: 'API rate limit exceeded' }), rateLimited: true })) as RepoGet;
    await expect(mergeVerdict(limited, 7)).rejects.toMatchObject({ answer: { rateLimited: true } });
  });

  it('answers GitHub’s rate limit on any read of the merge (the test merge, the base) with the limit’s own refusal, never "still preparing"', async () => {
    const [head, merged, onto, root] = ['1', '2', '3', '4'].map((digit) => digit.repeat(40));
    const limited = { ...answer(403, { message: 'API rate limit exceeded' }), rateLimited: true };
    const pull = answer(200, { head: { sha: head }, base: { ref: 'main', sha: onto }, merge_commit_sha: merged, mergeable: true });
    const noWait = async () => undefined;
    // The base branch's tip can't be read for the limit
    const tipLimited = (async (path: string) => {
      if (path === '/pulls/7') return pull;
      if (path === `/git/commits/${merged}`) return answer(200, { sha: merged, tree: { sha: root }, parents: [{ sha: onto }, { sha: head }] });
      if (path === '/git/ref/heads/main') return limited;
      return answer(404, { message: 'Not Found' });
    }) as RepoGet;
    await expect(mergeVerdict(tipLimited, 7, noWait)).rejects.toMatchObject({ answer: { rateLimited: true } });
    // The test merge itself can't be read for the limit
    const commitLimited = (async (path: string) => (path === '/pulls/7' ? pull : limited)) as RepoGet;
    await expect(mergeVerdict(commitLimited, 7, noWait)).rejects.toBeInstanceOf(WorkflowReadDenied);
  });

  it('sees a workflow put back by a head that merges older base commits in (a merge base alone could hide it)', async () => {
    // main: base -> A (changes the workflow); the head started at base, reverted nothing, and merged A in, then put the old workflow back
    repo.write('.github/workflows/ci.yml', 'on: [push, pull_request]\n');
    const a = repo.commit('main changes its workflow');
    repo.git('checkout', '-q', '-b', 'feature', base);
    repo.write('src/a.ts', 'a\n');
    repo.commit('code');
    repo.git('merge', '-q', '--no-edit', a);
    repo.write('.github/workflows/ci.yml', 'on: push\n');
    const head = repo.commit('puts the old workflow back');
    repo.git('checkout', '-q', 'main');
    await expect(mergeVerdict(withPull(head, testMerge(head)).get, 7)).resolves.toMatchObject({ verdict: 'changes' });
  });

  it('sees a workflow moved out of the folder', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.move('.github/workflows/ci.yml', 'docs/ci.yml');
    const head = repo.commit('rename out');
    repo.git('checkout', '-q', 'main');
    await expect(mergeVerdict(withPull(head, testMerge(head)).get, 7)).resolves.toMatchObject({ verdict: 'changes' });
  });

  it('says GitHub is still preparing the merge when its test merge is missing, of another head, or on an older base tip, after reading again', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('.github/workflows/ci.yml', 'on: pull_request\n');
    const old = repo.commit('change');
    repo.write('src/b.ts', 'b\n');
    const head = repo.commit('more');
    repo.git('checkout', '-q', 'main');
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    const none = withPull(head, null);
    await expect(mergeVerdict(none.get, 7, wait)).resolves.toEqual({ verdict: 'unsure', head, why: 'preparing' });
    // Read again after each short wait, then no more
    expect(none.asked.filter((path) => path === '/pulls/7')).toHaveLength(MERGE_WAITS_MS.length + 1);
    expect(waits).toEqual([...MERGE_WAITS_MS]);
    await expect(mergeVerdict(withPull(head, testMerge(old)).get, 7, wait)).resolves.toMatchObject({ verdict: 'unsure', why: 'preparing' });
    const merged = testMerge(head);
    repo.write('src/c.ts', 'c\n');
    const moved = repo.commit('main moved on');
    await expect(mergeVerdict(withPull(head, merged, { tip: moved }).get, 7, wait)).resolves.toMatchObject({ verdict: 'unsure', why: 'preparing' });
  });

  it('judges the test merge once GitHub has made it on a later read', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('.github/workflows/ci.yml', 'on: pull_request\n');
    const head = repo.commit('change');
    repo.git('checkout', '-q', 'main');
    await expect(mergeVerdict(withPull(head, null, { later: testMerge(head) }).get, 7, async () => undefined)).resolves.toMatchObject({ verdict: 'changes', head });
  });

  it('says so when GitHub says the pull request can’t merge, is plainly unsure when a commit can’t be read, and passes a refused token on', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('src/a.ts', 'a\n');
    const head = repo.commit('code');
    repo.git('checkout', '-q', 'main');
    await expect(mergeVerdict(withPull(head, null, { mergeable: false }).get, 7, async () => undefined)).resolves.toEqual({ verdict: 'unsure', head, why: 'conflict' });
    await expect(mergeVerdict(withPull(head, 'e'.repeat(40)).get, 7, async () => undefined)).resolves.toEqual({ verdict: 'unsure', head });
    const refused = (async () => answer(401, { message: 'Bad credentials' })) as RepoGet;
    await expect(mergeVerdict(refused, 7)).rejects.toBeInstanceOf(WorkflowReadRefused);
  });

  it('sees a workflow put back when the head and the base cross-merged each other (two merge bases)', async () => {
    // Two lines from base, each merging the other's first commit: criss-cross, so git (and GitHub) have two merge bases
    repo.git('checkout', '-q', '-b', 'x', base);
    repo.write('x.txt', 'x\n');
    const x1 = repo.commit('x1');
    repo.git('checkout', '-q', '-b', 'y', base);
    repo.write('.github/workflows/ci.yml', 'on: [push, pull_request]\n');
    const y1 = repo.commit('y1 changes the workflow');
    repo.git('checkout', '-q', 'x');
    repo.git('merge', '-q', '--no-edit', y1);
    repo.git('checkout', '-q', 'y');
    repo.git('merge', '-q', '--no-edit', x1);
    const mainTip = repo.git('rev-parse', 'HEAD');
    repo.git('branch', '-f', 'main', mainTip);
    repo.git('checkout', '-q', 'x');
    // The head puts the old workflow back
    repo.write('.github/workflows/ci.yml', 'on: push\n');
    const head = repo.commit('puts the old workflow back');
    repo.git('checkout', '-q', 'main');
    expect(repo.git('merge-base', '--all', mainTip, head).split('\n')).toHaveLength(2);
    await expect(mergeVerdict(withPull(head, testMerge(head, mainTip)).get, 7)).resolves.toMatchObject({ verdict: 'changes', head });
  });
});
