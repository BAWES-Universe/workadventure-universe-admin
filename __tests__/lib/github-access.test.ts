/**
 * When GitHub says no to a Brick (permission card, mock approved 7 Dec 2026): Universe finds which case it is, gives the Brick plain
 * words and the person a card, and keeps a key for just one repository when the person saves one.
 */
import crypto from 'crypto';

const keys = new Map<string, { keyCipher: string; login: string | null; updatedAt: Date; createdAt: Date }>();
const keyId = (where: { connectionId_repo: { connectionId: string; repo: string } }) => `${where.connectionId_repo.connectionId}|${where.connectionId_repo.repo}`;
let connectionRow: Record<string, unknown> | null = null;
// Whether the connection's row is still there when a key is saved (Disconnect may take it meanwhile)
let connectionHeld = true;

jest.mock('@/lib/db', () => ({
  prisma: {
    $transaction: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => {
      const { prisma } = jest.requireMock('@/lib/db');
      // The raw reads are the connection's row, and the account a repository key belongs to
      const $queryRaw = jest.fn(async (parts: TemplateStringsArray, connectionId: string, repo: string) =>
        parts[0].includes('github_repo_keys') ? [{ login: keys.get(`${connectionId}|${repo}`)?.login ?? null }] : connectionHeld ? [{ one: 1 }] : [],
      );
      return run({ ...prisma, $queryRaw });
    }),
    // No Brick uses the connection here, so there is nothing approved to end
    botMcpServer: { findMany: jest.fn(async () => []) },
    appConnection: {
      findFirst: jest.fn(async () => connectionRow),
      findUnique: jest.fn(async () => connectionRow),
    },
    gitHubRepoKey: {
      findUnique: jest.fn(async ({ where }: { where: { connectionId_repo: { connectionId: string; repo: string } } }) => keys.get(keyId(where)) ?? null),
      upsert: jest.fn(async ({ where, create, update }: { where: { connectionId_repo: { connectionId: string; repo: string } }; create: { keyCipher: string; login: string }; update: { keyCipher: string; login: string } }) => {
        const id = keyId(where);
        const now = new Date();
        const row = keys.get(id);
        keys.set(id, row ? { ...row, ...update, updatedAt: now } : { keyCipher: create.keyCipher, login: create.login, createdAt: now, updatedAt: now });
        return {};
      }),
      // A keyCipher in the where must match the stored value too, as in the database
      deleteMany: jest.fn(async ({ where }: { where: { connectionId: string; repo: string; keyCipher?: string } }) => {
        const id = `${where.connectionId}|${where.repo}`;
        if (where.keyCipher !== undefined && keys.get(id)?.keyCipher !== where.keyCipher) return { count: 0 };
        return { count: keys.delete(id) ? 1 : 0 };
      }),
      count: jest.fn(async ({ where }: { where: { connectionId: string } }) => [...keys.keys()].filter((id) => id.startsWith(`${where.connectionId}|`)).length),
      findMany: jest.fn(async ({ where }: { where: { connectionId: string } }) =>
        [...keys.entries()].filter(([id]) => id.startsWith(`${where.connectionId}|`)).map(([id, row]) => ({ repo: id.split('|')[1], login: row.login, updatedAt: row.updatedAt })),
      ),
    },
  },
}));

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
jest.mock('@/lib/github/app', () => {
  const actual = jest.requireActual('@/lib/github/app');
  return { ...actual, getGitHubApp: jest.fn(async () => ({ appId: 1, slug: 'bawes-universe', clientId: 'cid', clientSecret: 's', webhookSecret: null, pem: PEM, htmlUrl: 'https://github.com/apps/bawes-universe' })) };
});

jest.mock('@/lib/github/connection', () => {
  const actual = jest.requireActual('@/lib/github/connection');
  return { ...actual, gitHubToken: jest.fn(async () => ({ status: 'ok', token: 'ghu_sara', login: 'sara', githubId: 7 })), gitHubTokenRefused: jest.fn(async () => undefined) };
});

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

import { encryptApiKey } from '@/lib/encryption';
import { gitHubTokenRefused } from '@/lib/github/connection';
import {
  accessCase,
  accessWords,
  allowAttempt,
  cleanRepo,
  countedAttempts,
  MAX_REPO_KEYS,
  dropRepoKey,
  forgetAccessLooks,
  keyIdOf,
  keyPageUrl,
  keyRefusedMessage,
  letInUrl,
  lookAtAccess,
  saveRepoKey,
  tokenForRepo,
  tokenRefused,
  listRepoKeys,
} from '@/lib/github/access';

type Route = [string, string, number, unknown];

/** A pretend GitHub: each request is matched by method and path (the first match answers, and stays); unknown ones are 404. */
function fakeGitHub(routes: Route[]) {
  const calls: { method: string; url: string; auth: string }[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, url, auth: headers.Authorization ?? '' });
    const route = routes.find(([m, path]) => m === method && new URL(url).pathname === path);
    // The App's list of the person's waiting requests is always readable (the person's id is known): none waiting unless a test says so
    if (!route && method === 'GET' && new URL(url).pathname === '/app/installation-requests') return new Response('[]', { status: 200 });
    if (!route) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    return new Response(JSON.stringify(route[3]), { status: route[2] });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ORG: Route = ['GET', '/users/BAWES-Universe', 200, { id: 4242, login: 'BAWES-Universe', type: 'Organization' }];
