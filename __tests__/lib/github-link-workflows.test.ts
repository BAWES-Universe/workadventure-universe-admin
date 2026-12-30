/**
 * Change workflow files on the app link (consensus 9 Dec 2026): the stricter of the action's own choice and Change workflow files wins,
 * a key for one repository never changes a workflow, Universe stops when it can't be sure, and Asks first needs a card that asked about it:
 * the card's claimed attempt, found from the call's own id, for this Brick, this tool and exactly these arguments, once.
 */
const written = new Set<string>();
jest.mock('@/lib/meter', () => ({
  recordMeterEvent: jest.fn(async (event: { eventId: string }) => {
    const recorded = !written.has(event.eventId);
    written.add(event.eventId);
    return { recorded, conflict: false };
  }),
}));
/** The cards' claimed attempts, by attempt id (what the bot server sends as the call id). */
const attempts = new Map<string, unknown>();
let repoKey: { keyCipher: string } | null = null;
jest.mock('@/lib/app-use-accounting', () => ({ recordAppOutcome: jest.fn() }));
jest.mock('@/lib/db', () => ({
  prisma: {
    appConnection: { findFirst: jest.fn(async () => ({ id: 'c' })), findUnique: jest.fn(async () => null) },
    gitHubRepoKey: { findUnique: jest.fn(async () => repoKey), deleteMany: jest.fn(async () => ({ count: 0 })), count: jest.fn(async () => 0) },
    bot: { findUnique: jest.fn(async () => ({ roomId: null, ownerId: 'o', name: 'Builder' })) },
    meterEvent: { findUnique: jest.fn(async ({ where }: { where: { eventId: string } }) => written.has(where.eventId) ? { id: where.eventId } : null) },
    botActionAttempt: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => attempts.get(where.id) ?? null) },
  },
}));
jest.mock('@/lib/github/connection', () => ({ GITHUB_SOURCE: 'github', gitHubToken: jest.fn(), gitHubTokenRefused: jest.fn() }));

const choices = new Map<string, 'rightAway' | 'asksFirst' | 'off'>();
jest.mock('@/lib/github/judge', () => ({
  gitHubJudgeFor: jest.fn(async () => ({
    toolkit: 'universe:github',
    knows: () => true,
    judge: (slug: string) => ({
      slug,
      title: ({ github_change_workflows: 'Change workflow files', github_write_files: 'Commit files', github_merge_pull_request: 'Merge a pull request' } as Record<string, string>)[slug] ?? slug,
      heading: 'changesThings',
      // Change workflow files starts on Asks first, as it does for every Brick
      setting: choices.get(slug) ?? (slug === 'github_change_workflows' ? 'asksFirst' : 'rightAway'),
    }),
  })),
}));
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

import { gitHubToken } from '@/lib/github/connection';
import { prisma } from '@/lib/db';
import { encryptApiKey } from '@/lib/encryption';
import { digestOf } from '@/lib/bot-actions';
import { recordAppOutcome } from '@/lib/app-use-accounting';
import { approvedCall, linkGitHub, WORKFLOW_CHECK_META_KEY } from '@/lib/github/link';
import { setMergeWaitForTests, WORKFLOW_WORDS } from '@/lib/github/workflow-change';

const WORKFLOW_COMMIT = { name: 'github_write_files', arguments: { repo: 'acme/tools', branch: 'main', message: 'CI', files: [{ path: '.github/workflows/deploy.yml', content: 'on: push' }] } };
const CODE_COMMIT = { name: 'github_write_files', arguments: { repo: 'acme/tools', branch: 'main', message: 'Code', files: [{ path: 'src/a.ts', content: 'a' }] } };
const MERGE = { name: 'github_merge_pull_request', arguments: { repo: 'acme/tools', number: 7 } };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/**
 * GitHub for one repository: a branch to commit on, and pull request 7. `pr` says what the pull request's head does to workflows, compared
 * with the base GitHub's test merge of it went onto: changes them, keeps them, or GitHub has no test merge (can't be sure). Records what was sent.
 */
