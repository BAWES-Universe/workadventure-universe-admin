/**
 * Every claimed GitHub tool call runs at most once (game #2041). A missing token is handled before claiming a call.
 * "Once" is kept in the meter (a database row), so it holds across Orbit servers and restarts.
 */
const written = new Set<string>();
jest.mock('@/lib/meter', () => ({
  recordMeterEvent: jest.fn(async (event: { eventId: string }) => {
    const recorded = !written.has(event.eventId);
    written.add(event.eventId);
    return { recorded, conflict: false };
  }),
}));
jest.mock('@/lib/app-use-accounting', () => ({ recordAppOutcome: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    appConnection: { findFirst: jest.fn(async () => ({ id: 'c' })), findUnique: jest.fn(async () => null) },
    // No key for one repository unless a test saves one
    gitHubRepoKey: { findUnique: jest.fn(async () => null), deleteMany: jest.fn(async () => ({ count: 0 })), count: jest.fn(async () => 0) },
    bot: { findUnique: jest.fn(async () => ({ roomId: null, ownerId: 'o', name: 'Nudge' })) },
    meterEvent: { findUnique: jest.fn(async ({ where }: { where: { eventId: string } }) => written.has(where.eventId) ? { id: where.eventId } : null) },
  },
}));
jest.mock('@/lib/github/connection', () => ({
  GITHUB_SOURCE: 'github',
  gitHubToken: jest.fn(),
  gitHubTokenRefused: jest.fn(),
}));

/** The Brick's choice per GitHub action, as lib/github/judge.ts would give it: Right away unless named here. */
const choices = new Map<string, 'rightAway' | 'asksFirst' | 'off'>();
jest.mock('@/lib/github/judge', () => ({
  gitHubJudgeFor: jest.fn(async () => ({
    toolkit: 'universe:github',
    knows: () => true,
    judge: (slug: string) => ({
      slug,
      title: ({ github_run_workflow: 'Run a workflow', github_merge_pull_request: 'Merge a pull request', github_create_branch: 'Make a branch' } as Record<string, string>)[slug] ?? slug,
      heading: 'changesThings',
      setting: choices.get(slug) ?? 'rightAway',
    }),
  })),
}));

// What a refusal is (lib/github/access.ts, tested on its own): set per test; the rest of the module is the real one
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
jest.mock('@/lib/github/access', () => ({ ...jest.requireActual('@/lib/github/access'), accessCase: jest.fn(async () => ({ kind: 'unknown' })) }));

import { gitHubToken, gitHubTokenRefused } from '@/lib/github/connection';
import { accessCase } from '@/lib/github/access';
import { prisma } from '@/lib/db';
import { encryptApiKey } from '@/lib/encryption';
import { recordMeterEvent } from '@/lib/meter';
import { linkGitHub } from '@/lib/github/link';
import { recordAppOutcome } from '@/lib/app-use-accounting';

beforeEach(() => {
  jest.mocked(recordAppOutcome).mockClear();
});

const outcomeFor = (callId: string, outcome: 'ok' | 'failed' | 'unknown') => ({
  eventId: `github:b:${callId}`, appKey: 'github', provider: 'own', providerCallId: null, outcome,
});

const READ = { name: 'github_read_file', arguments: { repo: 'acme/tools', path: 'README.md' } };
const OPEN_ISSUE = { name: 'github_create_issue', arguments: { repo: 'acme/tools', title: 'Broken' } };

const call = (callId: string, fetchImpl: typeof fetch, params: { name: string; arguments: Record<string, unknown> } = READ) =>
  linkGitHub({ botId: 'b', connectionId: 'c', ownerId: 'o', callId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params } }, fetchImpl);