const SARA: Route = ['GET', '/users/sara', 200, { id: 7, login: 'sara', type: 'User' }];
const IN: Route = ['GET', '/repos/BAWES-Universe/universe-ux/installation', 200, { id: 1 }];
const ON_ORG: Route = ['GET', '/orgs/BAWES-Universe/installation', 200, { id: 1 }];
const CAN_PUSH: Route = ['GET', '/repos/BAWES-Universe/universe-ux', 200, { full_name: 'BAWES-Universe/universe-ux', permissions: { push: true } }];
// The person's own installations of Universe's App, read with their own token
const NO_INSTALLS: Route = ['GET', '/user/installations', 200, { installations: [] }];
const ORG_PICKED: Route = ['GET', '/user/installations', 200, { installations: [{ id: 9, account: { login: 'BAWES-Universe' }, repository_selection: 'selected' }] }];
const ORG_ALL: Route = ['GET', '/user/installations', 200, { installations: [{ id: 9, account: { login: 'BAWES-Universe' }, repository_selection: 'all' }] }];
const TICKED: Route = ['GET', '/user/installations/9/repositories', 200, { total_count: 1, repositories: [{ full_name: 'BAWES-Universe/universe-ux' }] }];
const NOT_TICKED: Route = ['GET', '/user/installations/9/repositories', 200, { total_count: 1, repositories: [{ full_name: 'BAWES-Universe/other' }] }];
const READS_ONLY: Route = ['GET', '/repos/BAWES-Universe/universe-ux', 200, { full_name: 'BAWES-Universe/universe-ux', permissions: { push: false } }];

const ask = (over: Partial<Parameters<typeof accessCase>[0]> = {}) => ({ repo: 'BAWES-Universe/universe-ux', token: 'ghu_sara', login: 'sara', ownKey: false, usedRepoKey: false, status: 403 as const, ...over });