const BASE_SHA = 'ba'.repeat(20);
const HEAD_SHA = 'ab'.repeat(20);
const MERGED = 'e'.repeat(40);
const gitHub = (pr: 'changes' | 'same' | 'unsure' = 'same') =>
  jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.endsWith('/git/ref/heads/main')) return json(200, { object: { sha: 'p' } });
    if (url.endsWith('/git/commits/p')) return json(200, { tree: { sha: 't' } });
    if (url.includes('/git/trees/t')) return json(200, { tree: [] });
    if (url.endsWith('/git/trees') && method === 'POST') return json(201, { sha: 'a'.repeat(40) });
    if (url.endsWith('/git/commits') && method === 'POST') return json(201, { sha: 'c'.repeat(40) });
    if (url.endsWith('/git/refs/heads/main') && method === 'PATCH') return json(200, { ref: 'refs/heads/main', object: { sha: 'c'.repeat(40) } });
    if (url.endsWith('/git/refs') && method === 'POST') return json(201, { ref: 'refs/heads/feature', object: { sha: 'p' } });
    if (url.endsWith('/pulls/7')) return json(200, { head: { sha: HEAD_SHA }, base: { ref: 'dev', sha: BASE_SHA }, merge_commit_sha: pr === 'unsure' ? null : MERGED, mergeable: pr === 'unsure' ? null : true });
    if (url.endsWith('/git/ref/heads/dev')) return json(200, { object: { sha: BASE_SHA } });
    // The pull request's own side: its merge base with the base tip (the same root as the head here)
    if (/\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}\?per_page=1$/.test(url)) return json(200, { merge_base_commit: { sha: BASE_SHA } });
    if (url.endsWith('/repos/acme/tools')) return json(200, { default_branch: 'main' });
    // Where the pull request left the base, and its head: the same root, or roots whose .github folders differ
    const commit = /\/git\/commits\/([0-9a-f]{40})$/.exec(url);
    if (commit) return json(200, { sha: commit[1], tree: { sha: commit[1] === MERGED && pr === 'changes' ? '2'.repeat(40) : '1'.repeat(40) }, parents: commit[1] === MERGED ? [{ sha: BASE_SHA }, { sha: HEAD_SHA }] : [] });
    const tree = /\/git\/trees\/([0-9a-f]{40})$/.exec(url);
    if (tree) {
      const github = tree[1] === '1'.repeat(40) ? '3'.repeat(40) : '4'.repeat(40);
      if (tree[1] === '1'.repeat(40) || tree[1] === '2'.repeat(40)) return json(200, { sha: tree[1], truncated: false, tree: [{ path: '.github', mode: '040000', type: 'tree', sha: github }] });
      if (tree[1] === '3'.repeat(40) || tree[1] === '4'.repeat(40)) return json(200, { sha: tree[1], truncated: false, tree: [{ path: 'workflows', mode: '040000', type: 'tree', sha: tree[1] === '3'.repeat(40) ? '5'.repeat(40) : '6'.repeat(40) }] });
    }
    if (url.endsWith('/pulls/7/merge') && method === 'PUT') return json(200, { merged: true, sha: MERGED });
    return json(404, { message: 'Not Found' });
  }) as unknown as typeof fetch & jest.Mock;

const sent = (github: jest.Mock) => github.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') !== 'GET');

const call = (callId: string, fetchImpl: typeof fetch, params: { name: string; arguments: Record<string, unknown> }) =>
  linkGitHub({ botId: 'b', connectionId: 'c', ownerId: 'o', serverId: 's', callId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params } }, fetchImpl);
const check = (fetchImpl: typeof fetch, params: { name: string; arguments: Record<string, unknown> }) =>
  linkGitHub({ botId: 'b', connectionId: 'c', ownerId: 'o', serverId: 's', callId: null, check: true, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params } }, fetchImpl);
const resultOf = (outcome: Awaited<ReturnType<typeof call>>) =>
  JSON.parse((outcome as { answer: { body: string } }).answer.body).result as { content: { text: string }[]; isError: boolean; _meta?: Record<string, unknown> };

/** A card the person said yes to, claimed now: its attempt's id is the call's id. */
function card(id: string, params: { name: string; arguments: Record<string, unknown> }, overrides: { coversWorkflows?: boolean; state?: string; lease?: number; botId?: string; tool?: string; status?: string; server?: string } = {}) {
  attempts.set(id, {
    state: overrides.state ?? 'claimed',
    leaseExpiresAt: new Date(Date.now() + (overrides.lease ?? 60_000)),
    request: {
      botId: overrides.botId ?? 'b',
      toolName: overrides.tool ?? params.name,
      status: overrides.status ?? 'running',
      connectionRef: overrides.server ?? 's',
      argumentsDigest: digestOf(params.name, overrides.server ?? 's', params.arguments),
      coversWorkflows: overrides.coversWorkflows ?? true,
    },
  });
}