/** GitHub answering each request in turn (the last answer repeats); a thrown error is a request that got no answer. */
const answers = (...replies: (number | Error)[]) => {
  let index = 0;
  return jest.fn(async () => {
    const reply = replies[Math.min(index++, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    const body = reply < 300 ? { number: 7, html_url: 'https://github.com/acme/tools/issues/7' } : { message: 'Validation Failed' };
    return new Response(JSON.stringify(body), { status: reply });
  }) as unknown as typeof fetch & jest.Mock;
};

describe('a GitHub tool call', () => {
  beforeEach(() => {
    written.clear();
    choices.clear();
  });

  it('may be sent again when GitHub could not be reached for a token, and runs once after that', async () => {
    const github = answers(201);
    jest.mocked(gitHubToken).mockResolvedValueOnce({ status: 'unavailable' });
    expect(await call('call-1', github, OPEN_ISSUE)).toEqual({ status: 'unavailable' });
    expect(written.size).toBe(0);
    expect(recordAppOutcome).not.toHaveBeenCalled();
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_x', login: 'sara' });
    expect((await call('call-1', github, OPEN_ISSUE)).status).toBe('done');
    expect(await call('call-1', github, OPEN_ISSUE)).toEqual({ status: 'already_asked' });
    expect(github).toHaveBeenCalledTimes(1);
    // The person's own route never consumes a quick-connect allowance.
    expect(recordMeterEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 'github:b:call-1', kind: 'app_use', route: 'github', quantity: 0, costMicros: 0, payerKind: 'person', payerPersonId: 'o',
        detail: expect.objectContaining({ provider: 'own', toolkit: 'github', tool: OPEN_ISSUE.name, connectionId: 'c' }),
      }),
    );
    expect(recordAppOutcome).toHaveBeenCalledTimes(1);
    expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('call-1', 'ok'));
  });

  it('keeps the credential owner and separates the zero connector fee from unknown external charges', async () => {
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_x', login: 'sara' });
    await call('fee', answers(201), OPEN_ISSUE);
    const owner = { kind: 'person', personId: 'o' };
    expect(recordMeterEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventId: 'github:b:fee',
      detail: expect.objectContaining({
        credential: owner,
        fees: expect.objectContaining({
          connector: { payer: { kind: 'none' }, micros: 0, basis: 'measured' },
          app: { payer: owner, micros: null, basis: 'paid_by_other' },
          provider: { payer: { kind: 'unknown' }, micros: null, basis: 'unknown' },
          model: expect.objectContaining({ micros: null, basis: 'unknown', source: 'model_call' }),
        }),
      }),
    }));
  });

  it('keeps nothing while the owner must sign in again, so the same call works once they have', async () => {
    const github = jest.fn(async () => new Response(JSON.stringify({ type: 'file', content: Buffer.from('hi').toString('base64'), encoding: 'base64', size: 2 }), { status: 200 })) as unknown as typeof fetch;
    jest.mocked(gitHubToken).mockResolvedValueOnce({ status: 'reconnect', reason: 'GitHub asked for a new sign-in' });
    const asked = await call('call-2', github);
    expect(asked.status).toBe('done');
    expect(JSON.stringify(asked)).toContain('sign in again');
    expect(written.has('github:b:call-2')).toBe(false);
    expect(recordAppOutcome).not.toHaveBeenCalled();
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_x', login: 'sara' });
    expect((await call('call-2', github)).status).toBe('done');
    expect(await call('call-2', github)).toEqual({ status: 'already_asked' });
    expect(recordAppOutcome).toHaveBeenCalledTimes(1);
    expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('call-2', 'ok'));
    expect(github).toHaveBeenCalledTimes(1);
  });

  it('clears only the token GitHub turned down', async () => {
    const github = jest.fn(async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as unknown as typeof fetch;
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_old', login: 'sara' });
    await call('call-3', github);
    expect(gitHubTokenRefused).toHaveBeenCalledWith('c', 'ghu_old');
    expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('call-3', 'failed'));
  });

  describe('that failed', () => {
    beforeEach(() => jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_x', login: 'sara' }));

    it('keeps a confirmed refusal and allows a fresh request with its own ID', async () => {
      const github = answers(422, 201);
      const first = await call('call-4', github, OPEN_ISSUE);
      expect(JSON.stringify(first)).toContain('isError\\":true');
      expect(written.has('github:b:call-4')).toBe(true);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('call-4', 'failed'));
      expect(await call('call-4', github, OPEN_ISSUE)).toEqual({ status: 'already_asked' });
      expect(github).toHaveBeenCalledTimes(1);
      const again = await call('call-4-fresh', github, OPEN_ISSUE);
      expect(JSON.stringify(again)).toContain('issues/7');
      expect(recordAppOutcome).toHaveBeenLastCalledWith(outcomeFor('call-4-fresh', 'ok'));
      expect(recordAppOutcome).toHaveBeenCalledTimes(2);
      expect(github).toHaveBeenCalledTimes(2);
    });

    it('is never made twice when GitHub did not answer a change, and says to check first', async () => {
      for (const [callId, reply] of [['call-5', new Error('The operation was aborted due to timeout')], ['call-6', 502]] as const) {
        const github = answers(reply, 201);
        const first = await call(callId, github, OPEN_ISSUE);
        expect(JSON.stringify(first)).toMatch(/check on GitHub before asking for it again/i);
        expect(await call(callId, github, OPEN_ISSUE)).toEqual({ status: 'already_asked' });
        expect(recordAppOutcome).toHaveBeenLastCalledWith(outcomeFor(callId, 'unknown'));
        expect(github).toHaveBeenCalledTimes(1);
      }
    });

    it.each([
      [new Error('socket hang up'), 'could not be reached'],
      [new Error('request timed out'), 'could not be reached'],
      [500, '500:'],
      [503, '503:'],
      [408, '408:'],
      [499, '499:'],
      [302, '302:'],
    ] as const)('keeps a read pending after %p and returns the read error without retrying', async (reply, words) => {
      const github = answers(reply);
      const first = await call('read', github);
      if (first.status !== 'done') throw new Error('Expected a read error');
      const result = JSON.parse(first.answer.body).result;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(words);
      expect(result.content[0].text).not.toContain('Check on GitHub');
      expect(written.has('github:b:read')).toBe(true);
      expect(await call('read', github)).toEqual({ status: 'already_asked' });
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('read', 'unknown'));
      expect(github).toHaveBeenCalledTimes(1);
    });

    it.each([403, 404, 422, 429])('records a confirmed read refusal (%i) without repeating it', async (status) => {
      const github = answers(status);
      const first = await call('refused', github);
      if (first.status !== 'done') throw new Error('Expected a refusal');
      expect(JSON.parse(first.answer.body).result.isError).toBe(true);
      expect(await call('refused', github)).toEqual({ status: 'already_asked' });
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('refused', 'failed'));
      expect(github).toHaveBeenCalledTimes(1);
    });

    it.each([
      { name: 'github_ci_status', args: { ref: 'main' }, replies: [new Response('{}', { status: 401 }), new Response('{"statuses":[null]}')] },
      { name: 'github_get_issue', args: { number: 7 }, replies: [new Response('{"number":7,"labels":[],"comments":31}'), new Response('[{}]'), new Response('{}', { status: 401 })] },
    ])('forgets the token but leaves $name pending after a malformed parallel reply', async ({ name, args, replies }) => {
      const github = jest.fn();
      for (const reply of replies) github.mockResolvedValueOnce(reply);
      jest.mocked(gitHubTokenRefused).mockClear();
      const tool = { name, arguments: { repo: 'acme/tools', ...args } };
      const response = await call('parallel', github, tool);
      if (response.status !== 'done') throw new Error('Expected a refusal');
      expect(JSON.parse(response.answer.body).result.isError).toBe(true);
      expect(gitHubTokenRefused).toHaveBeenCalledWith('c', 'ghu_x');
      expect(await call('parallel', github, tool)).toEqual({ status: 'already_asked' });
      expect(github).toHaveBeenCalledTimes(replies.length);
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('parallel', 'unknown'));
    });

    it.each([
      {
        name: 'github_get_pull_request', args: { number: 7 },
        first: { number: 7, head: { ref: 'feature' }, base: { ref: 'main' } },
        partial: { number: 7, head: 'feature', base: 'main', files: 'not read' },
      },
      {
        name: 'github_get_issue', args: { number: 7 },
        first: { number: 7, labels: [], comments: 31 }, lastPage: [{ body: 'Latest comment' }],
        partial: { number: 7, labels: [], comments: [{ body: 'Latest comment' }], commentsUnavailable: true },
      },
      {
        name: 'github_ci_status', args: { ref: 'main' },
        first: { check_runs: [{ id: 42, name: 'Build' }] },
        partial: { checks: [{ jobId: 42, name: 'Build' }], statuses: [], statusesUnavailable: true },
      },
    ])('returns available $name data and keeps an incomplete read pending', async ({ name, args, first, lastPage, partial }) => {
      const github = jest.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify(first)))
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
      if (lastPage) github.mockResolvedValueOnce(new Response(JSON.stringify(lastPage)));
      const tool = { name, arguments: { repo: 'acme/tools', ...args } };
      const response = await call('partial', github, tool);
      if (response.status !== 'done') throw new Error('Expected a partial read');
      const result = JSON.parse(response.answer.body).result;
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.content[0].text)).toEqual(partial);
      expect(await call('partial', github, tool)).toEqual({ status: 'already_asked' });
      expect(github).toHaveBeenCalledTimes(lastPage ? 3 : 2);
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('partial', 'unknown'));
    });

    it.each([
      { name: 'github_get_pull_request', args: { number: 7 }, replies: [{ number: 7, head: { ref: 'f' }, base: { ref: 'main' } }, []] },
      { name: 'github_get_issue', args: { number: 7 }, replies: [{ number: 7, labels: [], comments: 0 }] },
      { name: 'github_ci_status', args: { ref: 'main' }, replies: [{ check_runs: [] }, { statuses: [], state: 'pending' }] },
    ])('confirms a complete $name read with an empty list', async ({ name, args, replies }) => {
      const github = jest.fn();
      for (const reply of replies) github.mockResolvedValueOnce(new Response(JSON.stringify(reply)));
      await call('complete', github, { name, arguments: { repo: 'acme/tools', ...args } });
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('complete', 'ok'));
    });

    it.each([
      ['github_create_issue', { title: 'Broken' }, 201, 'not JSON'],
      ['github_create_issue', { title: 'Broken' }, 201, '{}'],
      ['github_create_issue', { title: 'Broken' }, 201, '{"number":-1,"html_url":"https://github.com/acme/tools/issues/7"}'],
      ['github_create_issue', { title: 'Broken' }, 201, '{"number":7,"html_url":"https://github.com/acme/other/issues/7"}'],
      ['github_update_issue', { number: 7, state: 'open' }, 200, '{"number":9,"state":"open","html_url":"https://github.com/acme/tools/issues/9"}'],
      ['github_create_repo', { name: 'sample' }, 201, '{}'],
      ['github_fork_repo', {}, 202, '{}'],
      ['github_create_pull_request', { head: 'feature', base: 'main', title: 'Fix' }, 201, '{}'],
      ['github_comment', { number: 7, body: 'Details' }, 201, '{}'],
      ['github_merge_pull_request', { number: 7 }, 200, '{"merged":false}'],
      ['github_merge_pull_request', { number: 7 }, 200, '{"merged":true}'],
      ['github_run_workflow', { workflow: 'build.yml', branch: 'main' }, 200, '{}'],
      ['github_rerun_ci', { run_id: 42 }, 201, 'invalid'],
      ['github_get_repo', {}, 200, '{}'],
      ['github_read_file', { path: 'README.md' }, 200, '{}'],
      ['github_read_file', { path: 'README.md' }, 200, '{"type":"file","encoding":"base64","content":"!"}'],
      ['github_list_ci_runs', {}, 200, '{}'],
      ['github_get_issue', { number: 7 }, 200, '{"number":7,"labels":[null],"comments":0}'],
      ['github_list_issues', {}, 200, '[{"number":7,"labels":[null]}]'],
      ['github_list_issues', {}, 200, '[{"number":7,"labels":[{"name":12}]}]'],
      ['github_get_issue', { number: 7 }, 200, '{"number":7,"labels":[],"comments":0,"user":{"login":false}}'],
      ['github_get_pull_request', { number: 7 }, 200, '{"number":7,"head":{"ref":"feature"},"base":{"ref":"main"},"user":{}}'],
    ] as const)('leaves an unreadable or incomplete %s reply pending (%#) without repeating it', async (name, args, status, body) => {
      const github = jest.fn(async () => new Response(body, { status })) as unknown as typeof fetch & jest.Mock;
      const tool = { name, arguments: { repo: 'acme/tools', ...args } };
      const response = await call('incomplete', github, tool);
      if (response.status !== 'done') throw new Error('Expected a tool reply');
      expect(JSON.parse(response.answer.body).result.isError).toBe(true);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('incomplete', 'unknown'));
      expect(await call('incomplete', github, tool)).toEqual({ status: 'already_asked' });
      expect(github).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])('leaves an invalid tree entry pending before writing files (folder lookup %p)', async (folder) => {
      const responses = [{ object: { sha: 'parent' } }, { tree: { sha: 'root' } }, ...(folder ? [{ tree: [], truncated: true }] : []), { tree: [null] }];
      const github = jest.fn(async () => new Response(JSON.stringify(responses.shift()), { status: 200 })) as unknown as typeof fetch & jest.Mock;
      const tool = { name: 'github_write_files', arguments: { repo: 'acme/tools', branch: 'main', message: 'Edit', files: [{ path: 'a.txt', content: 'test' }] } };
      const response = await call('bad-tree', github, tool);
      if (response.status !== 'done') throw new Error('Expected a tool reply');
      expect(JSON.parse(response.answer.body).result.isError).toBe(true);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('bad-tree', 'unknown'));
      expect(github.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    });

    it('accepts empty and named labels and a deleted author', async () => {
      const issues = [{ number: 7, labels: [], user: null }, { number: 8, labels: [{ name: 'bug' }], user: { login: 'example' } }];
      const response = await call('labels', async () => new Response(JSON.stringify(issues)), { name: 'github_list_issues', arguments: { repo: 'acme/tools' } });
      if (response.status !== 'done') throw new Error('Expected a tool reply');
      expect(JSON.parse(JSON.parse(response.answer.body).result.content[0].text)).toEqual([{ number: 7, labels: [] }, { number: 8, labels: ['bug'], by: 'example' }]);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('labels', 'ok'));
    });

    it.each([
      ['github_create_pull_request', { head: 'feature', base: 'main', title: 'Fix' }, 'https://github.com/acme/tools/pull/7'],
      ['github_comment', { number: 7, body: 'Details' }, 'https://github.com/acme/tools/pull/7#issuecomment-123'],
    ] as const)('confirms the returned page for %s', async (name, args, url) => {
      const github = async () => new Response(JSON.stringify({ number: 7, html_url: url }), { status: 201 });
      await call('confirmed', github, { name, arguments: { repo: 'acme/tools', ...args } });
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('confirmed', 'ok'));
    });

    it('runs concurrent duplicates once and records just one outcome', async () => {
      const github = answers(201);
      const results = await Promise.all([call('race', github, OPEN_ISSUE), call('race', github, OPEN_ISSUE)]);
      expect(results.map((result) => result.status).sort()).toEqual(['already_asked', 'done']);
      expect(recordAppOutcome).toHaveBeenCalledTimes(1);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('race', 'ok'));
      expect(github).toHaveBeenCalledTimes(1);
    });
  });
});