beforeEach(() => {
  keys.clear();
  forgetAccessLooks();
  connectionHeld = true;
  connectionRow = { id: 'c', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_sara', login: 'sara', githubId: 7 })) };
});

// Only the person's own requests may be read as the App; never whether the App is in a repository or on an account
const askedAsApp = (calls: { url: string }[]) => calls.filter((one) => new URL(one.url).pathname.endsWith('/installation'));
/** Every request but the one for the person's own requests to owners went with the person's own sign-in, never as the App. */
const onlySignIn = (calls: { url: string; auth: string }[], signIn = 'Bearer ghu_sara') => {
  const asPerson = calls.filter((one) => new URL(one.url).pathname !== '/app/installation-requests');
  expect(asPerson.length).toBeGreaterThan(0);
  for (const one of asPerson) expect({ url: one.url, auth: one.auth }).toEqual({ url: one.url, auth: signIn });
};

describe('which case a refusal is', () => {
  it('Universe is not on the account for the person: not let in', async () => {
    const github = fakeGitHub([ORG, NO_INSTALLS]);
    expect(await accessCase(ask(), github.impl)).toEqual({
      kind: 'card',
      card: { repo: 'BAWES-Universe/universe-ux', account: 'BAWES-Universe', accountType: 'Organization', case: 'not_let_in', yours: false, partly: false },
    });
    // Read with the person's own sign-in only
    expect(github.calls.find((one) => one.url.includes('/user/installations'))?.auth).toBe('Bearer ghu_sara');
  });

  it('on the account, but this repository is not ticked (the 7 Dec case)', async () => {
    expect(await accessCase(ask(), fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]).impl)).toMatchObject({ kind: 'card', card: { case: 'not_let_in', partly: true } });
  });

  it('a public repository the sign-in can read is not "in" until Universe is let in there', async () => {
    expect(await accessCase(ask(), fakeGitHub([ORG, NO_INSTALLS, CAN_PUSH]).impl)).toMatchObject({ kind: 'card', card: { case: 'not_let_in' } });
    expect(await accessCase(ask(), fakeGitHub([ORG, ORG_PICKED, NOT_TICKED, CAN_PUSH]).impl)).toMatchObject({ kind: 'card', card: { case: 'not_let_in', partly: true } });
  });

  it('never asks as Universe’s App, and a repository the person can’t see answers like one that is not there', async () => {
    // Universe is in a private repository the person can't see: GitHub leaves it out of their list, as it would a missing one
    const hiddenOne = fakeGitHub([ORG, IN, ON_ORG, ORG_PICKED, NOT_TICKED]);
    const missing = fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]);
    const hiddenAnswer = await accessCase(ask(), hiddenOne.impl);
    expect(hiddenAnswer).toEqual(await accessCase(ask({ repo: 'BAWES-Universe/universe-ux' }), missing.impl));
    expect(askedAsApp(hiddenOne.calls)).toEqual([]);
    // The account, the installations and the repository are each read with the person's own sign-in
    onlySignIn(hiddenOne.calls);
    const pushing = fakeGitHub([ORG, ORG_PICKED, TICKED, CAN_PUSH]);
    await accessCase(ask(), pushing.impl);
    expect(pushing.calls.map((one) => new URL(one.url).pathname)).toEqual(
      expect.arrayContaining(['/users/BAWES-Universe', '/user/installations', '/user/installations/9/repositories', '/repos/BAWES-Universe/universe-ux']),
    );
    onlySignIn(pushing.calls);
  });

  it('finds the owner’s installation on a later page of the person’s installations; past the pages read it cannot tell', async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, account: { login: `other-${i}` }, repository_selection: 'all' }));
    const paged = (async (url: string, init: RequestInit = {}) => {
      const where = new URL(url);
      if (where.pathname === '/users/BAWES-Universe') return new Response(JSON.stringify(ORG[3]), { status: 200 });
      if (where.pathname === '/user/installations') {
        const page = Number(where.searchParams.get('page') ?? '1');
        const rows = page === 1 ? others : [{ id: 9, account: { login: 'BAWES-Universe' }, repository_selection: 'all' }];
        return new Response(JSON.stringify({ total_count: 101, installations: rows }), { status: 200 });
      }
      if (where.pathname === '/repos/BAWES-Universe/universe-ux') return new Response(JSON.stringify(CAN_PUSH[3]), { status: 200 });
      void init;
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    // Before: only the first page was read, and the App on BAWES-Universe was missed ("not let in")
    expect(await accessCase(ask({ status: 404 }), paged)).toEqual({ kind: 'reachable' });
    const endless = (async (url: string) => {
      const where = new URL(url);
      if (where.pathname === '/users/BAWES-Universe') return new Response(JSON.stringify(ORG[3]), { status: 200 });
      if (where.pathname === '/user/installations') return new Response(JSON.stringify({ total_count: 10_000, installations: others }), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    expect(await accessCase(ask(), endless)).toEqual({ kind: 'unknown' });
  });

  it('the person’s own account: they can let it in themselves', async () => {
    expect(await accessCase(ask({ repo: 'sara/notes' }), fakeGitHub([SARA, NO_INSTALLS]).impl)).toMatchObject({ kind: 'card', card: { yours: true, accountType: 'User', case: 'not_let_in' } });
  });

  it('let in, but the person may only read', async () => {
    expect(await accessCase(ask(), fakeGitHub([ORG, ORG_PICKED, TICKED, READS_ONLY]).impl)).toMatchObject({ kind: 'card', card: { case: 'read_only' } });
  });

  it('let in (ticked, or every repository) and the person may change it: no card, what was asked is not there or a rule said no', async () => {
    expect(await accessCase(ask({ status: 404 }), fakeGitHub([ORG, ORG_PICKED, TICKED, CAN_PUSH]).impl)).toEqual({ kind: 'reachable' });
    expect(await accessCase(ask({ status: 404 }), fakeGitHub([ORG, ORG_ALL, CAN_PUSH]).impl)).toEqual({ kind: 'reachable' });
  });

  it('cannot tell when GitHub does not answer, or the account is unknown', async () => {
    expect(await accessCase(ask(), fakeGitHub([ORG, ['GET', '/user/installations', 500, {}]]).impl)).toEqual({ kind: 'unknown' });
    expect(await accessCase(ask(), fakeGitHub([ORG, ORG_PICKED, TICKED, ['GET', '/repos/BAWES-Universe/universe-ux', 500, {}]]).impl)).toEqual({ kind: 'unknown' });
    expect(await accessCase(ask(), fakeGitHub([]).impl)).toEqual({ kind: 'unknown' });
    expect(await accessCase(ask({ repo: 'not a repo' }), fakeGitHub([ORG]).impl)).toEqual({ kind: 'unknown' });
  });

  it('a key for this repository: a 403 is the key short of rights; a 404 is the key not reaching it, unless it reads it fine', async () => {
    expect(await accessCase(ask({ usedRepoKey: true }), fakeGitHub([ORG]).impl)).toMatchObject({ kind: 'card', card: { case: 'key_refused' } });
    expect(await accessCase(ask({ usedRepoKey: true, status: 404 }), fakeGitHub([ORG]).impl)).toMatchObject({ kind: 'card', card: { case: 'key_refused' } });
    expect(await accessCase(ask({ usedRepoKey: true, status: 404 }), fakeGitHub([ORG, CAN_PUSH]).impl)).toEqual({ kind: 'reachable' });
    // A look at the repository that fails says nothing about the key: not called refused
    expect(await accessCase(ask({ usedRepoKey: true, status: 404 }), fakeGitHub([ORG, ['GET', '/repos/BAWES-Universe/universe-ux', 503, {}]]).impl)).toEqual({ kind: 'unknown' });
  });

  it('a key of the person’s own: only what they may do matters, not the App', async () => {
    expect(await accessCase(ask({ ownKey: true }), fakeGitHub([ORG, READS_ONLY]).impl)).toMatchObject({ kind: 'card', card: { case: 'read_only' } });
    expect(await accessCase(ask({ ownKey: true }), fakeGitHub([ORG, CAN_PUSH]).impl)).toEqual({ kind: 'reachable' });
  });
});

describe('the words the Brick reads', () => {
  const card = { repo: 'BAWES-Universe/universe-ux', account: 'BAWES-Universe', accountType: 'Organization' as const, case: 'not_let_in' as const, yours: false, partly: true };

  it('say the work is safe, name the card, and never send the person to a settings page or an error code', () => {
    for (const one of [card, { ...card, case: 'read_only' as const }, { ...card, case: 'key_refused' as const }, { ...card, yours: true, partly: false }]) {
      const words = accessWords(one);
      expect(words).toMatch(/safe with you|card/);
      expect(words).toContain('do not name settings pages');
      expect(words).not.toMatch(/Where it works|403|404|integration/);
    }
    expect(accessWords(card)).toContain('it is in BAWES-Universe, but universe-ux is not ticked');
    expect(accessWords({ ...card, case: 'read_only' })).toContain('github_fork_repo');
  });

  it('say nothing was changed and to do the same again only when the tool says nothing changed', () => {
    for (const one of [card, { ...card, case: 'read_only' as const }, { ...card, case: 'key_refused' as const }]) {
      expect(accessWords(one, { changedNothing: true })).toContain('Nothing was changed.');
      const partly = accessWords(one, { changedNothing: false });
      expect(partly).not.toContain('Nothing was changed');
      expect(partly).not.toContain('do the same again');
      expect(partly).toContain('may already have been done on GitHub');
    }
    expect(accessWords(card, { changedNothing: false })).toContain('first look on GitHub at what is already there');
  });

  it('a key Universe can no longer read: save it again, or remove it and use the sign-in', () => {
    const words = accessWords({ ...card, case: 'key_refused' }, { changedNothing: true, unreadableKey: true });
    expect(words).toContain('Universe can no longer read it');
    expect(words).toContain('remove it and use their GitHub sign-in');
  });
});

describe('GitHub pages the card opens', () => {
  it('the install page on the right account, and GitHub’s new key page filled in with only what a Brick needs', () => {
    expect(letInUrl({ slug: 'bawes-universe' }, 4242)).toBe('https://github.com/apps/bawes-universe/installations/new/permissions?target_id=4242');
    expect(letInUrl({ slug: 'bawes-universe' }, null)).toBe('https://github.com/apps/bawes-universe/installations/new');
    const page = new URL(keyPageUrl('BAWES-Universe/universe-ux', 'BAWES-Universe'));
    expect(page.origin + page.pathname).toBe('https://github.com/settings/personal-access-tokens/new');
    expect(page.searchParams.get('target_name')).toBe('BAWES-Universe');
    expect(page.searchParams.get('name')!.length).toBeLessThanOrEqual(40);
    expect(page.searchParams.get('description')).toContain('universe-ux');
    expect(Object.fromEntries([...page.searchParams].filter(([name]) => !['name', 'description', 'target_name'].includes(name)))).toEqual({
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      // Running a workflow and running checks again need Actions write (as Universe's App has)
      actions: 'write',
      // No Workflows right (consensus 9 Dec, least privilege): a key never changes .github/workflows
      statuses: 'read',
    });
    // The end date is GitHub's own default: Universe picks no number for it
    expect(page.searchParams.has('expires_in')).toBe(false);
  });
});

describe('where a repository stands, for the card', () => {
  it('not let in, then asked (the person’s request waits for the owners), then in', async () => {
    const waiting: Route = ['GET', '/app/installation-requests', 200, [{ account: { login: 'BAWES-Universe', type: 'Organization' }, requester: { id: 7 } }]];
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]).impl)).toMatchObject({
      state: 'not_let_in',
      partly: true,
      letInUrl: 'https://github.com/apps/bawes-universe/installations/new/permissions?target_id=4242',
      keyPageUrl: expect.stringContaining('/settings/personal-access-tokens/new'),
      shareUrl: 'https://github.com/apps/bawes-universe/installations/new',
      hasKey: false,
    });
    // Each step comes after the few seconds a look is kept
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, NO_INSTALLS, waiting]).impl)).toMatchObject({ state: 'waiting', partly: false });
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_PICKED, TICKED, CAN_PUSH]).impl)).toMatchObject({ state: 'in' });
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_PICKED, TICKED, READS_ONLY]).impl)).toMatchObject({ state: 'read_only' });
  });

  it('a public repository the sign-in can change is not "in" while Universe is not let in there', async () => {
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, NO_INSTALLS, CAN_PUSH]).impl)).toMatchObject({ state: 'not_let_in' });
  });

  it('a repository the person can’t see answers like one that is not there, and the App is never asked about it', async () => {
    const hiddenOne = fakeGitHub([ORG, IN, ON_ORG, ORG_PICKED, NOT_TICKED]);
    const hidden = await lookAtAccess('o', 'BAWES-Universe/universe-ux', hiddenOne.impl);
    forgetAccessLooks();
    const missing = await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]).impl);
    expect(hidden).toEqual(missing);
    expect(askedAsApp(hiddenOne.calls)).toEqual([]);
  });

  it('only someone else’s request is not this person’s', async () => {
    const others: Route = ['GET', '/app/installation-requests', 200, [{ account: { login: 'BAWES-Universe', type: 'Organization' }, requester: { id: 99 } }]];
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, NO_INSTALLS, others]).impl)).toMatchObject({ state: 'not_let_in' });
  });

  it('a saved key for the repository counts as a way in; no key page for another person’s own account', async () => {
    keys.set('c|bawes-universe/universe-ux', { keyCipher: encryptApiKey('github_pat_x'), login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, NO_INSTALLS]).impl)).toMatchObject({ state: 'key', hasKey: true });
    // Universe let in and the sign-in may push: still the key, since the next try runs with it (not "in" for a sign-in it won't use)
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_ALL, CAN_PUSH]).impl)).toMatchObject({ state: 'key', hasKey: true });
    // Removed: the sign-in is what the next try uses, and it is in
    await dropRepoKey('c', 'BAWES-Universe/universe-ux');
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_ALL, CAN_PUSH]).impl)).toMatchObject({ state: 'in', hasKey: false });
    const omar: Route = ['GET', '/users/omar', 200, { id: 8, login: 'omar', type: 'User' }];
    expect(await lookAtAccess('o', 'omar/site', fakeGitHub([omar, NO_INSTALLS]).impl)).toMatchObject({ yours: false, keyPageUrl: null });
  });

  it('keeps what GitHub said for a few seconds, so the card asking every 5 seconds does not spend the person’s GitHub limit', async () => {
    const first = fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]);
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', first.impl)).toMatchObject({ state: 'not_let_in' });
    expect(first.calls.length).toBeGreaterThan(0);
    const again = fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]);
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', again.impl)).toMatchObject({ state: 'not_let_in' });
    expect(again.calls).toEqual([]);
    // On a set clock: just under 10 s after the look it is still kept, at 10 s GitHub is asked again
    const clock = jest.spyOn(Date, 'now');
    try {
      forgetAccessLooks();
      clock.mockReturnValue(1_000_000);
      expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_PICKED, NOT_TICKED]).impl)).toMatchObject({ state: 'not_let_in' });
      clock.mockReturnValue(1_009_999);
      const kept = fakeGitHub([ORG, ORG_ALL, CAN_PUSH]);
      expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', kept.impl)).toMatchObject({ state: 'not_let_in' });
      expect(kept.calls).toEqual([]);
      clock.mockReturnValue(1_010_000);
      const fresh = fakeGitHub([ORG, ORG_ALL, CAN_PUSH]);
      expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fresh.impl)).toMatchObject({ state: 'in' });
      expect(fresh.calls.length).toBeGreaterThan(0);
    } finally {
      clock.mockRestore();
      forgetAccessLooks();
    }
    // A key saved meanwhile is read fresh: the card says so at once
    keys.set('c|bawes-universe/universe-ux', { keyCipher: encryptApiKey('github_pat_x'), login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([]).impl)).toMatchObject({ state: 'key' });
    // A look GitHub could not answer is not kept
    keys.clear();
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ['GET', '/user/installations', 503, {}]]).impl)).toMatchObject({ state: 'unknown' });
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_ALL, CAN_PUSH]).impl)).toMatchObject({ state: 'in' });
  });

  it('a look kept for one sign-in is never read for another (a new sign-in or another GitHub account)', async () => {
    const connection = jest.requireMock('@/lib/github/connection') as { gitHubToken: jest.Mock };
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_ALL, CAN_PUSH]).impl)).toMatchObject({ state: 'in' });
    connection.gitHubToken.mockResolvedValueOnce({ status: 'ok', token: 'ghu_other', login: 'other', githubId: 8 });
    const other = fakeGitHub([ORG, NO_INSTALLS]);
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', other.impl)).toMatchObject({ state: 'not_let_in' });
    expect(other.calls.length).toBeGreaterThan(0);
  });

  it('tells a saved key’s state and id even when GitHub can’t say whose account it is', async () => {
    keys.set('c|bawes-universe/universe-ux', { keyCipher: 'not-a-cipher', login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([['GET', '/users/BAWES-Universe', 503, {}]]).impl)).toMatchObject({
      state: 'key_unreadable',
      hasKey: true,
      keyId: keyIdOf('not-a-cipher'),
      letInUrl: null,
      keyPageUrl: null,
      shareUrl: null,
    });
    // No key: GitHub could not say, so the card is "unknown", never "not found" (a 503 is not a 404), and nothing is offered
    keys.clear();
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([['GET', '/users/BAWES-Universe', 503, {}]]).impl)).toMatchObject({ state: 'unknown', hasKey: false, letInUrl: null, keyPageUrl: null, shareUrl: null });
  });

  it('a saved key Universe can no longer read is said so, never taken for no key', async () => {
    keys.set('c|bawes-universe/universe-ux', { keyCipher: 'not-a-cipher', login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG, ORG_ALL, CAN_PUSH]).impl)).toMatchObject({ state: 'key_unreadable', hasKey: true });
  });

  it('nothing for a person with no GitHub, or a name that is not a repository', async () => {
    expect(await lookAtAccess('o', '../etc', fakeGitHub([ORG]).impl)).toBeNull();
    connectionRow = null;
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG]).impl)).toBeNull();
  });
});