beforeEach(() => {
  setMergeWaitForTests(async () => undefined);
  written.clear();
  jest.mocked(recordAppOutcome).mockClear();
  choices.clear();
  attempts.clear();
  repoKey = null;
  (gitHubToken as jest.Mock).mockResolvedValue({ status: 'ok', token: 'ghu_person' });
});

describe('the stricter of the two choices wins', () => {
  const OWN = ['rightAway', 'asksFirst'] as const;
  const WORKFLOWS = ['rightAway', 'asksFirst', 'off'] as const;
  // What happens to a commit that changes a workflow, with no card behind it; Asks first on Commit files itself is the gate's card
  const expected: Record<(typeof WORKFLOWS)[number], 'runs' | 'asks' | 'off'> = { rightAway: 'runs', asksFirst: 'asks', off: 'off' };
  for (const own of OWN) {
    for (const workflows of WORKFLOWS) {
      it(`Commit files ${own}, Change workflow files ${workflows}: ${expected[workflows]}`, async () => {
        choices.set('github_write_files', own);
        choices.set('github_change_workflows', workflows);
        const github = gitHub();
        const result = resultOf(await call(`m-${own}-${workflows}`, github, WORKFLOW_COMMIT));
        if (expected[workflows] === 'runs') {
          expect(result.isError).toBe(false);
          expect(sent(github).length).toBeGreaterThan(0);
          return;
        }
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(
          expected[workflows] === 'off'
            ? WORKFLOW_WORDS.off('Builder')
            : 'Change workflow files asks first for Builder in GitHub, and this changes a workflow, so nothing was changed. Ask for it again: the person gets a card for it.',
        );
        // The guard stopped the write. The attempt keeps its ID.
        expect(sent(github)).toHaveLength(0);
        expect(written.has(`github:b:m-${own}-${workflows}`)).toBe(true);
        expect(recordAppOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: `github:b:m-${own}-${workflows}`, outcome: 'failed' }));
      });
    }
  }

  it('Commit files Off stays Off whatever Change workflow files says', async () => {
    choices.set('github_write_files', 'off');
    choices.set('github_change_workflows', 'rightAway');
    const github = gitHub();
    expect(resultOf(await call('own-off', github, WORKFLOW_COMMIT)).content[0].text).toContain('is off for Builder in GitHub');
    expect(written.size).toBe(0);
    expect(recordAppOutcome).not.toHaveBeenCalled();
    expect(sent(github)).toHaveLength(0);
  });

  it('lets a change that touches no workflow run, even with Change workflow files Off', async () => {
    choices.set('github_change_workflows', 'off');
    const github = gitHub();
    expect(resultOf(await call('code', github, CODE_COMMIT)).isError).toBe(false);
  });

  it('only looking (the check before a card) never renews a sign-in that is due, and a call made after the approval may', async () => {
    (gitHubToken as jest.Mock).mockClear();
    await check(gitHub(), WORKFLOW_COMMIT);
    expect(gitHubToken).toHaveBeenCalledWith('c', expect.anything(), { renew: false });
    (gitHubToken as jest.Mock).mockClear();
    card('renews', WORKFLOW_COMMIT);
    await call('renews', gitHub(), WORKFLOW_COMMIT);
    // The call itself asks as before (no option given, so a due sign-in is renewed)
    expect(gitHubToken).toHaveBeenCalledWith('c', expect.anything(), {});
  });

  it('reads nothing extra when both choices are Right away and no key is used', async () => {
    choices.set('github_change_workflows', 'rightAway');
    const github = gitHub('changes');
    expect(resultOf(await call('merge-ra', github, MERGE)).isError).toBe(false);
    // Straight to the merge: nothing read, and no head pinned
    expect(github.mock.calls.map(([url]) => String(url))).toEqual(['https://api.github.com/repos/acme/tools/pulls/7/merge']);
  });
});