describe('what the Brick may do with each GitHub action (second guard after the gate)', () => {
  beforeEach(() => {
    written.clear();
    choices.clear();
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_x', login: 'sara' });
  });

  const list = () => linkGitHub({ botId: 'b', connectionId: 'c', ownerId: 'o', callId: null, message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }, jest.fn() as unknown as typeof fetch);
  const listed = async () => {
    const outcome = await list();
    if (outcome.status !== 'done') throw new Error(outcome.status);
    return (JSON.parse(outcome.answer.body).result.tools as { name: string }[]).map((tool) => tool.name);
  };

  it('lists only the tools on one repository while the sign-in needs Reconnect and a key for one repository is saved', async () => {
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'reconnect', reason: 'refused' });
    expect(await listed()).toEqual([]);
    // The sign-in could not be renewed just now and no key is saved: GitHub can't be reached
    jest.mocked(gitHubToken).mockResolvedValueOnce({ status: 'unavailable' });
    expect((await list()).status).toBe('unavailable');
    // With a key saved, the tools on one repository are still listed
    jest.mocked(prisma.gitHubRepoKey.count).mockResolvedValueOnce(1);
    jest.mocked(gitHubToken).mockResolvedValueOnce({ status: 'unavailable' });
    expect(await listed()).toContain('github_read_file');
    jest.mocked(prisma.gitHubRepoKey.count).mockResolvedValue(1);
    try {
      const names = await listed();
      expect(names).toEqual(expect.arrayContaining(['github_read_file', 'github_create_issue', 'github_write_files']));
      for (const signInOnly of ['github_whoami', 'github_list_repos', 'github_create_repo', 'github_fork_repo']) expect(names).not.toContain(signInOnly);
      choices.set('github_create_issue', 'off');
      expect(await listed()).not.toContain('github_create_issue');
    } finally {
      jest.mocked(prisma.gitHubRepoKey.count).mockResolvedValue(0);
    }
  });

  it('never lists an action that is Off, and lists the rest with Run a workflow among them', async () => {
    expect(await listed()).toEqual(expect.arrayContaining(['github_run_workflow', 'github_merge_pull_request']));
    choices.set('github_merge_pull_request', 'off');
    choices.set('github_run_workflow', 'asksFirst');
    const names = await listed();
    expect(names).not.toContain('github_merge_pull_request');
    // Asks first is the gate's to ask: it stays offered
    expect(names).toContain('github_run_workflow');
  });

  it('refuses an Off action without running it or keeping the call, and says what is off', async () => {
    choices.set('github_merge_pull_request', 'off');
    const github = answers(200);
    const outcome = await call('off-1', github, { name: 'github_merge_pull_request', arguments: { repo: 'acme/tools', number: 3 } });
    expect(outcome.status).toBe('done');
    const body = JSON.parse((outcome as { answer: { body: string } }).answer.body);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain('Merge a pull request is off for Nudge in GitHub');
    expect(github).not.toHaveBeenCalled();
    expect(written.has('github:b:off-1')).toBe(false);
    expect(recordAppOutcome).not.toHaveBeenCalled();
  });

  it('runs an action that asks first once the call comes (the gate asked)', async () => {
    choices.set('github_run_workflow', 'asksFirst');
    const github = jest.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch & jest.Mock;
    const outcome = await call('wf-1', github, { name: 'github_run_workflow', arguments: { repo: 'acme/tools', workflow: 'deploy.yml', branch: 'main' } });
    expect(outcome.status).toBe('done');
    expect(JSON.parse((outcome as { answer: { body: string } }).answer.body).result.isError).toBe(false);
    expect(github).toHaveBeenCalledWith('https://api.github.com/repos/acme/tools/actions/workflows/deploy.yml/dispatches', expect.objectContaining({ method: 'POST', body: JSON.stringify({ ref: 'main' }) }));
    // A change: it stays asked, so it is never started twice
    expect(written.has('github:b:wf-1')).toBe(true);
  });

  describe('Commit files onto a branch that is not there (that is Make a branch)', () => {
    const commit = (callId: string, fetchImpl: typeof fetch) =>
      call(callId, fetchImpl, { name: 'github_write_files', arguments: { repo: 'acme/tools', branch: 'new-one', message: 'Add a', files: [{ path: 'a.txt', content: 'a' }] } });
    // GitHub: the branch is not there; the default branch is main at commit m
    const noBranch = () =>
      jest.fn(async (url: string) => {
        if (url.endsWith('/git/ref/heads/new-one')) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        if (url.endsWith('/repos/acme/tools')) return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
        if (url.endsWith('/git/ref/heads/main')) return new Response(JSON.stringify({ object: { sha: 'm' } }), { status: 200 });
        return new Response(JSON.stringify({}), { status: 500 });
      }) as unknown as typeof fetch & jest.Mock;
    const text = (outcome: Awaited<ReturnType<typeof call>>) => JSON.parse((outcome as { answer: { body: string } }).answer.body).result as { content: { text: string }[]; isError: boolean };

    it('makes nothing while Make a branch asks first, and says to use it first', async () => {
      choices.set('github_create_branch', 'asksFirst');
      const github = noBranch();
      const result = text(await commit('wb-1', github));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('making it is Make a branch, which asks first. Nothing was committed. Use Make a branch first');
      // Only the branch was looked up: no tree, commit or branch was written
      expect(github.mock.calls.every(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET')).toBe(true);
      expect(written.has('github:b:wb-1')).toBe(true);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('wb-1', 'failed'));
    });

    it('says it is off when Make a branch is Off', async () => {
      choices.set('github_create_branch', 'off');
      expect(text(await commit('wb-2', noBranch())).content[0].text).toContain('which is off for Nudge in GitHub. Nothing was committed.');
    });

    it('still commits onto a branch that is there while Make a branch asks first', async () => {
      choices.set('github_create_branch', 'asksFirst');
      const github = jest.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/git/ref/heads/new-one')) return new Response(JSON.stringify({ object: { sha: 'p' } }), { status: 200 });
        if (url.endsWith('/git/commits/p')) return new Response(JSON.stringify({ tree: { sha: 't' } }), { status: 200 });
        if (url.includes('/git/trees/t')) return new Response(JSON.stringify({ tree: [] }), { status: 200 });
        if (url.endsWith('/git/trees')) return new Response(JSON.stringify({ sha: 'a'.repeat(40) }), { status: 201 });
        if (url.endsWith('/git/commits')) return new Response(JSON.stringify({ sha: 'c'.repeat(40) }), { status: 201 });
        if (url.endsWith('/git/refs/heads/new-one') && init?.method === 'PATCH') return new Response(JSON.stringify({ ref: 'refs/heads/new-one', object: { sha: 'c'.repeat(40) } }), { status: 200 });
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }) as unknown as typeof fetch & jest.Mock;
      const result = text(await commit('wb-3', github));
      expect(result.content[0].text).not.toContain('Make a branch');
      expect(result.isError).toBe(false);
    });
  });

  describe('running a run again', () => {
    const rerun = (callId: string, fetchImpl: typeof fetch) => call(callId, fetchImpl, { name: 'github_rerun_ci', arguments: { repo: 'acme/tools', run_id: 42 } });
    const runOf = (event: string) =>
      jest.fn(async (url: string) =>
        url.endsWith('/actions/runs/42') ? new Response(JSON.stringify({ id: 42, event }), { status: 200 }) : new Response(null, { status: 201 }),
      ) as unknown as typeof fetch & jest.Mock;
    const text = (outcome: Awaited<ReturnType<typeof call>>) => JSON.parse((outcome as { answer: { body: string } }).answer.body).result.content[0].text as string;

    it('turns down a run started by hand (a deploy) while Run a workflow asks first, and points to it', async () => {
      choices.set('github_run_workflow', 'asksFirst');
      const github = runOf('workflow_dispatch');
      const outcome = await rerun('re-1', github);
      expect(text(outcome)).toContain('started by hand');
      expect(text(outcome)).toContain('Use Run a workflow');
      expect(github).toHaveBeenCalledTimes(1);
      expect(github.mock.calls[0][1]).toEqual(expect.objectContaining({ method: 'GET' }));
      expect(written.has('github:b:re-1')).toBe(true);
      expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('re-1', 'failed'));
    });

    it('says it is off when Run a workflow is Off', async () => {
      choices.set('github_run_workflow', 'off');
      expect(text(await rerun('re-2', runOf('workflow_dispatch')))).toContain('is off for Nudge in GitHub');
    });

    it('runs again a run started by a push, and any run while Run a workflow is Right away', async () => {
      choices.set('github_run_workflow', 'asksFirst');
      const pushed = runOf('push');
      expect(JSON.parse(((await rerun('re-3', pushed)) as { answer: { body: string } }).answer.body).result.isError).toBe(false);
      expect(pushed).toHaveBeenCalledWith('https://api.github.com/repos/acme/tools/actions/runs/42/rerun-failed-jobs', expect.objectContaining({ method: 'POST' }));
      choices.set('github_run_workflow', 'rightAway');
      const byHand = runOf('workflow_dispatch');
      expect(JSON.parse(((await rerun('re-4', byHand)) as { answer: { body: string } }).answer.body).result.isError).toBe(false);
      // Not even looked up: nothing to check
      expect(byHand).toHaveBeenCalledTimes(1);
    });

    it('does not run again a run it could not read while Run a workflow asks first', async () => {
      choices.set('github_run_workflow', 'asksFirst');
      const github = jest.fn(async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })) as unknown as typeof fetch & jest.Mock;
      expect(text(await rerun('re-5', github))).toContain('GitHub said no to reading the run');
      expect(github).toHaveBeenCalledTimes(1);
    });
  });
});