describe('a key for just one repository', () => {
  const USER: Route = ['GET', '/user', 200, { login: 'sara' }];

  it('is saved only when GitHub says it reads the repository and its account may change it, and is kept encrypted', async () => {
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl)).toEqual({ status: 'saved', repo: 'BAWES-Universe/universe-ux', login: 'sara' });
    const row = keys.get('c|bawes-universe/universe-ux');
    expect(row?.keyCipher).toBeDefined();
    expect(row?.keyCipher).not.toContain('github_pat_ok');
    expect(await listRepoKeys('c')).toEqual([{ repo: 'bawes-universe/universe-ux', login: 'sara', savedAt: expect.any(String) }]);
  });

  it('is refused when GitHub does not take it, it does not reach the repository, or it can only read it', async () => {
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_bad', fakeGitHub([['GET', '/user', 401, {}]]).impl)).toEqual({ status: 'refused' });
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_k', fakeGitHub([USER]).impl)).toEqual({ status: 'not_this_repo' });
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_k', fakeGitHub([USER, READS_ONLY]).impl)).toEqual({ status: 'read_only' });
    expect(await saveRepoKey('c', 'nope', 'github_pat_k', fakeGitHub([USER]).impl)).toEqual({ status: 'bad_repo' });
    expect(keys.size).toBe(0);
  });

  it('GitHub’s rate limit (a 403 that says so) is not a refused key, on either check', async () => {
    const limited = (path: string): Route => ['GET', path, 403, { message: 'API rate limit exceeded for user ID 7.' }];
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([limited('/user')]).impl)).toEqual({ status: 'unavailable' });
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, limited('/repos/BAWES-Universe/universe-ux')]).impl)).toEqual({ status: 'unavailable' });
    expect(keys.size).toBe(0);
  });

  it('GitHub down or busy is not a refused key; a renamed repository asks for its current name', async () => {
    for (const status of [500, 502, 503, 429]) {
      expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([['GET', '/user', status, {}]]).impl)).toEqual({ status: 'unavailable' });
    }
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([['GET', '/user', 403, {}]]).impl)).toEqual({ status: 'refused' });
    const moved: Route = ['GET', '/repos/BAWES-Universe/universe-ux', 301, { message: 'Moved Permanently', url: 'https://api.github.com/repositories/1' }];
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, moved]).impl)).toEqual({ status: 'moved' });
    expect(keys.size).toBe(0);
  });

  it('takes only a fine-grained key, never a classic one that reaches everything its account can', async () => {
    for (const key of ['ghp_0123456789abcdef', 'gho_0123456789abcdef', 'ghu_0123456789abcdef', 'github_pat_with space']) {
      const github = fakeGitHub([USER, CAN_PUSH]);
      expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', key, github.impl)).toEqual({ status: 'not_one_repo_key' });
      // Not even sent to GitHub
      expect(github.calls).toEqual([]);
    }
    expect(keys.size).toBe(0);
  });

  it('keeps nothing when the connection went away while GitHub was asked', async () => {
    connectionHeld = false;
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl)).toEqual({ status: 'gone' });
    expect(keys.size).toBe(0);
  });

  it('keeps up to the cap of keys, and replacing one already kept still works at the cap', async () => {
    for (let i = 0; i < MAX_REPO_KEYS; i += 1) keys.set(`c|bawes-universe/r${i}`, { keyCipher: 'x', login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    const repoR0: Route = ['GET', '/repos/BAWES-Universe/r0', 200, { full_name: 'BAWES-Universe/r0', permissions: { push: true } }];
    expect(await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl)).toEqual({ status: 'too_many' });
    expect(await saveRepoKey('c', 'BAWES-Universe/r0', 'github_pat_ok', fakeGitHub([USER, repoR0]).impl)).toMatchObject({ status: 'saved' });
    expect(keys.size).toBe(MAX_REPO_KEYS);
  });

  it('is used for that repository only (any case of its name), and the sign-in everywhere else', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    expect(await tokenForRepo('c', 'bawes-universe/Universe-UX')).toMatchObject({ status: 'ok', token: 'github_pat_ok', repoKey: true });
    expect(await tokenForRepo('c', 'BAWES-Universe/workadventure-universe')).toMatchObject({ status: 'ok', token: 'ghu_sara' });
    expect(await tokenForRepo('c', undefined)).toMatchObject({ token: 'ghu_sara' });
  });

  it('a saved key Universe can no longer read is never replaced by the sign-in', async () => {
    keys.set('c|bawes-universe/universe-ux', { keyCipher: 'not-a-cipher', login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await tokenForRepo('c', 'BAWES-Universe/universe-ux')).toEqual({ status: 'key_unreadable' });
    // Other repositories still use the sign-in
    expect(await tokenForRepo('c', 'BAWES-Universe/other')).toMatchObject({ status: 'ok', token: 'ghu_sara' });
  });

  it('a key GitHub no longer takes is forgotten, and the sign-in is left alone; a refused sign-in is marked as before', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    expect(await tokenRefused('c', 'BAWES-Universe/universe-ux', { token: 'github_pat_older', repoKey: true })).toBe('replaced');
    expect(keys.size).toBe(1);
    expect(await tokenRefused('c', 'BAWES-Universe/universe-ux', { token: 'github_pat_ok', repoKey: true })).toBe('forgotten');
    expect(keys.size).toBe(0);
    expect(gitHubTokenRefused).not.toHaveBeenCalled();
    await tokenRefused('c', 'BAWES-Universe/universe-ux', { token: 'ghu_sara' });
    expect(gitHubTokenRefused).toHaveBeenCalledWith('c', 'ghu_sara');
  });

  it('a newer key saved between reading the refused one and deleting it is kept', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    const { prisma } = jest.requireMock('@/lib/db');
    const read = prisma.gitHubRepoKey.findUnique.getMockImplementation();
    // The read returns the refused key; right after it, a newer key lands
    prisma.gitHubRepoKey.findUnique.mockImplementationOnce(async (args: unknown) => {
      const row = await read(args);
      keys.set('c|bawes-universe/universe-ux', { ...row, keyCipher: encryptApiKey('github_pat_newer') });
      return row;
    });
    expect(await tokenRefused('c', 'BAWES-Universe/universe-ux', { token: 'github_pat_ok', repoKey: true })).toBe('replaced');
    expect(await tokenForRepo('c', 'BAWES-Universe/universe-ux')).toMatchObject({ token: 'github_pat_newer', repoKey: true });
  });

  it('a refused key removes only the stored value the call read it from: the same key saved again meanwhile is kept', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    const used = await tokenForRepo('c', 'BAWES-Universe/universe-ux');
    expect(used).toMatchObject({ status: 'ok', repoKey: true, keyCipher: expect.any(String) });
    // Saved again (same key, new stored value) before GitHub's 401 on the old read comes back
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    expect(await tokenRefused('c', 'BAWES-Universe/universe-ux', used as { token: string; repoKey: boolean; keyCipher: string })).toBe('replaced');
    expect(keys.size).toBe(1);
    // A refusal of the key as it is now removes it
    const now = await tokenForRepo('c', 'BAWES-Universe/universe-ux');
    expect(await tokenRefused('c', 'BAWES-Universe/universe-ux', now as { token: string; repoKey: boolean; keyCipher: string })).toBe('forgotten');
    expect(keys.size).toBe(0);
  });

  it('a refused key whose saved value can no longer be read is said so, not called a newer key', async () => {
    keys.set('c|bawes-universe/universe-ux', { keyCipher: 'not-a-cipher', login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await tokenRefused('c', 'BAWES-Universe/universe-ux', { token: 'github_pat_ok', repoKey: true })).toBe('unreadable');
    expect(keyRefusedMessage('unreadable')).toContain('can no longer read');
    expect(keyRefusedMessage('unreadable')).not.toContain('newer');
    // The refused key itself was sent to GitHub: never "nothing was sent"
    expect(keyRefusedMessage('unreadable')).not.toContain('nothing was sent');
  });

  it('a computer is told the next try uses the sign-in only when the key was really forgotten', () => {
    expect(keyRefusedMessage('forgotten')).toContain("the next try uses the owner's GitHub sign-in");
    expect(keyRefusedMessage('replaced')).toContain('the next try uses the newer key');
    expect(keyRefusedMessage('replaced')).not.toContain('forgot');
  });

  it('Remove forgets it', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    expect(await dropRepoKey('c', 'BAWES-Universe/Universe-ux')).toBe('removed');
    expect(await dropRepoKey('c', 'BAWES-Universe/universe-ux')).toBe('none');
  });

  it('Remove from a card takes only the key that card showed, never a newer one saved meanwhile', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([USER, CAN_PUSH]).impl);
    const shown = await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG]).impl);
    expect(shown?.keyId).toMatch(/^[a-f0-9]{24}$/);
    // The id names the stored value only by a hash: neither the key nor its stored value is in the answer
    expect(JSON.stringify(shown)).not.toContain('github_pat_ok');
    expect(JSON.stringify(shown)).not.toContain(keys.get('c|bawes-universe/universe-ux')!.keyCipher);
    // Another tab saves a newer key; the old card's Remove leaves it
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_newer', fakeGitHub([USER, CAN_PUSH]).impl);
    expect(await dropRepoKey('c', 'BAWES-Universe/universe-ux', shown!.keyId)).toBe('changed');
    expect(await tokenForRepo('c', 'BAWES-Universe/universe-ux')).toMatchObject({ token: 'github_pat_newer' });
    const now = await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG]).impl);
    expect(now?.keyId).not.toBe(shown!.keyId);
    expect(await dropRepoKey('c', 'BAWES-Universe/universe-ux', now!.keyId)).toBe('removed');
    expect(keys.size).toBe(0);
    expect(keyIdOf('x')).not.toBe(keyIdOf('y'));
  });
});