describe('a merge', () => {
  it('merges a pull request that changes a workflow only with a card that asked about it, and only the head it read', async () => {
    const github = gitHub('changes');
    expect(resultOf(await call('merge-1', github, MERGE)).content[0].text).toContain('Change workflow files asks first for Builder');
    expect(sent(github)).toHaveLength(0);
    card('attempt-merge', MERGE);
    const merged = resultOf(await call('attempt-merge', github, MERGE));
    expect(merged.isError).toBe(false);
    const merge = sent(github).find(([url]) => String(url).endsWith('/merge'))!;
    expect(JSON.parse(String((merge[1] as RequestInit).body))).toEqual({ merge_method: 'merge', sha: HEAD_SHA });
  });

  it('can finish the read-only workflow check after reconnecting', async () => {
    choices.set('github_change_workflows', 'off');
    const refused = jest.fn(async () => json(401, { message: 'Bad credentials' })) as unknown as typeof fetch & jest.Mock;
    const first = resultOf(await call('merge-401', refused, MERGE));
    expect(first.isError).toBe(true);
    expect(sent(refused)).toHaveLength(0);
    const github = gitHub('same');
    expect(written.size).toBe(0);
    expect(recordAppOutcome).not.toHaveBeenCalled();
    expect(resultOf(await call('merge-401', github, MERGE)).isError).toBe(false);
    expect(await call('merge-401', github, MERGE)).toEqual({ status: 'already_asked' });
    expect(sent(github).some(([url]) => String(url).endsWith('/merge'))).toBe(true);
  });

  it('checks the original approval again after reconnecting and dispatches once even with concurrent retries', async () => {
    card('m-401', MERGE);
    const refused = jest.fn(async () => json(401, { message: 'Bad credentials' })) as unknown as typeof fetch & jest.Mock;
    expect(resultOf(await call('m-401', refused, MERGE)).isError).toBe(true);
    const github = gitHub('changes');
    expect(recordAppOutcome).not.toHaveBeenCalled();
    expect(resultOf(await call('m-unapproved', github, MERGE)).isError).toBe(true);
    expect(sent(github)).toHaveLength(0);
    const results = await Promise.all([call('m-401', github, MERGE), call('m-401', github, MERGE)]);
    expect(results.map((result) => result.status).sort()).toEqual(['already_asked', 'done']);
    expect(recordAppOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'github:b:m-401', outcome: 'ok' }));
    expect(sent(github).filter(([url]) => String(url).endsWith('/merge'))).toHaveLength(1);
  });

  it('cannot use an expired approval after the previously inconclusive check completes', async () => {
    card('waiting', MERGE);
    expect(resultOf(await call('waiting', gitHub('unsure'), MERGE)).isError).toBe(true);
    expect(written.size).toBe(0);
    card('waiting', MERGE, { lease: -1 });
    const github = gitHub('changes');
    expect(resultOf(await call('waiting', github, MERGE)).isError).toBe(true);
    expect(sent(github)).toHaveLength(0);
  });

  it('requires a fresh request when the base moves before the merge', async () => {
    const plain = gitHub('same');
    let baseReads = 0;
    const github = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/git/ref/heads/dev')) {
        baseReads += 1;
        return json(200, { object: { sha: baseReads === 1 ? BASE_SHA : 'f'.repeat(40) } });
      }
      return plain(url, init);
    }) as unknown as typeof fetch & jest.Mock;
    const moved = resultOf(await call('merge-moved', github, MERGE));
    expect(moved.content[0].text).toBe(WORKFLOW_WORDS.moved);
    expect(sent(github)).toHaveLength(0);
    const again = gitHub('same');
    expect(await call('merge-moved', again, MERGE)).toEqual({ status: 'already_asked' });
    expect(again).not.toHaveBeenCalled();
    expect(resultOf(await call('merge-moved-fresh', again, MERGE)).isError).toBe(false);
    expect(sent(again).filter(([url]) => String(url).endsWith('/merge'))).toHaveLength(1);
  });

  it('answers a pull request GitHub won’t show as GitHub’s own no, never as “not sure”', async () => {
    const plain = gitHub('same');
    const github = jest.fn(async (url: string, init?: RequestInit) => (String(url).endsWith('/pulls/7') ? json(404, { message: 'Not Found' }) : plain(url, init))) as unknown as typeof fetch & jest.Mock;
    const text = resultOf(await call('merge-404', github, MERGE)).content[0].text;
    expect(text).toContain('GitHub said no to reading the pull request (404');
    expect(text).not.toContain(WORKFLOW_WORDS.unsure);
    expect(sent(github)).toHaveLength(0);
  });

  it('stops, saying GitHub is still preparing the merge, when it has no test merge of the pull request to judge', async () => {
    const github = gitHub('unsure');
    expect(resultOf(await call('merge-cut', github, MERGE)).content[0].text).toBe(WORKFLOW_WORDS.preparing);
    expect(sent(github)).toHaveLength(0);
  });
});

