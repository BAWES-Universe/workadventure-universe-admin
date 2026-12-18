import crypto from 'crypto';
import { appJwt, buildManifest, installUrl, OWN_KEY_PAGE } from '@/lib/github/app';
import { gitHubRequest, isRateLimited } from '@/lib/github/api';
import { GITHUB_TOOLS, runGitHubTool } from '@/lib/github/tools';

/** A pretend GitHub: each call is matched by method and path, in order, and every call is kept to look at. */
function fakeGitHub(routes: [string, string, number, unknown, Record<string, string>?][]) {
  const calls: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, url, headers, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const index = routes.findIndex(([m, path]) => m === method && url.endsWith(path));
    if (index < 0) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    const [, , status, body, extra] = routes.splice(index, 1)[0];
    return new Response(status === 204 ? null : typeof body === 'string' ? body : JSON.stringify(body), { status, headers: extra });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("the form GitHub's Create page is filled in with", () => {
  const manifest = buildManifest('https://orbit.example');

  it('sends people back to Orbit, signs in on its own (not at install) and asks about installs on update too', () => {
    expect(manifest.name).toBe('BAWES Universe');
    expect(manifest.public).toBe(true);
    expect(manifest.callback_urls).toEqual(['https://orbit.example/api/github/callback']);
    expect(manifest.setup_url).toBe('https://orbit.example/api/github/installed');
    expect(manifest.redirect_url).toBe('https://orbit.example/api/admin/github-app/created');
    expect(manifest.request_oauth_on_install).toBe(false);
    expect(manifest.setup_on_update).toBe(true);
    expect(manifest.hook_attributes).toEqual({ url: 'https://orbit.example/api/github/webhook', active: true });
  });

  it('asks for what a Brick needs to work on code, and nothing about people or the organization itself', () => {
    expect(manifest.default_permissions).toEqual({
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      workflows: 'write',
      actions: 'write',
      administration: 'write',
      checks: 'read',
      statuses: 'read',
      metadata: 'read',
    });
  });

  it('links to the install page with a state, and to a classic key page filled in', () => {
    expect(installUrl({ slug: 'bawes-universe' }, 'abc')).toBe('https://github.com/apps/bawes-universe/installations/new?state=abc');
    expect(OWN_KEY_PAGE).toBe('https://github.com/settings/tokens/new?scopes=repo,workflow,read:org&description=Universe');
  });
});

describe("the app's own short token", () => {
  it('is an RS256 token GitHub can check with the app’s public key, issued a minute early and good for under ten minutes', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const now = 1_800_000_000_000;
    const token = appJwt({ appId: 42, pem }, now);
    const [head, payload, signature] = token.split('.');
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    expect(claims).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: '42' });
    expect(crypto.createVerify('RSA-SHA256').update(`${head}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });
});

describe('what a Brick can do on GitHub', () => {
  it('says which tools only look, and has no tool that deletes a repository, a branch or a tag', () => {
    const names = GITHUB_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.some((name) => /delete|remove|tag/.test(name))).toBe(false);
    const looks = GITHUB_TOOLS.filter((tool) => tool.annotations.readOnlyHint).map((tool) => tool.name);
    expect(looks).toEqual(expect.arrayContaining(['github_read_file', 'github_ci_status', 'github_ci_job_log', 'github_list_repos']));
    expect(looks).not.toContain('github_merge_pull_request');
    expect(GITHUB_TOOLS.find((tool) => tool.name === 'github_merge_pull_request')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    // Changing an issue can clear its text or labels, so it is marked as one that can destroy (a Brick asks first before changing someone's issue)
    expect(GITHUB_TOOLS.find((tool) => tool.name === 'github_update_issue')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(GITHUB_TOOLS.find((tool) => tool.name === 'github_rerun_ci')?.annotations).toMatchObject({ destructiveHint: false });
  });

  it('calls only api.github.com, with the person’s token', async () => {
    const github = fakeGitHub([['GET', '/user', 200, { login: 'khalid', name: 'Khalid', html_url: 'https://github.com/khalid' }]]);
    const result = await runGitHubTool('ghu_token', 'github_whoami', {}, github.impl);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual({ login: 'khalid', name: 'Khalid', url: 'https://github.com/khalid' });
    expect(github.calls[0].url).toBe('https://api.github.com/user');
    expect(github.calls[0].headers.Authorization).toBe('Bearer ghu_token');
  });

  it('refuses a repository that is not owner/name before asking GitHub', async () => {
    const github = fakeGitHub([]);
    const result = await runGitHubTool('t', 'github_get_repo', { repo: '../../user' }, github.impl);
    expect(result).toEqual({ text: 'Give the repository as owner/name.', isError: true, changedNothing: true });
    expect(github.calls).toHaveLength(0);
  });

  it('refuses a file path or branch with a . or .. part before asking GitHub (it would step out to another repository)', async () => {
    const github = fakeGitHub([]);
    for (const args of [
      { repo: 'o/r', path: '../../other/repo/contents/x' },
      { repo: 'o/r', path: 'src/./a.ts' },
    ]) {
      const result = await runGitHubTool('t', 'github_read_file', args, github.impl);
      expect(result.isError).toBe(true);
      expect(result.changedNothing).toBe(true);
      expect(result.text).toMatch(/may not have \. or \.\. in it/);
    }
    for (const branch of ['main/../../x', '..']) {
      const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch, message: 'm', files: [{ path: 'a.txt', content: 'A' }] }, github.impl);
      expect(result).toMatchObject({ isError: true, text: 'A branch name may not have . or .. in it.' });
    }
    expect(github.calls).toHaveLength(0);
  });

  it('refuses a repository named . or .. (it would step out of /repos) but keeps names with dots in them', async () => {
    const github = fakeGitHub([['GET', '/repos/o/.github', 200, { full_name: 'o/.github', default_branch: 'main', private: false, description: null }]]);
    for (const repo of ['o/.', 'o/..']) {
      expect(await runGitHubTool('t', 'github_get_repo', { repo }, github.impl)).toEqual({ text: 'Give the repository as owner/name.', isError: true, changedNothing: true });
    }
    expect(github.calls).toHaveLength(0);
    expect((await runGitHubTool('t', 'github_get_repo', { repo: 'o/.github' }, github.impl)).isError).toBe(false);
  });

  it('keeps a name that only has dots in it, like .github or a..b', async () => {
    const github = fakeGitHub([['GET', '/repos/o/r/contents/.github/a..b.yml', 200, { type: 'file', encoding: 'base64', content: Buffer.from('x').toString('base64') }]]);
    const result = await runGitHubTool('t', 'github_read_file', { repo: 'o/r', path: '.github/a..b.yml' }, github.impl);
    expect(result).toEqual({ text: 'x', isError: false, changedNothing: true });
  });

  it('says GitHub is limiting how often it is asked for a rate-limited 403, with no card (no denied)', async () => {
    const github = fakeGitHub([['GET', '/repos/o/r', 403, { message: 'API rate limit exceeded for user ID 1.' }, { 'x-ratelimit-remaining': '0' }]]);
    const result = await runGitHubTool('t', 'github_get_repo', { repo: 'o/r' }, github.impl);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/limiting how often/);
    expect(result).not.toHaveProperty('denied');
    const plain = fakeGitHub([['GET', '/repos/o/r', 403, { message: 'Resource not accessible by integration' }]]);
    expect(await runGitHubTool('t', 'github_get_repo', { repo: 'o/r' }, plain.impl)).toMatchObject({ isError: true, denied: 403 });
  });

  it('reads a file as text', async () => {
    const github = fakeGitHub([['GET', '/repos/o/r/contents/src/a%20b.ts?ref=dev', 200, { type: 'file', encoding: 'base64', content: Buffer.from('hello').toString('base64') }]]);
    const result = await runGitHubTool('t', 'github_read_file', { repo: 'o/r', path: '/src/a b.ts', ref: 'dev' }, github.impl);
    expect(result).toEqual({ text: 'hello', isError: false, changedNothing: true });
  });

  it('commits files in one commit on an existing branch, never forcing it', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/git/ref/heads/feature/x', 200, { object: { sha: 'parent' } }],
      ['GET', '/repos/o/r/git/commits/parent', 200, { tree: { sha: 'tree0' } }],
      ['GET', '/repos/o/r/git/trees/tree0?recursive=1', 200, { tree: [{ path: 'run.sh', mode: '100755', type: 'blob' }, { path: 'a.txt', mode: '100644', type: 'blob' }] }],
      ['POST', '/repos/o/r/git/trees', 201, { sha: 'a'.repeat(40) }],
      ['POST', '/repos/o/r/git/commits', 201, { sha: 'c'.repeat(40), html_url: 'https://github.com/o/r/commit/c1' }],
      ['PATCH', '/repos/o/r/git/refs/heads/feature/x', 200, { ref: 'refs/heads/feature/x', object: { sha: 'c'.repeat(40) } }],
    ]);
    const files = [
      { path: 'a.txt', content: 'A' },
      { path: 'old.txt', delete: true },
      { path: 'run.sh', content: '#!/bin/sh' },
      { path: 'new.sh', content: '#!/bin/sh', executable: true },
    ];
    const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'feature/x', message: 'Add', files }, github.impl);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ branch: 'feature/x', commit: 'c'.repeat(40), newBranch: false, files: 4 });
    // An executable that is changed stays executable; a new script is executable when asked
    expect(github.calls[3].body).toEqual({
      base_tree: 'tree0',
      tree: [
        { path: 'a.txt', mode: '100644', type: 'blob', content: 'A' },
        { path: 'old.txt', mode: '100644', type: 'blob', sha: null },
        { path: 'run.sh', mode: '100755', type: 'blob', content: '#!/bin/sh' },
        { path: 'new.sh', mode: '100755', type: 'blob', content: '#!/bin/sh' },
      ],
    });
    expect(github.calls[4].body).toEqual({ message: 'Add', tree: 'a'.repeat(40), parents: ['parent'] });
    expect(github.calls[5].body).toEqual({ sha: 'c'.repeat(40), force: false });
  });

  it('makes the branch from the default branch when it is new', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/git/ref/heads/new', 404, { message: 'Not Found' }],
      ['GET', '/repos/o/r', 200, { default_branch: 'main' }],
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: 'm' } }],
      ['GET', '/repos/o/r/git/commits/m', 200, { tree: { sha: 't' } }],
      ['POST', '/repos/o/r/git/trees', 201, { sha: 'a'.repeat(40) }],
      ['POST', '/repos/o/r/git/commits', 201, { sha: 'c'.repeat(40) }],
      ['GET', '/repos/o/r/git/trees/t?recursive=1', 200, { tree: [] }],
      ['POST', '/repos/o/r/git/refs', 201, { ref: 'refs/heads/new', object: { sha: 'c'.repeat(40) } }],
    ]);
    const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'new', message: 'm', files: [{ path: 'x', content: '' }] }, github.impl);
    expect(JSON.parse(result.text)).toMatchObject({ newBranch: true });
    expect(github.calls[7].body).toEqual({ ref: 'refs/heads/new', sha: 'c'.repeat(40) });
  });

  it('never writes inside .git or outside the repository', async () => {
    for (const [path, said] of [
      ['.git/config', '.git/config cannot be written.'],
      ['a/../../b', 'a/../../b is not a file path.'],
      ['./x', './x is not a file path.'],
    ]) {
      const github = fakeGitHub([]);
      const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'b', message: 'm', files: [{ path, content: 'x' }] }, github.impl);
      expect(result).toEqual({ text: said, isError: true, changedNothing: true });
      // Turned down before GitHub is asked anything
      expect(github.calls).toHaveLength(0);
    }
  });

  it('keeps a script executable in a repository too big for one tree answer, reading only the folders it needs', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: 'parent' } }],
      ['GET', '/repos/o/r/git/commits/parent', 200, { tree: { sha: 'root' } }],
      ['GET', '/repos/o/r/git/trees/root?recursive=1', 200, { tree: [{ path: 'README.md', mode: '100644', type: 'blob' }], truncated: true }],
      ['GET', '/repos/o/r/git/trees/root', 200, { tree: [{ path: 'bin', mode: '040000', type: 'tree', sha: 'binTree' }, { path: 'README.md', mode: '100644', type: 'blob' }] }],
      ['GET', '/repos/o/r/git/trees/binTree', 200, { tree: [{ path: 'run', mode: '100755', type: 'blob' }, { path: 'link', mode: '120000', type: 'blob' }] }],
      ['POST', '/repos/o/r/git/trees', 201, { sha: 'a'.repeat(40) }],
      ['POST', '/repos/o/r/git/commits', 201, { sha: 'c'.repeat(40) }],
      ['PATCH', '/repos/o/r/git/refs/heads/main', 200, { ref: 'refs/heads/main', object: { sha: 'c'.repeat(40) } }],
    ]);
    const files = [
      { path: 'bin/run', content: 'x' },
      { path: 'bin/link', content: 'target' },
      { path: 'bin/new', content: 'y' },
      { path: 'docs/new.md', content: 'z' },
    ];
    const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'main', message: 'm', files }, github.impl);
    expect(result.isError).toBe(false);
    const posted = github.calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/trees'));
    expect((posted?.body as { tree: { path: string; mode: string }[] }).tree.map((entry) => [entry.path, entry.mode])).toEqual([
      ['bin/run', '100755'],
      ['bin/link', '120000'],
      ['bin/new', '100644'],
      ['docs/new.md', '100644'],
    ]);
    // Each folder is read once
    expect(github.calls.filter((call) => call.url.endsWith('/git/trees/binTree'))).toHaveLength(1);
  });

  it('writes nothing when it cannot tell which files are already there', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: 'parent' } }],
      ['GET', '/repos/o/r/git/commits/parent', 200, { tree: { sha: 'root' } }],
      ['GET', '/repos/o/r/git/trees/root?recursive=1', 502, { message: 'Server Error' }],
    ]);
    const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'main', message: 'm', files: [{ path: 'run.sh', content: 'x' }] }, github.impl);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('reading the files already there');
    expect(github.calls.some((call) => call.method !== 'GET')).toBe(false);
  });

  it.each([
    { tree: [{ type: 'blob', path: 'run.sh' }] },
    { tree: [{ type: 'tree', path: 'bin', mode: '040000' }] },
    { tree: [], truncated: 'false' },
  ])('never treats malformed Git tree metadata as an empty folder (%#)', async (tree) => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: 'parent' } }],
      ['GET', '/repos/o/r/git/commits/parent', 200, { tree: { sha: 'root' } }],
      ['GET', '/repos/o/r/git/trees/root?recursive=1', 200, tree],
    ]);
    const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'main', message: 'm', files: [{ path: 'run.sh', content: 'x' }] }, github.impl);
    expect(result).toMatchObject({ isError: true, unconfirmed: true, changedNothing: true });
    expect(github.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('still asks for a new sign-in when GitHub turns the token down in a step inside a tool', async () => {
    const github = fakeGitHub([['GET', '/repos/o/r/git/ref/heads/main', 401, { message: 'Bad credentials' }]]);
    const result = await runGitHubTool('t', 'github_write_files', { repo: 'o/r', branch: 'main', message: 'm', files: [{ path: 'a', content: 'x' }] }, github.impl);
    expect(result).toMatchObject({ isError: true, unauthorized: true });
  });

  it('turns down labels that are not all names, and never clears them by mistake', async () => {
    for (const tool of ['github_update_issue', 'github_create_issue']) {
      const github = fakeGitHub([]);
      const result = await runGitHubTool('t', tool, { repo: 'o/r', number: 7, title: 'T', labels: [123] }, github.impl);
      expect(result).toEqual({ text: 'labels must be a list of label names.', isError: true, changedNothing: true });
      expect(github.calls).toHaveLength(0);
    }
    // An empty list is asked for in so many words: it clears them
    const cleared = fakeGitHub([['PATCH', '/repos/o/r/issues/7', 200, { number: 7, state: 'open', html_url: 'https://github.com/o/r/issues/7' }]]);
    await runGitHubTool('t', 'github_update_issue', { repo: 'o/r', number: 7, labels: [] }, cleared.impl);
    expect(cleared.calls[0].body).toEqual({ labels: [] });
  });

  it('merges with the method asked', async () => {
    const github = fakeGitHub([['PUT', '/repos/o/r/pulls/7/merge', 200, { merged: true, sha: 'a'.repeat(40) }]]);
    const result = await runGitHubTool('t', 'github_merge_pull_request', { repo: 'o/r', number: 7, method: 'squash' }, github.impl);
    expect(JSON.parse(result.text)).toEqual({ merged: true, sha: 'a'.repeat(40) });
    expect(github.calls[0].body).toEqual({ merge_method: 'squash' });
  });

  it('reads the latest 30 comments even when the last page holds only one', async () => {
    const comment = (n: number) => ({ user: { login: 's' }, body: `c${n}`, created_at: '2026-11-14T00:00:00Z' });
    const { impl, calls } = fakeGitHub([
      ['GET', '/repos/acme/tools/issues/7', 200, { number: 7, title: 't', state: 'open', body: 'b', labels: [], user: { login: 's' }, html_url: 'https://github.com/acme/tools/issues/7', comments: 31 }],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=1', 200, Array.from({ length: 30 }, (_, i) => comment(i + 1))],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=2', 200, [comment(31)]],
    ]);
    const result = await runGitHubTool('ghu_x', 'github_get_issue', { repo: 'acme/tools', number: 7 }, impl);
    expect(result.unconfirmed).toBeUndefined();
    const read = JSON.parse(result.text) as { comments: { body: string }[] };
    expect(read.comments).toHaveLength(30);
    expect(read.comments[0].body).toBe('c2');
    expect(read.comments[29].body).toBe('c31');
    expect(calls).toHaveLength(3);
  });

  it('says the comments could not be read, rather than that there are none', async () => {
    const { impl } = fakeGitHub([
      ['GET', '/repos/acme/tools/issues/7', 200, { number: 7, title: 't', state: 'open', body: 'b', labels: [], user: { login: 's' }, html_url: 'https://github.com/acme/tools/issues/7', comments: 2 }],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=1', 503, { message: 'down' }],
    ]);
    const result = await runGitHubTool('ghu_x', 'github_get_issue', { repo: 'acme/tools', number: 7 }, impl);
    expect(result).toMatchObject({ isError: false, unconfirmed: true });
    const read = JSON.parse(result.text) as { comments: unknown[]; commentsUnavailable?: boolean };
    expect(read.comments).toEqual([]);
    expect(read.commentsUnavailable).toBe(true);
  });

  it('says the comments could not be read in full when one of the two pages it needs failed, and keeps the ones it got', async () => {
    const comment = (n: number) => ({ user: { login: 's' }, body: `c${n}`, created_at: '2026-11-14T00:00:00Z' });
    const issue = { number: 7, title: 't', state: 'open', body: 'b', labels: [], user: { login: 's' }, html_url: 'https://github.com/acme/tools/issues/7', comments: 31 };
    const read = async (routes: [string, string, number, unknown][]) => JSON.parse((await runGitHubTool('ghu_x', 'github_get_issue', { repo: 'acme/tools', number: 7 }, fakeGitHub(routes).impl)).text) as { comments: { body: string }[]; commentsUnavailable?: boolean };
    // The earlier page failed, the last read: only comment 31, and it is said
    const partial = await read([
      ['GET', '/repos/acme/tools/issues/7', 200, issue],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=1', 503, { message: 'down' }],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=2', 200, [comment(31)]],
    ]);
    expect(partial.comments.map((one) => one.body)).toEqual(['c31']);
    expect(partial.commentsUnavailable).toBe(true);
    // Both read: nothing is said
    const whole = await read([
      ['GET', '/repos/acme/tools/issues/7', 200, issue],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=1', 200, Array.from({ length: 30 }, (_, i) => comment(i + 1))],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=2', 200, [comment(31)]],
    ]);
    expect(whole.commentsUnavailable).toBeUndefined();
  });

  it('answers a token GitHub turned away part way through a read (files, comments, statuses) as turned away, so a refused key is forgotten', async () => {
    const pr = { number: 7, title: 't', state: 'open', head: { ref: 'f', sha: 'a'.repeat(40) }, base: { ref: 'main' }, user: { login: 's' } };
    const prRead = await runGitHubTool(
      'ghu_x',
      'github_get_pull_request',
      { repo: 'acme/tools', number: 7 },
      fakeGitHub([
        ['GET', '/repos/acme/tools/pulls/7', 200, pr],
        ['GET', '/repos/acme/tools/pulls/7/files?per_page=100', 401, { message: 'Bad credentials' }],
      ]).impl,
    );
    expect(prRead).toMatchObject({ isError: true, unauthorized: true, changedNothing: true });
    const issue = { number: 7, title: 't', state: 'open', body: 'b', labels: [], user: { login: 's' }, html_url: 'https://github.com/acme/tools/issues/7', comments: 2 };
    const issueRead = await runGitHubTool(
      'ghu_x',
      'github_get_issue',
      { repo: 'acme/tools', number: 7 },
      fakeGitHub([
        ['GET', '/repos/acme/tools/issues/7', 200, issue],
        ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=1', 401, { message: 'Bad credentials' }],
      ]).impl,
    );
    expect(issueRead).toMatchObject({ isError: true, unauthorized: true });
    const ciRead = await runGitHubTool(
      'ghu_x',
      'github_ci_status',
      { repo: 'acme/tools', ref: 'main' },
      fakeGitHub([
        ['GET', '/repos/acme/tools/commits/main/check-runs?per_page=100', 200, { check_runs: [] }],
        ['GET', '/repos/acme/tools/commits/main/status', 401, { message: 'Bad credentials' }],
      ]).impl,
    );
    expect(ciRead).toMatchObject({ isError: true, unauthorized: true });
    expect(ciRead.unconfirmed).toBeUndefined();
    // Turned away on the statuses while the checks were refused another way: still turned away
    const ciBoth = await runGitHubTool(
      'ghu_x',
      'github_ci_status',
      { repo: 'acme/tools', ref: 'main' },
      fakeGitHub([
        ['GET', '/repos/acme/tools/commits/main/check-runs?per_page=100', 403, { message: 'Resource not accessible by integration' }],
        ['GET', '/repos/acme/tools/commits/main/status', 401, { message: 'Bad credentials' }],
      ]).impl,
    );
    expect(ciBoth).toMatchObject({ isError: true, unauthorized: true });
    // Any other failed part is still just "not read"
    const partly = await runGitHubTool(
      'ghu_x',
      'github_get_pull_request',
      { repo: 'acme/tools', number: 7 },
      fakeGitHub([
        ['GET', '/repos/acme/tools/pulls/7', 200, pr],
        ['GET', '/repos/acme/tools/pulls/7/files?per_page=100', 503, { message: 'down' }],
      ]).impl,
    );
    expect(partly).toMatchObject({ isError: false, unconfirmed: true });
    expect((JSON.parse(partly.text) as { files: unknown }).files).toBe('not read');
  });

  it('says a repository search is unavailable when a later page could not be read, rather than that nothing matches', async () => {
    const repo = (n: number) => ({ full_name: `acme/r${n}`, private: false, default_branch: 'main', description: null, pushed_at: '2026-11-01T00:00:00Z' });
    const { impl } = fakeGitHub([
      ['GET', '/user/repos?per_page=100&sort=pushed', 200, Array.from({ length: 100 }, (_, i) => repo(i))],
      ['GET', '/user/repos?per_page=100&sort=pushed&page=2', 503, { message: 'down' }],
    ]);
    const result = await runGitHubTool('t', 'github_list_repos', { query: 'r250' }, impl);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/listing repositories/);
  });

  it('looks for a repository name beyond the first hundred, and keeps the one page when no name is asked', async () => {
    const repo = (n: number) => ({ full_name: `acme/r${n}`, private: false, default_branch: 'main', description: null, pushed_at: '2026-11-01T00:00:00Z' });
    const first = Array.from({ length: 100 }, (_, i) => repo(i));
    const wanted = fakeGitHub([
      ['GET', '/user/repos?per_page=100&sort=pushed', 200, first],
      ['GET', '/user/repos?per_page=100&sort=pushed&page=2', 200, [repo(250)]],
    ]);
    expect((JSON.parse((await runGitHubTool('t', 'github_list_repos', { query: 'r250' }, wanted.impl)).text) as { repo: string }[]).map((row) => row.repo)).toEqual(['acme/r250']);
    const plain = fakeGitHub([['GET', '/user/repos?per_page=100&sort=pushed', 200, first]]);
    await runGitHubTool('t', 'github_list_repos', {}, plain.impl);
    expect(plain.calls).toHaveLength(1);
  });

  it('clears an issue body when asked with an empty one', async () => {
    const { impl, calls } = fakeGitHub([['PATCH', '/repos/acme/tools/issues/7', 200, { number: 7, state: 'open', html_url: 'https://github.com/acme/tools/issues/7' }]]);
    const result = await runGitHubTool('ghu_x', 'github_update_issue', { repo: 'acme/tools', number: 7, body: '' }, impl);
    expect(result.isError).toBeFalsy();
    expect(calls[0].body).toEqual({ body: '' });
  });

  it('says plainly when GitHub no longer takes the sign-in', async () => {
    const github = fakeGitHub([['GET', '/user', 401, { message: 'Bad credentials' }]]);
    const result = await runGitHubTool('t', 'github_whoami', {}, github.impl);
    expect(result).toMatchObject({ isError: true, unauthorized: true });
  });

  it('marks a refusal on a repository (403 or 404) so Universe can look at why, and says only what GitHub said', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r', 404, { message: 'Not Found' }],
      ['GET', '/repos/o/s', 403, { message: 'Resource not accessible by integration' }],
    ]);
    const hidden = await runGitHubTool('t', 'github_get_repo', { repo: 'o/r' }, github.impl);
    expect(hidden).toMatchObject({ isError: true, denied: 404, changedNothing: true });
    expect(hidden.text).toBe('GitHub said no to reading the repository (404: Not Found).');
    const refused = await runGitHubTool('t', 'github_get_repo', { repo: 'o/s' }, github.impl);
    expect(refused).toMatchObject({ isError: true, denied: 403 });
  });

  it('keeps the mark when a step inside a tool is refused', async () => {
    const github = fakeGitHub([['GET', '/repos/o/r', 403, { message: 'Resource not accessible by integration' }]]);
    const result = await runGitHubTool('t', 'github_create_branch', { repo: 'o/r', branch: 'x' }, github.impl);
    expect(result).toMatchObject({ isError: true, denied: 403 });
  });

  it('makes the person’s own copy of a repository (a fork of its default branch), and checks a name given for it', async () => {
    const github = fakeGitHub([['POST', '/repos/o/r/forks', 202, { full_name: 'sara/r', html_url: 'https://github.com/sara/r' }]]);
    const result = await runGitHubTool('t', 'github_fork_repo', { repo: 'o/r' }, github.impl);
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ repo: 'sara/r', url: 'https://github.com/sara/r' });
    expect(github.calls[0].body).toEqual({ default_branch_only: true });
    const bad = await runGitHubTool('t', 'github_fork_repo', { repo: 'o/r', name: '../x' }, github.impl);
    expect(bad).toMatchObject({ isError: true, changedNothing: true });
  });

  it('reads the end of a CI log from where GitHub keeps it, without sending the token there', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/actions/jobs/9/logs', 302, '', { location: 'https://logs.example.net/job9?sig=1' }],
      ['GET', 'https://logs.example.net/job9?sig=1', 200, 'line 1\nline 2'],
    ]);
    const result = await runGitHubTool('t', 'github_ci_job_log', { repo: 'o/r', job_id: 9 }, github.impl);
    expect(result).toEqual({ text: 'line 1\nline 2', isError: false, changedNothing: true });
    expect(github.calls[1].headers.Authorization).toBeUndefined();
  });

  it.each([206, 408, 503])('keeps an unconfirmed CI log download (%i) separate from whether it changed anything', async (status) => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/actions/jobs/9/logs', 302, '', { location: 'https://logs.example.net/job9' }],
      ['GET', 'https://logs.example.net/job9', status, 'incomplete'],
    ]);
    const result = await runGitHubTool('t', 'github_ci_job_log', { repo: 'o/r', job_id: 9 }, github.impl);
    expect(result).toMatchObject({ isError: true, changedNothing: true, unconfirmed: true });
    expect(github.calls).toHaveLength(2);
  });

  it('makes a repository in an organization, or in the person’s own account', async () => {
    const org = fakeGitHub([
      ['GET', '/user', 200, { login: 'khalid' }],
      ['POST', '/orgs/BAWES-Universe/repos', 201, { full_name: 'BAWES-Universe/new', html_url: 'https://github.com/BAWES-Universe/new', default_branch: 'main' }],
    ]);
    await runGitHubTool('t', 'github_create_repo', { name: 'new', owner: 'BAWES-Universe' }, org.impl);
    expect(org.calls[1].body).toMatchObject({ name: 'new', private: true, auto_init: true });
    const mine = fakeGitHub([['POST', '/user/repos', 201, { full_name: 'khalid/new', html_url: 'https://github.com/khalid/new', default_branch: 'main' }]]);
    const result = await runGitHubTool('t', 'github_create_repo', { name: 'new', private: false }, mine.impl);
    expect(JSON.parse(result.text)).toMatchObject({ repo: 'khalid/new' });
    expect(mine.calls[0].body).toMatchObject({ private: false });
  });

  it('never makes a public repository from a private value that is not true or false', async () => {
    const github = fakeGitHub([]);
    for (const value of ['true', null, 1]) {
      const result = await runGitHubTool('t', 'github_create_repo', { name: 'new', private: value }, github.impl);
      expect(result).toEqual({ text: 'private must be true or false.', isError: true, changedNothing: true });
    }
    expect(github.calls).toHaveLength(0);
  });
});

describe('Run a workflow', () => {
  it('describes every tool with plain types only, never a list of types or a map of values (some model providers refuse those)', () => {
    const walk = (schema: unknown, path: string): string[] => {
      if (!schema || typeof schema !== 'object') return [];
      const node = schema as Record<string, unknown>;
      const here = [...(Array.isArray(node.type) ? [`${path}: a list of types`] : []), ...(node.additionalProperties && typeof node.additionalProperties === 'object' ? [`${path}: a map of values`] : [])];
      return [...here, ...Object.entries(node).flatMap(([key, value]) => walk(value, `${path}.${key}`))];
    };
    expect(GITHUB_TOOLS.flatMap((tool) => walk(tool.inputSchema, tool.name))).toEqual([]);
  });

  it('starts it with its inputs given as name and value pairs, or by name, each sent as text', async () => {
    for (const inputs of [[{ name: 'target', value: 'prod' }, { name: 'dry', value: 'false' }], { target: 'prod', dry: false }]) {
      const github = fakeGitHub([['POST', '/repos/acme/tools/actions/workflows/deploy.yml/dispatches', 204, null]]);
      const result = await runGitHubTool('ghu_x', 'github_run_workflow', { repo: 'acme/tools', workflow: 'deploy.yml', branch: 'main', inputs }, github.impl);
      expect(result.isError).toBe(false);
      expect(github.calls[0].body).toEqual({ ref: 'main', inputs: { target: 'prod', dry: 'false' } });
    }
  });

  it('refuses an input without a name before asking GitHub', async () => {
    const github = fakeGitHub([]);
    const result = await runGitHubTool('ghu_x', 'github_run_workflow', { repo: 'acme/tools', workflow: 'deploy.yml', branch: 'main', inputs: [{ value: 'prod' }] }, github.impl);
    expect(result).toMatchObject({ text: 'Input 1 needs a name and a value.', isError: true });
    expect(github.calls).toHaveLength(0);
  });
});

describe('asking GitHub', () => {
  const h = (values: Record<string, string>) => new Headers(values);
  it('tells a rate limit from a no', () => {
    expect(isRateLimited(429, h({}), null)).toBe(true);
    expect(isRateLimited(403, h({ 'x-ratelimit-remaining': '0' }), {})).toBe(true);
    expect(isRateLimited(403, h({ 'retry-after': '60' }), {})).toBe(true);
    expect(isRateLimited(403, h({}), { message: 'You have exceeded a secondary rate limit.' })).toBe(true);
    expect(isRateLimited(403, h({ 'x-ratelimit-remaining': '4999' }), { message: 'Resource not accessible by integration' })).toBe(false);
    expect(isRateLimited(404, h({ 'x-ratelimit-remaining': '0' }), {})).toBe(false);
  });

  it('never sends a path that steps out of itself, written plainly or as %2e', async () => {
    const fetchImpl = jest.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    for (const path of ['/repos/o/r/contents/../../x/y/contents/a', '/repos/o/r/./contents', '/repos/o/r/contents/%2e%2e/%2E%2E/x/y', '/repos/o/r/contents/.%2e/z']) {
      await expect(gitHubRequest('t', path, {}, fetchImpl)).rejects.toThrow('step out');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    await gitHubRequest('t', '/repos/o/r/contents/.github/a..b?ref=x/../y', {}, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('marks a rate-limited answer', async () => {
    const limited = (async () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'x-ratelimit-remaining': '0' } })) as unknown as typeof fetch;
    expect(await gitHubRequest('t', '/user', {}, limited)).toMatchObject({ status: 403, rateLimited: true });
    const no = (async () => new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 })) as unknown as typeof fetch;
    expect(await gitHubRequest('t', '/user', {}, no)).not.toHaveProperty('rateLimited');
  });
});

describe('CodeRabbit on the 0.5.7 release: what a workflow check pinned is read again right before the change', () => {
  const TIP = 'a'.repeat(40);
  const NEW_TIP = 'b'.repeat(40);

  it('does not mistake a malformed merge base reply for a branch move', async () => {
    const github = fakeGitHub([['GET', '/repos/o/r/pulls/7', 200, { base: null }]]);
    const result = await runGitHubTool('t', 'github_merge_pull_request', { repo: 'o/r', number: 7 }, github.impl, { pins: { base: { ref: 'main', tip: TIP } } });
    expect(result).toMatchObject({ isError: true, unconfirmed: true, changedNothing: true });
    expect(github.calls).toHaveLength(1);
  });

  it('Make a branch is not made when another branch became the default after the check (the name is read again, not only the tip)', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r', 200, { default_branch: 'trunk' }],
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: TIP } }],
      ['POST', '/repos/o/r/git/refs', 201, { ref: 'refs/heads/x', object: { sha: TIP } }],
    ]);
    const result = await runGitHubTool('t', 'github_create_branch', { repo: 'o/r', branch: 'x', from: 'main' }, github.impl, { pins: { from: TIP, defaultTip: { ref: 'main', tip: TIP } } });
    expect(result.isError).toBe(true);
    expect(github.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('Make a branch is made when neither the default branch nor its tip moved, and not when the tip moved', async () => {
    const same = fakeGitHub([
      ['GET', '/repos/o/r', 200, { default_branch: 'main' }],
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: TIP } }],
      ['POST', '/repos/o/r/git/refs', 201, { ref: 'refs/heads/x', object: { sha: TIP } }],
    ]);
    expect((await runGitHubTool('t', 'github_create_branch', { repo: 'o/r', branch: 'x', from: 'main' }, same.impl, { pins: { from: TIP, defaultTip: { ref: 'main', tip: TIP } } })).isError).toBe(false);
    const moved = fakeGitHub([
      ['GET', '/repos/o/r', 200, { default_branch: 'main' }],
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: NEW_TIP } }],
      ['POST', '/repos/o/r/git/refs', 201, { ref: 'refs/heads/x', object: { sha: TIP } }],
    ]);
    expect((await runGitHubTool('t', 'github_create_branch', { repo: 'o/r', branch: 'x', from: 'main' }, moved.impl, { pins: { from: TIP, defaultTip: { ref: 'main', tip: TIP } } })).isError).toBe(true);
    expect(moved.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('Merge a pull request is not made when the pull request was pointed at another branch after the check, even if the branch it was judged on did not move', async () => {
    const github = fakeGitHub([
      ['GET', '/repos/o/r/pulls/7', 200, { base: { ref: 'release' } }],
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: TIP } }],
      ['PUT', '/repos/o/r/pulls/7/merge', 200, { merged: true, sha: 'a'.repeat(40) }],
    ]);
    const result = await runGitHubTool('t', 'github_merge_pull_request', { repo: 'o/r', number: 7 }, github.impl, { pins: { head: NEW_TIP, base: { ref: 'main', tip: TIP } } });
    expect(result.isError).toBe(true);
    expect(github.calls.some((call) => call.method === 'PUT')).toBe(false);
    // The same pull request on the branch it was judged on, with that branch where it was: merged, and only the head that was read
    const fine = fakeGitHub([
      ['GET', '/repos/o/r/pulls/7', 200, { base: { ref: 'main' } }],
      ['GET', '/repos/o/r/git/ref/heads/main', 200, { object: { sha: TIP } }],
      ['PUT', '/repos/o/r/pulls/7/merge', 200, { merged: true, sha: 'a'.repeat(40) }],
    ]);
    expect((await runGitHubTool('t', 'github_merge_pull_request', { repo: 'o/r', number: 7 }, fine.impl, { pins: { head: NEW_TIP, base: { ref: 'main', tip: TIP } } })).isError).toBe(false);
    expect(fine.calls.find((call) => call.method === 'PUT')?.body).toMatchObject({ sha: NEW_TIP });
  });

  it.each([true, false])('keeps the refused token and a malformed successful sibling separate (first refused %p)', async (firstRefused) => {
    const refused = { message: 'Bad credentials' };
    const ci = fakeGitHub([
      ['GET', '/repos/acme/tools/commits/main/check-runs?per_page=100', firstRefused ? 401 : 200, firstRefused ? refused : { check_runs: [null] }],
      ['GET', '/repos/acme/tools/commits/main/status', firstRefused ? 200 : 401, firstRefused ? { statuses: [{ context: 5 }] } : refused],
    ]);
    const comments = fakeGitHub([
      ['GET', '/repos/acme/tools/issues/7', 200, { number: 7, comments: 31, labels: [] }],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=1', firstRefused ? 401 : 200, firstRefused ? refused : [{ body: 'text', user: {} }]],
      ['GET', '/repos/acme/tools/issues/7/comments?per_page=30&page=2', firstRefused ? 200 : 401, firstRefused ? [null] : refused],
    ]);
    const results = [
      await runGitHubTool('t', 'github_ci_status', { repo: 'acme/tools', ref: 'main' }, ci.impl),
      await runGitHubTool('t', 'github_get_issue', { repo: 'acme/tools', number: 7 }, comments.impl),
    ];
    for (const result of results) {
      expect(result).toMatchObject({ isError: true, unauthorized: true, changedNothing: true, unconfirmed: true });
      expect(result.text).toContain('reconnect');
    }
  });

  it('preserves a CI access refusal when the parallel status read is malformed', async () => {
    const ci = fakeGitHub([
      ['GET', '/repos/acme/tools/commits/main/check-runs?per_page=100', 403, { message: 'Forbidden' }],
      ['GET', '/repos/acme/tools/commits/main/status', 200, {}],
    ]);
    const result = await runGitHubTool('t', 'github_ci_status', { repo: 'acme/tools', ref: 'main' }, ci.impl);
    expect(result).toMatchObject({ isError: true, denied: 403, changedNothing: true, unconfirmed: true });
  });

  it('a token GitHub turned away still counts when the other of two reads sent together never arrived (a timeout): the refused key is forgotten', async () => {
    const turnedAway = (failing: string) =>
      (async (url: string) => {
        if (url.includes(failing)) throw new Error('timeout');
        return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
      }) as unknown as typeof fetch;
    const ci = await runGitHubTool('ghu_x', 'github_ci_status', { repo: 'acme/tools', ref: 'main' }, turnedAway('/status'));
    expect(ci).toMatchObject({ isError: true, unauthorized: true, changedNothing: true, unconfirmed: true });
    const ciOther = await runGitHubTool('ghu_x', 'github_ci_status', { repo: 'acme/tools', ref: 'main' }, turnedAway('/check-runs'));
    expect(ciOther).toMatchObject({ isError: true, unauthorized: true, changedNothing: true, unconfirmed: true });
    // With no 401 anywhere, a read that never arrived fails the tool as it always did
    const noAnswer = (async () => {
      throw new Error('timeout');
    }) as unknown as typeof fetch;
    const absent = await runGitHubTool('ghu_x', 'github_ci_status', { repo: 'acme/tools', ref: 'main' }, noAnswer);
    expect(absent.unauthorized).not.toBe(true);
    expect(absent).toMatchObject({ isError: true, changedNothing: true, unconfirmed: true });
  });
});