describe('tries a minute', () => {
  it('lets a person do it up to the limit, per kind, then again a minute later', () => {
    const at = 1_000_000;
    for (let i = 0; i < 3; i += 1) expect(allowAttempt('access', 'u1', 3, at)).toBe(true);
    expect(allowAttempt('access', 'u1', 3, at)).toBe(false);
    expect(allowAttempt('repo_key', 'u1', 3, at)).toBe(true);
    expect(allowAttempt('access', 'u2', 3, at)).toBe(true);
    expect(allowAttempt('access', 'u1', 3, at + 60_001)).toBe(true);
  });

  it('sweeps out people with nothing in the last minute once many are counted', () => {
    const at = 5_000_000;
    for (let i = 0; i < 1100; i += 1) allowAttempt('access', `many-${i}`, 30, at);
    expect(countedAttempts()).toBeGreaterThan(1000);
    allowAttempt('access', 'late', 30, at + 60_000);
    expect(countedAttempts()).toBeLessThan(10);
  });

  it('sweeps at most every few seconds while many people are active', () => {
    const at = 9_000_000;
    // Many people active now: each call would otherwise walk them all
    for (let i = 0; i < 1100; i += 1) allowAttempt('access', `busy-${i}`, 30, at);
    const every = jest.spyOn(Array.prototype, 'every');
    try {
      allowAttempt('access', 'one', 30, at + 1);
      allowAttempt('access', 'two', 30, at + 2);
      const walks = every.mock.calls.length;
      allowAttempt('access', 'three', 30, at + 3);
      expect(every.mock.calls.length).toBe(walks);
    } finally {
      every.mockRestore();
    }
  });
});