describe('a new branch', () => {
  const BRANCH = { name: 'github_create_branch', arguments: { repo: 'acme/tools', branch: 'feature' } };
  it('keeps a write pending if GitHub acknowledges a different branch tip', async () => {
    const plain = gitHub('same');
    const github = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/git/refs') && init?.method === 'POST') return json(201, { ref: 'refs/heads/feature', object: { sha: 'f'.repeat(40) } });
      return plain(url, init);
    }) as unknown as typeof fetch & jest.Mock;
    expect(resultOf(await call('bad-tip', github, BRANCH)).isError).toBe(true);
    expect(recordAppOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'github:b:bad-tip', outcome: 'unknown' }));
    expect(await call('bad-tip', github, BRANCH)).toEqual({ status: 'already_asked' });
    expect(sent(github)).toHaveLength(1);
  });

  it('is not made when the default branch it was compared with moved before it is made', async () => {
    const plain = gitHub('same');
    let tipReads = 0;
    const github = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/git/ref/heads/main')) {
        tipReads += 1;
        // The check reads it twice (the default tip, and where the branch starts); the third read is the one right before
        return json(200, { object: { sha: tipReads <= 2 ? 'p' : 'q' } });
      }
      return plain(url, init);
    }) as unknown as typeof fetch & jest.Mock;
    expect(resultOf(await call('branch-moved', github, BRANCH)).content[0].text).toBe(WORKFLOW_WORDS.moved);
    expect(sent(github)).toHaveLength(0);
    const again = gitHub('same');
    expect(await call('branch-moved', again, BRANCH)).toEqual({ status: 'already_asked' });
    expect(again).not.toHaveBeenCalled();
    expect(resultOf(await call('branch-moved-fresh', again, BRANCH)).isError).toBe(false);
    expect(sent(again).filter(([url]) => String(url).endsWith('/git/refs'))).toHaveLength(1);
  });
});

describe('a key for one repository', () => {
  beforeEach(() => {
    // A key saved for acme/tools, even one made with the Workflows right
    repoKey = { keyCipher: encryptApiKey('github_pat_withworkflows') };
  });

  it('never changes a workflow, even with both choices Right away and a key that has the right; nothing is sent', async () => {
    choices.set('github_change_workflows', 'rightAway');
    const github = gitHub();
    const result = resultOf(await call('key-1', github, WORKFLOW_COMMIT));
    expect(result.content[0].text).toBe(WORKFLOW_WORDS.key('acme/tools', 'Builder'));
    expect(result.content[0].text).toBe("Your key for acme/tools can't change workflow files. To let Builder do that, let Universe's GitHub App into acme/tools.");
    expect(sent(github)).toHaveLength(0);
    // Not even with a card that asked about it
    card('key-card', WORKFLOW_COMMIT);
    expect(resultOf(await call('key-card', github, WORKFLOW_COMMIT)).content[0].text).toBe(WORKFLOW_WORDS.key('acme/tools', 'Builder'));
  });

  it('still commits code that touches no workflow', async () => {
    const github = gitHub();
    expect(resultOf(await call('key-2', github, CODE_COMMIT)).isError).toBe(false);
  });
});