describe('a call GitHub said no to on a repository (permission card, 7 Dec 2026)', () => {
  beforeEach(() => {
    written.clear();
    choices.clear();
    jest.mocked(gitHubToken).mockResolvedValue({ status: 'ok', token: 'ghu_x', login: 'sara' });
  });
  const denied = () => jest.fn(async () => new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 })) as unknown as typeof fetch;
  const resultOf = (outcome: Awaited<ReturnType<typeof call>>) => JSON.parse((outcome as { answer: { body: string } }).answer.body).result;

  it('gives the Brick plain words, gives the person a card and keeps the refusal', async () => {
    const card = { repo: 'acme/tools', account: 'acme', accountType: 'Organization', case: 'not_let_in', yours: false, partly: true };
    jest.mocked(accessCase).mockResolvedValueOnce({ kind: 'card', card } as never);
    const result = resultOf(await call('deny-1', denied(), OPEN_ISSUE));
    expect(result.isError).toBe(true);
    expect(result._meta).toEqual({ 'universe/github_access': card });
    expect(result.content[0].text).toContain('GitHub said no to opening the issue (403');
    expect(result.content[0].text).toContain('Universe is not let into acme/tools yet');
    expect(written.has('github:b:deny-1')).toBe(true);
    expect(recordAppOutcome).toHaveBeenCalledWith(outcomeFor('deny-1', 'failed'));
    expect(accessCase).toHaveBeenLastCalledWith(expect.objectContaining({ repo: 'acme/tools', token: 'ghu_x', usedRepoKey: false, status: 403 }), expect.anything());
  });

  it('says what was asked may not be there when Universe is let in and the person may change it; no card', async () => {
    jest.mocked(accessCase).mockResolvedValueOnce({ kind: 'reachable' });
    const result = resultOf(await call('deny-2', denied(), OPEN_ISSUE));
    expect(result._meta).toBeUndefined();
    expect(result.content[0].text).toContain('may not exist');
  });

  it('runs with the key saved for that repository, and a key GitHub no longer takes is forgotten (never the sign-in)', async () => {
    const cipher = encryptApiKey('github_pat_repo');
    jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue({ keyCipher: cipher } as never);
    jest.mocked(prisma.gitHubRepoKey.deleteMany).mockResolvedValueOnce({ count: 1 });
    const github = jest.fn(async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as unknown as typeof fetch & jest.Mock;
    const result = resultOf(await call('deny-3', github, OPEN_ISSUE));
    expect((github.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: 'Bearer github_pat_repo' });
    expect(result.content[0].text).toContain('Universe forgot it');
    // Only a call that certainly changed nothing says so; nothing about reconnecting the sign-in, which is fine
    expect(result.content[0].text).toContain('Nothing was changed.');
    expect(result.content[0].text).not.toContain('reconnect');
    expect(gitHubTokenRefused).not.toHaveBeenCalledWith('c', 'github_pat_repo');
    // Deleted only by the very stored value the refused key was read from
    expect(prisma.gitHubRepoKey.deleteMany).toHaveBeenLastCalledWith({ where: { connectionId: 'c', repo: 'acme/tools', keyCipher: cipher } });
    jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue(null);
  });

  it('says the next try uses the newer key when one was saved while GitHub turned the old one away', async () => {
    const older = encryptApiKey('github_pat_repo');
    const newer = encryptApiKey('github_pat_newer');
    // The call reads the older key; by the time GitHub's 401 is handled the newer one is saved
    jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValueOnce({ keyCipher: older } as never).mockResolvedValue({ keyCipher: newer } as never);
    const github = jest.fn(async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })) as unknown as typeof fetch & jest.Mock;
    try {
      const result = resultOf(await call('deny-3b', github, OPEN_ISSUE));
      expect(result.content[0].text).toContain('the next try uses the newer key');
      expect(result.content[0].text).not.toContain('Universe forgot it');
      expect(prisma.gitHubRepoKey.deleteMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ keyCipher: newer }) }));
    } finally {
      jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue(null);
    }
  });

  it('runs nothing with a saved key Universe can no longer read (never the sign-in in its place), and shows the key card', async () => {
    jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue({ keyCipher: 'not-a-cipher' } as never);
    const card = { repo: 'acme/tools', account: 'acme', accountType: 'Organization', case: 'key_refused', yours: false, partly: false };
    jest.mocked(accessCase).mockClear();
    jest.mocked(gitHubToken).mockClear();
    const github = jest.fn(async () => new Response('{}', { status: 201 })) as unknown as typeof fetch & jest.Mock;
    try {
      const result = resultOf(await call('unreadable-1', github, OPEN_ISSUE));
      // The sign-in is not even looked up (a due one could wait for a renewal for nothing): the card needs only the repository's name
      expect(gitHubToken).not.toHaveBeenCalled();
      expect(github).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result._meta).toEqual({ 'universe/github_access': card });
      expect(result.content[0].text).toContain('Universe can no longer read it');
      // The card to save a new key or remove this one needs only the repository's name: GitHub is never asked whose account it is (it may be down)
      expect(accessCase).not.toHaveBeenCalled();
      // Nothing kept: the same call may be asked again once the key is saved again
      expect(written.has('github:b:unreadable-1')).toBe(false);
    } finally {
      jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue(null);
    }
  });

  it('makes a copy refused by GitHub (403): the Brick is told a key is no way in for it, and never to suggest one', async () => {
    const card = { repo: 'acme/tools', account: 'acme', accountType: 'Organization', case: 'not_let_in', yours: false, partly: false };
    jest.mocked(accessCase).mockResolvedValueOnce({ kind: 'card', card } as never);
    const github = jest.fn(async () => new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 })) as unknown as typeof fetch & jest.Mock;
    const result = resultOf(await call('fork-403', github, { name: 'github_fork_repo', arguments: { repo: 'acme/tools' } }));
    expect(result.isError).toBe(true);
    expect(result._meta).toEqual({ 'universe/github_access': card });
    expect(result.content[0].text).toContain('do not suggest a key');
    expect(result.content[0].text).not.toContain('offers a key for just this repository');
  });

  it('never uses a saved key for a tool that takes no repository, even when the call adds one', async () => {
    jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue({ keyCipher: encryptApiKey('github_pat_repo') } as never);
    try {
      for (const [index, name] of ['github_list_repos', 'github_whoami', 'github_create_repo', 'github_fork_repo'].entries()) {
        const github = jest.fn(async () => new Response(JSON.stringify(name === 'github_whoami' ? { login: 'sara' } : []), { status: 200 })) as unknown as typeof fetch & jest.Mock;
        await call(`extra-${index}`, github, { name, arguments: { repo: 'acme/tools', name: 'copy' } });
        // The tool really went out (an empty list of calls would prove nothing), each with the sign-in's token and never the saved key
        expect(github.mock.calls.length).toBeGreaterThan(0);
        for (const [, init] of github.mock.calls as unknown as [string, RequestInit][]) {
          expect(init.headers).toMatchObject({ Authorization: 'Bearer ghu_x' });
        }
        // Each tool goes to its own endpoint, never to the repository the call added (the first request is the tool's own)
        const expected: Record<string, [string, string]> = {
          github_list_repos: ['https://api.github.com/user/repos?per_page=100&sort=pushed', 'GET'],
          github_whoami: ['https://api.github.com/user', 'GET'],
          github_create_repo: ['https://api.github.com/user/repos', 'POST'],
          github_fork_repo: ['https://api.github.com/repos/acme/tools/forks', 'POST'],
        };
        const [url, init] = github.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(expected[name][0]);
        expect(init.method ?? 'GET').toBe(expected[name][1]);
      }
    } finally {
      jest.mocked(prisma.gitHubRepoKey.findUnique).mockResolvedValue(null);
    }
  });
});