describe('a repository name', () => {
  it('is owner/name, with .git taken off', () => {
    expect(cleanRepo(' BAWES-Universe/universe-ux.git ')).toBe('BAWES-Universe/universe-ux');
    for (const bad of ['universe-ux', 'a/b/c', '-x/y', 'x/..', 'x/.', '', 3, null]) expect(cleanRepo(bad)).toBeNull();
  });
});

describe('CodeRabbit on the 0.5.7 release: what a look says when GitHub could not answer', () => {
  const pageOf = (count: number, requester: number, first = 0): Route[1] extends string ? unknown[] : never =>
    Array.from({ length: count }, (_, i) => ({ account: { login: `other-${first + i}`, type: 'Organization' }, requester: { id: requester } })) as never;

  it('a page of the person\'s waiting requests that cannot be read is "not known", never "none waiting", and is not kept: the next look asks again', async () => {
    forgetAccessLooks();
    const broken: Route = ['GET', '/app/installation-requests', 503, {}];
    const first = fakeGitHub([ORG, NO_INSTALLS, broken]);
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', first.impl)).toMatchObject({ state: 'unknown' });
    // Not kept for the few seconds a look is kept: GitHub is asked again at once, and this time it answers
    const waiting: Route = ['GET', '/app/installation-requests', 200, [{ account: { login: 'BAWES-Universe', type: 'Organization' }, requester: { id: 7 } }]];
    const second = fakeGitHub([ORG, NO_INSTALLS, waiting]);
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', second.impl)).toMatchObject({ state: 'waiting' });
    expect(second.calls.length).toBeGreaterThan(0);
  });

  it('reads the person\'s requests page by page: theirs for this account on the second page is found, and a full last page the budget never finished is not "none"', async () => {
    forgetAccessLooks();
    const pages: unknown[][] = [pageOf(100, 7), [{ account: { login: 'BAWES-Universe', type: 'Organization' }, requester: { id: 7 } }]];
    const calls: string[] = [];
    const paged = (async (url: string, init: RequestInit = {}) => {
      const parsed = new URL(url);
      calls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname === '/app/installation-requests') return new Response(JSON.stringify(pages[Number(parsed.searchParams.get('page')) - 1] ?? []), { status: 200 });
      return fakeGitHub([ORG, NO_INSTALLS]).impl(url, init);
    }) as unknown as typeof fetch;
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', paged)).toMatchObject({ state: 'waiting' });
    expect(calls.filter((one) => one.startsWith('/app/installation-requests'))).toEqual(['/app/installation-requests?per_page=100&page=1', '/app/installation-requests?per_page=100&page=2']);
    // Ten full pages and no sign of theirs: more may wait, so it is not "not let in" either
    forgetAccessLooks();
    const endless = (async (url: string, init: RequestInit = {}) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/app/installation-requests') return new Response(JSON.stringify(pageOf(100, 7, Number(parsed.searchParams.get('page')) * 100)), { status: 200 });
      return fakeGitHub([ORG, NO_INSTALLS]).impl(url, init);
    }) as unknown as typeof fetch;
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', endless)).toMatchObject({ state: 'unknown' });
  });

  it('an account GitHub says is not there (404) and no key is saved: nothing to show; a 503 is "unknown", never "not found"', async () => {
    forgetAccessLooks();
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([]).impl)).toBeNull();
    forgetAccessLooks();
    // A saved key stays removable even for an account GitHub no longer knows
    keys.set('c|bawes-universe/universe-ux', { keyCipher: 'not-a-cipher', login: 'sara', createdAt: new Date(), updatedAt: new Date() });
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([]).impl)).toMatchObject({ state: 'key_unreadable', hasKey: true });
  });

  it('the token, the person\'s GitHub id and "is a key of their own" all come from the one sign-in the token came from', async () => {
    forgetAccessLooks();
    const connection = jest.requireMock('@/lib/github/connection') as { gitHubToken: jest.Mock };
    // The stored connection says it is a key of their own, but the token in hand is a sign-in's (the connection was replaced meanwhile): it is judged as a sign-in
    connectionRow = { ...connectionRow, authConfig: encryptApiKey(JSON.stringify({ provider: 'github', ownKey: true, accessToken: 'github_pat_old', login: 'old', githubId: 99 })) };
    connection.gitHubToken.mockResolvedValueOnce({ status: 'ok', token: 'ghu_new', login: 'sara', githubId: 7 });
    const waiting: Route = ['GET', '/app/installation-requests', 200, [{ account: { login: 'BAWES-Universe', type: 'Organization' }, requester: { id: 7 } }]];
    const github = fakeGitHub([ORG, NO_INSTALLS, waiting]);
    // Judged with id 7 (the token's) and as a sign-in: their request, made as 7, is found; the old id 99 and the old key flag are never used
    expect(await lookAtAccess('o', 'BAWES-Universe/universe-ux', github.impl)).toMatchObject({ state: 'waiting' });
    expect(github.calls.find((one) => new URL(one.url).pathname === '/user/installations')?.auth).toBe('Bearer ghu_new');
  });
});