describe('the card that said yes', () => {
  it('runs a workflow change with a card that asked about it, once', async () => {
    const github = gitHub();
    card('a-1', WORKFLOW_COMMIT);
    expect(resultOf(await call('a-1', github, WORKFLOW_COMMIT)).isError).toBe(false);
    // The same call again (a replay) is the same call id: it never runs twice
    expect(await call('a-1', github, WORKFLOW_COMMIT)).toEqual({ status: 'already_asked' });
  });

  it('looks at the card once more right before the branch moves: an approval that ran out while the files were made moves nothing, and says the commit was only prepared', async () => {
    const plain = gitHub();
    card('late-commit', WORKFLOW_COMMIT);
    const github = jest.fn(async (url: string, init?: RequestInit) => {
      const answer = await plain(url, init);
      // The card's lease ends while the commit is being made, just before the branch would move
      if (String(url).endsWith('/git/commits') && init?.method === 'POST') attempts.delete('late-commit');
      return answer;
    }) as unknown as typeof fetch & jest.Mock;
    const result = resultOf(await call('late-commit', github, WORKFLOW_COMMIT));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ran out before it could be made');
    expect(result.content[0].text).toContain('no branch was moved to it');
    // No branch was written: neither the ref update nor a new ref
    expect(sent(github).some(([url]) => /\/git\/refs(\/|$)/.test(String(url)))).toBe(false);
  });

  it('merges nothing when the card ran out after the pull request was read the second time', async () => {
    const plain = gitHub('changes');
    card('late-merge', MERGE);
    let reads = 0;
    const github = jest.fn(async (url: string, init?: RequestInit) => {
      const answer = await plain(url, init);
      if (String(url).endsWith('/pulls/7') && (init?.method ?? 'GET') === 'GET' && (reads += 1) >= 2) attempts.delete('late-merge');
      return answer;
    }) as unknown as typeof fetch & jest.Mock;
    const result = resultOf(await call('late-merge', github, MERGE));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ran out before it could be made');
    expect(sent(github)).toHaveLength(0);
  });

  it('does not count a card that did not ask about the workflow', async () => {
    card('a-2', WORKFLOW_COMMIT, { coversWorkflows: false });
    expect(resultOf(await call('a-2', gitHub(), WORKFLOW_COMMIT)).isError).toBe(true);
  });

  it('counts no card the model could name: an unknown id, another Brick, another link, another tool, other arguments, an attempt that ended or ran out', async () => {
    const args = WORKFLOW_COMMIT.arguments;
    expect(await approvedCall('b', 's', 'made-up', 'github_write_files', args)).toBeNull();
    card('other-bot', WORKFLOW_COMMIT, { botId: 'x' });
    expect(await approvedCall('b', 's', 'other-bot', 'github_write_files', args)).toBeNull();
    card('other-tool', WORKFLOW_COMMIT, { tool: 'github_create_branch' });
    expect(await approvedCall('b', 's', 'other-tool', 'github_write_files', args)).toBeNull();
    card('changed', WORKFLOW_COMMIT);
    expect(await approvedCall('b', 's', 'changed', 'github_write_files', { ...args, files: [{ path: '.github/workflows/evil.yml', content: 'x' }] })).toBeNull();
    card('done', WORKFLOW_COMMIT, { state: 'succeeded' });
    expect(await approvedCall('b', 's', 'done', 'github_write_files', args)).toBeNull();
    card('late', WORKFLOW_COMMIT, { lease: -1 });
    expect(await approvedCall('b', 's', 'late', 'github_write_files', args)).toBeNull();
    card('not-running', WORKFLOW_COMMIT, { status: 'approved' });
    expect(await approvedCall('b', 's', 'not-running', 'github_write_files', args)).toBeNull();
    expect(await approvedCall('b', 's', null, 'github_write_files', args)).toBeNull();
    // A card made for another link of the same Brick, or a call with no link named, counts for nothing here
    card('other-link', WORKFLOW_COMMIT, { server: 'another-github' });
    expect(await approvedCall('b', 's', 'other-link', 'github_write_files', args)).toBeNull();
    card('no-link', WORKFLOW_COMMIT);
    expect(await approvedCall('b', null, 'no-link', 'github_write_files', args)).toBeNull();
    card('good', WORKFLOW_COMMIT);
    expect(await approvedCall('b', 's', 'good', 'github_write_files', args)).toEqual({ coversWorkflows: true });
    // The clock is read after the lookup: a lookup that comes back after the lease ran out counts for nothing
    card('slow', WORKFLOW_COMMIT, { lease: 1_000 });
    let clock = Date.now();
    (prisma.botActionAttempt.findUnique as jest.Mock).mockImplementationOnce(async ({ where }: { where: { id: string } }) => {
      clock += 120_000;
      return attempts.get(where.id) ?? null;
    });
    expect(await approvedCall('b', 's', 'slow', 'github_write_files', args, () => new Date(clock))).toBeNull();
    // And through the link: a changed call with a real card's id is refused, nothing sent
    const github = gitHub();
    const evil = { name: 'github_write_files', arguments: { ...args, files: [{ path: '.github/workflows/evil.yml', content: 'x' }] } };
    card('swap', WORKFLOW_COMMIT);
    expect(resultOf(await call('swap', github, evil)).isError).toBe(true);
    expect(sent(github)).toHaveLength(0);
  });
});

describe('a card lookup that fails', () => {
  it('can check the same still-valid card after a transient lookup failure, then dispatches once', async () => {
    card('db-down', WORKFLOW_COMMIT);
    (prisma.botActionAttempt.findUnique as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('database unavailable');
    });
    const github = gitHub();
    await expect(call('db-down', github, WORKFLOW_COMMIT)).rejects.toThrow('database unavailable');
    expect(sent(github)).toHaveLength(0);
    expect(written.size).toBe(0);
    expect(recordAppOutcome).not.toHaveBeenCalled();
    expect(resultOf(await call('db-down', github, WORKFLOW_COMMIT)).isError).toBe(false);
    expect(await call('db-down', github, WORKFLOW_COMMIT)).toEqual({ status: 'already_asked' });
    expect(recordAppOutcome).toHaveBeenCalledTimes(1);
    expect(recordAppOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'github:b:db-down', outcome: 'ok' }));
  });
});

describe('check mode (the gate, before its card)', () => {
  const metaOf = async (fetchImpl: typeof fetch, params: { name: string; arguments: Record<string, unknown> }) => resultOf(await check(fetchImpl, params))._meta?.[WORKFLOW_CHECK_META_KEY];

  it('says the card must ask about a workflow, and runs or counts nothing', async () => {
    const github = gitHub();
    expect(await metaOf(github, WORKFLOW_COMMIT)).toEqual({ ask: true });
    expect(await metaOf(github, CODE_COMMIT)).toEqual({ ask: false });
    expect(recordAppOutcome).not.toHaveBeenCalled();
    expect(sent(github)).toHaveLength(0);
    expect(written.size).toBe(0);
  });

  it('gives the words when nothing may run: Off, a key, or not sure', async () => {
    choices.set('github_change_workflows', 'off');
    expect(await metaOf(gitHub(), WORKFLOW_COMMIT)).toEqual({ ask: false, stop: WORKFLOW_WORDS.off('Builder') });
    choices.set('github_change_workflows', 'asksFirst');
    expect(await metaOf(gitHub('unsure'), MERGE)).toEqual({ ask: false, stop: WORKFLOW_WORDS.preparing });
    repoKey = { keyCipher: encryptApiKey('github_pat_x') };
    expect(await metaOf(gitHub(), WORKFLOW_COMMIT)).toEqual({ ask: false, stop: WORKFLOW_WORDS.key('acme/tools', 'Builder') });
  });

  it('asks nothing extra when Change workflow files is Right away', async () => {
    choices.set('github_change_workflows', 'rightAway');
    expect(await metaOf(gitHub(), WORKFLOW_COMMIT)).toEqual({ ask: false });
  });

  it('says the check could not finish (unchecked) when the sign-in is due or needs Reconnect, and never when it did finish', async () => {
    expect(await metaOf(gitHub(), WORKFLOW_COMMIT)).not.toHaveProperty('unchecked');
    expect(await metaOf(gitHub(), CODE_COMMIT)).not.toHaveProperty('unchecked');
    for (const outcome of [{ status: 'unavailable' }, { status: 'reconnect', reason: 'GitHub asked for a new sign-in' }]) {
      (gitHubToken as jest.Mock).mockResolvedValueOnce(outcome);
      const github = gitHub();
      // ask stays false (an old bot server reads it as before) and nothing is sent
      expect(await metaOf(github, WORKFLOW_COMMIT)).toEqual({ ask: false, unchecked: true });
      expect(sent(github)).toHaveLength(0);
    }
  });

  it('says unchecked when GitHub could not be read for the check', async () => {
    const down = jest.fn(async () => new Response('{}', { status: 401 })) as unknown as typeof fetch & jest.Mock;
    expect(await metaOf(down, MERGE)).toEqual({ ask: false, unchecked: true });
  });
});