describe('CodeRabbit on the 0.5.7 release: words, Remove and the saved key', () => {
  const card = { repo: 'BAWES-Universe/universe-ux', account: 'BAWES-Universe', accountType: 'Organization' as const, case: 'not_let_in' as const, yours: false, partly: false };

  it('a key is offered only for an Organization or the person\'s own account, never for another person\'s', () => {
    expect(accessWords(card)).toContain('it also offers a key for just this repository');
    const another = accessWords({ ...card, account: 'someone', repo: 'someone/tools', accountType: 'User' });
    expect(another).not.toContain('offers a key for just this repository');
    expect(another).toContain('offers no key for it');
    // Their own account: they let Universe in themselves
    expect(accessWords({ ...card, accountType: 'User', yours: true })).toContain('let Universe in themselves');
  });

  it('making a copy (a fork) never suggests a key: it always runs with the sign-in', () => {
    const words = accessWords(card, { changedNothing: true, forFork: true });
    expect(words).toContain('always runs with the person\'s GitHub sign-in');
    expect(words).toContain('do not suggest a key');
    expect(words).not.toContain('offers a key for just this repository');
    expect(words).not.toContain('safe with you');
  });

  it('Remove after another Remove already took it says none, but a newer key that took its place says changed', async () => {
    await saveRepoKey('c', 'BAWES-Universe/universe-ux', 'github_pat_ok', fakeGitHub([['GET', '/user', 200, { login: 'sara' }], CAN_PUSH]).impl);
    const shown = await lookAtAccess('o', 'BAWES-Universe/universe-ux', fakeGitHub([ORG]).impl);
    const { gitHubRepoKey } = jest.requireMock('@/lib/db').prisma as { gitHubRepoKey: { deleteMany: jest.Mock } };
    // Another Remove deletes the row between the read and the delete: nothing deleted here, nothing left
    const real = gitHubRepoKey.deleteMany.getMockImplementation()!;
    gitHubRepoKey.deleteMany.mockImplementationOnce(async (args: unknown) => {
      await real(args);
      return { count: 0 };
    });
    expect(await dropRepoKey('c', 'BAWES-Universe/universe-ux', shown!.keyId)).toBe('none');
  });

  it('a look with only the sign-in, to see a card, never renews it (the call was not approved yet)', async () => {
    const connection = jest.requireMock('@/lib/github/connection') as { gitHubToken: jest.Mock };
    connection.gitHubToken.mockClear();
    await tokenForRepo('c', 'BAWES-Universe/universe-ux', fetch, { renew: false });
    expect(connection.gitHubToken).toHaveBeenCalledWith('c', fetch, { renew: false });
  });
});
