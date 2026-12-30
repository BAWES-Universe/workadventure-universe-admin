/**
 * The moments around an end of approvals (lib/bot-actions.ts): a tap, a card, a remembered approval or a run that arrives WHILE a new
 * sign-in (or a removal) is being saved, or between a claim and the send. Each race is held open on purpose (a trigger that waits, or a
 * write that is not committed yet), against a real database with a FAKE ready-made adapter and a fake network.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
jest.mock('@/lib/mcp/outbound-guard', () => ({ ...jest.requireActual('@/lib/mcp/outbound-guard'), checkOutboundUrl: jest.fn(async () => ({ allowed: true })), pinnedFetch: jest.fn((url: string, init: RequestInit) => fetch(url, init)) }));
jest.mock('@/lib/provider-apps/detail', () => ({ providerDetail: jest.fn(async () => ({ keyScheme: 'API_KEY', keyFields: [{ name: 'api_key', required: true }] })) }));
jest.mock('@/lib/app-direct/catalog', () => jest.requireActual('../helpers/example-gateway').catalogWithExample());

import { prisma } from '@/lib/db';
import { claim, createRequest, decide, endAllApprovals, endApprovalsForSignIn, endedSinceAllowed, findGrant, finishAttempt, readRequest, revokeGrants, supersedeWaiting, sweep, taskConversationKey } from '@/lib/bot-actions';
import { changeItem, createItem, finishRun } from '@/lib/brick-items';
import { deleteWithBotData } from '@/lib/bot-privacy';
import { checkAppUse, grantToBrick, removeGrant } from '@/lib/app-connections';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { setAdapterForTests, type ReadyMadeAdapter } from '@/lib/app-adapter';
import { connectReadyMade, linkReadyMade, runReadyMade } from '@/lib/app-adapter/ready-made';
import { forgetProviderRows } from '@/lib/provider-apps/resolve';
import { openKeyForm, submitKey } from '@/lib/app-direct/connect';
import { runKeyApp } from '@/lib/app-direct/use';
import { linkGitHub } from '@/lib/github/link';
import { dropRepoKey, repoKeyRefused, saveRepoKey } from '@/lib/github/access';
import { PATCH } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { POST as appCheckRoute } from '@/app/api/bots/[id]/mcp-servers/[serverId]/use/route';
import { POST as keyRoute } from '@/app/api/bots/[id]/key-apps/[serverId]/call/route';
import { POST as readyUseRoute } from '@/app/api/ready-made/use/route';
import { POST as linkRoute } from '@/app/api/ready-made/link/route';
import { TOOL_START } from '@/lib/workbench/values';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick } from '@/lib/brick-delete';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { saveMeterSettings } from '@/lib/meter';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const GATE = 727_001;

let sara = '';
let brick = '';
const keyBefore = process.env.ENCRYPTION_KEY;
const tokenBefore = process.env.BOT_SERVICE_TOKEN;
const SERVICE = 'service-token-for-these-tests';
const fetchBefore = global.fetch;
let asked = 0;

const card = (serverId: string) => {
  asked += 1;
  return {
    proposalKey: `r-${tag}-${asked}`,
    requesterKey: `sara-${tag}`,
    conversationKey: 'dm:!room',
    connectionRef: serverId,
    toolName: 'create_note',
    heading: 'changesThings' as const,
    toolFingerprint: 'fp-1',
    policyRevision: 1,
    arguments: { title: 'Plan', n: asked },
    rememberScope: { fixed: {}, varies: ['title', 'n'] },
  };
};
const ask = async (serverId: string) => (await createRequest(brick, card(serverId))).action;
const tap = (action: { id: string; revision: number }, decision: 'approve' | 'approveAndRemember' = 'approve') =>
  decide(brick, action.id, { actorKey: `sara-${tag}`, revision: action.revision, decision });
const lookup = (serverId: string) => ({ requesterKey: `sara-${tag}`, conversationKey: 'dm:!room', connectionRef: serverId, toolName: 'create_note', heading: 'changesThings' as const, toolFingerprint: 'fp-1', policyRevision: 1, arguments: { title: 'Another', n: 0 } });
const liveGrants = () => prisma.botActionGrant.count({ where: { botId: brick, revokedAt: null } });

const deferred = () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { released, release };
};

/** Waits until some statement of this database is held up by another's lock, or `done` settles first (nothing held it up). */
async function heldUp(done: Promise<unknown>, waiting = 1): Promise<void> {
  let settled = false;
  void done.then(() => (settled = true), () => (settled = true));
  for (let i = 0; i < 100 && !settled; i += 1) {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (row.n >= waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Every insert into `table` waits until `open()`: the write that makes it stays open, holding what it holds. */
async function gate(table: 'bot_action_requests' | 'bot_action_grants' | 'bot_action_decisions' | 'bot_action_attempts' | 'brick_items' | 'brick_item_runs' | 'app_connections', when = 'true', event: 'INSERT' | 'UPDATE' = 'INSERT') {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_gate() RETURNS trigger AS $$ BEGIN IF ${when} THEN PERFORM pg_advisory_xact_lock(${GATE}); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER test_gate_on BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION test_gate()`);
  const shut = deferred();
  const taken = deferred();
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GATE}::bigint)`;
      taken.release();
      await shut.released;
    },
    { timeout: 20_000 },
  );
  await taken.released;
  return {
    open: async () => {
      shut.release();
      await holder;
    },
  };
}

/** A new sign-in for the App of `serverId`, ended but not committed until `commit()`. */
async function signingIn(serverId: string) {
  const shut = deferred();
  const ended = deferred();
  const done = prisma.$transaction(
    async (tx) => {
      await endApprovalsForSignIn(tx, { serverId });
      ended.release();
      await shut.released;
    },
    { timeout: 20_000 },
  );
  await ended.released;
  return {
    commit: async () => {
      shut.release();
      await done;
    },
  };
}
const signIn = (serverId: string) => prisma.$transaction((tx) => endApprovalsForSignIn(tx, { serverId }), { timeout: 20_000 });

const own = (extra: Record<string, unknown> = {}) =>
  prisma.botMcpServer.create({ data: { botId: brick, name: 'Own', serverUrl: 'https://own.example/mcp', authType: 'bearer', authConfig: encryptApiKey('token-1'), ...extra } });

const claimedCard = async (serverId: string) => {
  const action = await ask(serverId);
  await tap(action);
  const started = await claim(brick, action.id);
  if (!started.claimed) throw new Error('not claimed');
  return started;
};

const fake = () =>
  ({
    startConnect: jest.fn(),
    connectWithKey: jest.fn(),
    connectionStatus: jest.fn(async (): Promise<'active' | 'pending' | 'failed'> => 'active'),
    appLink: jest.fn(async () => ({ url: `https://mcp.example/${tag}/mcp` })),
    callLink: jest.fn(async () => ({ status: 200, contentType: 'application/json', sessionId: null, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }) })),
    use: jest.fn(async () => ({ ok: true, data: {}, error: null, providerCallId: null })),
  }) satisfies ReadyMadeAdapter;

run('approvals around the moment they end', () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
    sara = (await prisma.user.create({ data: { uuid: `sara-${tag}`, email: `sara-${tag}@example.test`, name: 'sara' } })).id;
    brick = (await createBrick({ ownerId: sara, name: 'Brick' })).id;
    await prisma.providerApp.upsert({ where: { key: 'gmail' }, update: {}, create: { key: 'gmail', name: 'gmail', nameKey: 'gmail', slugKey: 'gmail', connect: 'signIn', groups: ['email-chat'], providerOrder: 1 } });
  });
  afterEach(async () => {
    mockUser.current = null;
    setAdapterForTests(undefined);
    global.fetch = fetchBefore;
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "bot_action_requests"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "bot_action_grants"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "bot_action_decisions"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "app_connections"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "bot_action_attempts"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "brick_items"');
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_gate_on ON "brick_item_runs"');
    await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
    await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
    await prisma.botMcpServer.deleteMany({ where: { botId: brick } });
    await prisma.appKeyRequest.deleteMany({ where: { ownerId: sara } });
    await prisma.appConnection.deleteMany({ where: { ownerId: sara } });
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_gate()');
    if (keyBefore === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = keyBefore;
    await prisma.providerApp.deleteMany({ where: { key: 'gmail' } });
    await prisma.user.deleteMany({ where: { id: sara } });
    await prisma.$disconnect();
  });

  describe('"allow more" tapped while the approvals are being ended leaves no live approval', () => {
    const race = async (serverId: string, end: () => Promise<unknown>) => {
      const action = await ask(serverId);
      const held = await gate('bot_action_grants');
      const tapped = tap(action, 'approveAndRemember');
      await heldUp(tapped);
      const ending = end();
      await heldUp(ending, 2);
      await held.open();
      await Promise.all([tapped, ending]);
      expect(await liveGrants()).toBe(0);
      expect(await readRequest(brick, action.id)).toMatchObject({ status: 'closed' });
    };

    it('by a new sign-in', async () => {
      const server = await own();
      await race(server.id, () => signIn(server.id));
    });

    // A Brick of its own each time: the real delete, which also holds the Brick's row, and then a card that no server row holds back
    it.each([
      ['its App', true],
      ['a card that names no server row', false],
    ])('by the Brick being deleted (%s)', async (_name, onServer) => {
      const before = brick;
      brick = (await createBrick({ ownerId: sara, name: `Gone ${onServer}` })).id;
      try {
        const serverId = onServer ? (await own()).id : 'computer';
        await race(serverId, () => deleteBrick(brick, sara));
      } finally {
        await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
        await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
        brick = before;
      }
    });

    it('by the App being taken away from the Brick', async () => {
      const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      await race(grant.id, () => removeGrant(sara, connection.id, brick));
    });
  });

  describe('a card saved while the bot is being deleted: both go through, neither is broken off as a deadlock', () => {
    // A save that already holds what it holds, and then needs the bot's row for the foreign key of what it writes
    const race = async (table: 'bot_action_requests' | 'bot_action_grants', prepare: () => Promise<() => Promise<unknown>>) => {
      const before = brick;
      // A bot of its own: this delete takes it for good
      brick = (await createBrick({ ownerId: sara, name: `Deleted ${(asked += 1)}` })).id;
      try {
        const save = await prepare();
        const held = await gate(table);
        const saving = save();
        await heldUp(saving);
        const deleting = deleteWithBotData({ id: brick }, (tx) => tx.bot.delete({ where: { id: brick } }));
        await heldUp(deleting, 2);
        // Past Postgres's deadlock_timeout: the delete has looked for a cycle already, so one closed from here on breaks off the save (a delete
        // broken off runs again by itself and would hide it)
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await held.open();
        const results = await Promise.allSettled([saving, deleting]);
        expect(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))).toEqual(['ok', 'ok']);
        expect(await prisma.bot.count({ where: { id: brick } })).toBe(0);
      } finally {
        brick = before;
      }
    };

    it('a new card for an App', async () => {
      await race('bot_action_requests', async () => {
        const server = await own();
        return () => ask(server.id);
      });
    });

    it.each([
      ['an App', true],
      ['no server row', false],
    ])('"allow more" on a card for %s', async (_name, onServer) => {
      await race('bot_action_grants', async () => {
        const action = await ask(onServer ? (await own()).id : 'computer');
        return () => tap(action, 'approveAndRemember');
      });
    });
  });

  describe('a step that holds rows the delete of the bot comes to later: both go through, neither is broken off as a deadlock', () => {
    // The step is held part of the way (holding rows), the delete gets as far as it can, then the step goes on to the rows the delete reached first
    const forGood = () => deleteWithBotData({ id: brick }, (tx) => tx.bot.delete({ where: { id: brick } }));
    // The owner's own delete only marks the Brick: the same order of rows, a weaker hold on the Brick's
    const byOwner = () => deleteBrick(brick, sara);
    const race = async (held: Parameters<typeof gate>, prepare: () => Promise<() => Promise<unknown>>, remove: () => Promise<unknown> = forGood) => {
      const before = brick;
      brick = (await createBrick({ ownerId: sara, name: `Deleted ${(asked += 1)}` })).id;
      try {
        const step = await prepare();
        const stop = await gate(...held);
        const stepping = step();
        await heldUp(stepping);
        const deleting = remove();
        await heldUp(deleting, 2);
        // Past Postgres's deadlock_timeout, as above: a cycle closed from here on breaks off the step, not the delete (which would run again)
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await stop.open();
        const results = await Promise.allSettled([stepping, deleting]);
        expect(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))).toEqual(['ok', 'ok']);
        expect(await prisma.bot.count({ where: { id: brick, deletedAt: null } })).toBe(0);
      } finally {
        await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
        await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
        brick = before;
      }
    };

    it('the sweep of a run whose claim ran out', async () => {
      await race(['bot_action_attempts', 'true', 'UPDATE'], async () => {
        await claimedCard('computer');
        return () => sweep(brick, new Date(Date.now() + 60 * 60_000));
      });
    });

    // Two cards, the one with the later id saved first (and first by its proposal key): the delete comes to them in the other order than by id
    const twoCards = async () => {
      const n = (asked += 1);
      for (const [id, key] of [[`z-${tag}-${n}`, `1-${n}`], [`a-${tag}-${n}`, `2-${n}`]]) {
        await prisma.botActionRequest.create({
          data: { id, botId: brick, proposalKey: key, requesterKey: `sara-${tag}`, conversationKey: 'dm:!room', toolName: 'create_note', heading: 'changesThings', toolFingerprint: 'fp-1', policyRevision: 1, arguments: encryptApiKey('{}'), argumentsDigest: 'd', reviewExpiresAt: new Date(Date.now() + 10 * 60_000) },
        });
      }
    };

    it('a replacement instruction', async () => {
      await race(['bot_action_decisions'], async () => {
        await twoCards();
        return () => supersedeWaiting(brick, { requesterKey: `sara-${tag}`, conversationKey: 'dm:!room' });
      });
    });

    it('the asker leaving', async () => {
      await race(['bot_action_decisions'], async () => {
        await twoCards();
        return () => revokeGrants(brick, { requesterKey: `sara-${tag}`, reason: 'left' });
      });
    });

    // A goal or task with a card: the step holds it and then ends the card, while the delete comes to the cards before the goals and tasks
    const item = async (extra: Record<string, unknown>) => {
      const made = await createItem(brick, { userId: `sara-${tag}`, kind: 'goal', words: 'Get my visa', outcome: 'Visa issued', cadence: { type: 'every', minutes: 60 }, timeZone: 'Asia/Kuwait', ...extra });
      if (!made.ok) throw new Error(made.error);
      return made.item;
    };
    const taskCard = (itemId: string) => createRequest(brick, { ...card('computer'), conversationKey: taskConversationKey(itemId) });

    it.each([
      ['done', 'deleted for good', 'done', forGood],
      ['delete', 'deleted for good', 'deleted', forGood],
      ['done', 'deleted by its owner', 'done', byOwner],
      ['delete', 'deleted by its owner', 'deleted', byOwner],
    ] as const)('a goal whose check has a card: %s, while the Brick is %s', async (action, _how, state, remove) => {
      const change = async () => {
        const goal = await item({});
        const check = await item({ kind: 'watch', outcome: undefined, condition: 'it is ready', parentId: goal.id });
        await taskCard(check.id);
        return async () => {
          expect(await changeItem(brick, goal.id, { userId: `sara-${tag}`, action })).toMatchObject({ ok: true, item: { state } });
        };
      };
      // The owner's delete pauses what is "on": only the check being changed is held back, so that delete gets to it
      await race(['brick_items', `NEW.state = '${state}'`, 'UPDATE'], change, remove);
    });

    it.each([
      ['deleted for good', forGood],
      ['deleted by its owner', byOwner],
    ])('a run that ends its watch, while the Brick is %s', async (_how, remove) => {
      const report = async () => {
        const watch = await item({ kind: 'watch', outcome: undefined, condition: 'it is ready' });
        await taskCard(watch.id);
        const now = new Date();
        const started = await prisma.brickItemRun.create({ data: { itemId: watch.id, dueAt: now, revision: watch.revision, leaseUntil: new Date(now.getTime() + 60_000) } });
        return async () => {
          expect(await finishRun(started.id, { state: 'done', attempt: 1, outcome: 'spoke', result: 'It is ready' })).toMatchObject({ ok: true, item: { state: 'done' } });
        };
      };
      await race(['brick_item_runs', 'true', 'UPDATE'], report, remove);
    });
  });

  describe('whatever closes several cards takes them in the order of their ids, so two closers never wait for each other', () => {
    const past = () => new Date(Date.now() - 60_000);
    const soon = () => new Date(Date.now() + 10 * 60_000);
    type Kind = 'waiting' | 'lapsed' | 'unstarted' | 'running';
    const save = async (id: string, kind: Kind) => {
      await prisma.botActionRequest.create({
        data: {
          id,
          botId: brick,
          proposalKey: id,
          requesterKey: `sara-${tag}`,
          conversationKey: 'dm:!room',
          toolName: 'create_note',
          heading: 'changesThings',
          toolFingerprint: 'fp-1',
          policyRevision: 1,
          arguments: encryptApiKey('{}'),
          argumentsDigest: 'd',
          reviewExpiresAt: kind === 'lapsed' ? past() : soon(),
          ...(kind === 'unstarted' ? { status: 'approved', approvedAt: past(), startBy: past() } : {}),
          ...(kind === 'running' ? { status: 'running', approvedAt: past(), startBy: soon() } : {}),
        },
      });
      if (kind === 'running') await prisma.botActionAttempt.create({ data: { id: `att-${id}`, requestId: id, attemptNo: 1, idempotencyKey: id, leaseExpiresAt: past() } });
    };

    /**
     * Another closer holds the first card (by id) and then takes the second: it must get it at once. The second id's card is saved first, so
     * that a closer with no order of its own comes to it first.
     */
    const race = async (kinds: [Kind, Kind], close: () => Promise<unknown>, table: 'bot_action_requests' | 'bot_action_attempts' = 'bot_action_requests') => {
      const first = `a-${tag}-${(asked += 1)}`;
      const second = `z-${tag}-${asked}`;
      await save(second, kinds[1]);
      await save(first, kinds[0]);
      const row = (id: string) => (table === 'bot_action_attempts' ? `att-${id}` : id);
      const shut = deferred();
      const taken = deferred();
      const other = prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "id" = $1 FOR UPDATE`, row(first));
          taken.release();
          await shut.released;
          await tx.$queryRawUnsafe(`SELECT 1 FROM "${table}" WHERE "id" = $1 FOR UPDATE NOWAIT`, row(second));
        },
        { timeout: 20_000 },
      );
      await taken.released;
      const closing = close();
      await heldUp(closing);
      shut.release();
      const results = await Promise.allSettled([other, closing]);
      expect(results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'ok'))).toEqual(['ok', 'ok']);
      return [await readRequest(brick, first), await readRequest(brick, second)].map((action) => action.status);
    };

    it('an end of approvals', async () => {
      expect(await race(['waiting', 'waiting'], () => prisma.$transaction((tx) => endAllApprovals(tx, brick)))).toEqual(['closed', 'closed']);
    });

    it('a replacement instruction', async () => {
      expect(await race(['waiting', 'waiting'], () => supersedeWaiting(brick, { requesterKey: `sara-${tag}`, conversationKey: 'dm:!room' }))).toEqual(['closed', 'closed']);
    });

    it.each<[string, Kind, Kind]>([
      ['two that waited too long', 'lapsed', 'lapsed'],
      ['two approvals nobody started', 'unstarted', 'unstarted'],
      ['one of each', 'unstarted', 'lapsed'],
    ])('the sweep: %s', async (_name, first, second) => {
      let counts: unknown;
      expect(await race([first, second], async () => (counts = await sweep(brick)))).toEqual(['closed', 'closed']);
      expect(counts).toEqual({ expired: [first, second].filter((kind) => kind === 'lapsed').length, stale: [first, second].filter((kind) => kind === 'unstarted').length, unconfirmed: 0 });
    });

    it('an end of approvals marking two runs that already started', async () => {
      const end = () =>
        prisma.$transaction(async (tx) => {
          // An order of the database's own choosing is what is at stake: here it is made to read the rows as they were saved, the later id first
          for (const scan of ['indexscan', 'indexonlyscan', 'bitmapscan']) await tx.$executeRawUnsafe(`SET LOCAL enable_${scan} = off`);
          return endAllApprovals(tx, brick);
        });
      expect(await race(['running', 'running'], end, 'bot_action_attempts')).toEqual(['running', 'running']);
      expect((await prisma.botActionAttempt.findMany({ where: { request: { botId: brick } } })).map((attempt) => attempt.outcomeClass)).toEqual(['revoked', 'revoked']);
    });

    it('the sweep: two runs whose claim ran out', async () => {
      expect(await race(['running', 'running'], () => sweep(brick), 'bot_action_attempts')).toEqual(['couldntConfirm', 'couldntConfirm']);
    });
  });

  it('a card asked while a sign-in is being saved is not saved before it: it can only be a card of the new sign-in', async () => {
    const server = await own();
    const writing = await signingIn(server.id);
    let saved = false;
    const asking = ask(server.id).then((action) => {
      saved = true;
      return action;
    });
    await heldUp(asking);
    expect(saved).toBe(false);
    await writing.commit();
    expect(await asking).toMatchObject({ status: 'waiting' });
  });

  it('a remembered approval asked for while a sign-in is being saved is not given', async () => {
    const server = await own();
    await tap(await ask(server.id), 'approveAndRemember');
    expect(await findGrant(brick, lookup(server.id))).not.toBeNull();
    const writing = await signingIn(server.id);
    const found = findGrant(brick, lookup(server.id));
    await heldUp(found);
    await writing.commit();
    expect(await found).toBeNull();
  });

  it('a claim made while a sign-in is being saved gets nothing', async () => {
    const server = await own();
    const action = await ask(server.id);
    await tap(action);
    const writing = await signingIn(server.id);
    const claiming = claim(brick, action.id);
    await heldUp(claiming);
    await writing.commit();
    expect(await claiming).toMatchObject({ claimed: false, action: { status: 'closed', closedReason: 'signed_in_again' } });
  });

  it('a run reported as not sent while a sign-in is being saved does not leave the card approved', async () => {
    const server = await own();
    const started = await claimedCard(server.id);
    const held = await gate('bot_action_decisions', `NEW.event = 'unsent'`);
    const finishing = finishAttempt(brick, started.action.id, { attemptId: started.attemptId, outcome: 'notSent' });
    await heldUp(finishing);
    const signing = signIn(server.id);
    await heldUp(signing, 2);
    await held.open();
    await Promise.all([finishing, signing]);
    expect(await readRequest(brick, started.action.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
  });

  const gmail = (extra: Record<string, unknown> = {}) =>
    prisma.appConnection.create({
      data: { ownerId: sara, name: 'Gmail', serverUrl: 'https://mcp.example/x/mcp', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: `ca_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn', ...extra },
    });

  it('a card asked while the provider’s "signed in" is being saved ends with it', async () => {
    setAdapterForTests(fake());
    const connection = await gmail({ providerConfirmedAt: null });
    const grant = (await grantToBrick(sara, connection.id, brick))!;
    const held = await gate('app_connections', `NEW.provider_confirmed_at IS NOT NULL AND OLD.provider_confirmed_at IS NULL`, 'UPDATE');
    const confirming = confirmReadyMade(connection);
    await heldUp(confirming);
    const action = await ask(grant.id);
    await held.open();
    expect(await confirming).not.toBeNull();
    expect(await readRequest(brick, action.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
  });

  it('an App that stops needing a sign-in drops its account, and what was approved for it ends', async () => {
    setAdapterForTests(fake());
    const connection = await gmail({ signInLostAt: new Date() });
    const grant = (await grantToBrick(sara, connection.id, brick))!;
    const waiting = await ask(grant.id);
    await prisma.providerApp.update({ where: { key: 'gmail' }, data: { connect: 'none' } });
    forgetProviderRows();
    try {
      await connectReadyMade(sara, 'gmail', 'https://play.example/back');
    } finally {
      await prisma.providerApp.update({ where: { key: 'gmail' }, data: { connect: 'signIn' } });
      forgetProviderRows();
    }
    expect((await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).providerAccountId).toBeNull();
    expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
  });

  describe('a card claimed just before a new sign-in is not sent by the last server step', () => {
    it('the use check, for an App the bot server calls itself', async () => {
      const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const before = await claimedCard(grant.id);
      const use = (callId: string) => checkAppUse(brick, grant.id, { requesterKey: `sara-${tag}`, callId });
      expect(await use(before.attemptId)).toMatchObject({ allowed: true });
      await signIn(grant.id);
      expect(await use(before.attemptId)).toMatchObject({ allowed: false });
      // The bot server adds to the id when one call reaches several Apps or is tried again without a session
      expect(await use(`${before.attemptId}:no-session`)).toMatchObject({ allowed: false });
      expect(await use((await claimedCard(grant.id)).attemptId)).toMatchObject({ allowed: true });
      expect(await use('toolu_no_card')).toMatchObject({ allowed: true });
    });

    it('a ready-made App, by use and by link', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const connection = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'Gmail', serverUrl: 'https://mcp.example/x/mcp', source: 'ready_made', providerToolkit: 'gmail', providerAccountId: `ca_${tag}`, providerConfirmedAt: new Date(), connectKind: 'signIn' },
      });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const started = await claimedCard(grant.id);
      await signIn(grant.id);
      const base = { botId: brick, connectionId: connection.id, ownerId: sara };
      await runReadyMade({ ...base, tool: 'GMAIL_SEND_EMAIL', arguments: {}, callId: started.attemptId });
      const linked = await linkReadyMade({ ...base, sessionId: null, callId: started.attemptId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'GMAIL_SEND_EMAIL', arguments: {} } } });
      expect(adapter.use).not.toHaveBeenCalled();
      expect(adapter.callLink).not.toHaveBeenCalled();
      expect(linked).toMatchObject({ status: 'done', answer: { body: expect.stringContaining('Nothing was sent'), notSent: true } });
    });

    it('GitHub', async () => {
      const connection = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_1', login: 'sara-gh' })) },
      });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const started = await claimedCard(grant.id);
      await signIn(grant.id);
      const github = jest.fn(async () => new Response('{}', { status: 201 }));
      const answer = await linkGitHub(
        { botId: brick, serverId: grant.id, connectionId: connection.id, ownerId: sara, callId: started.attemptId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_create_issue', arguments: { repo: 'noor/site', title: 'x' } } } },
        github as unknown as typeof fetch,
      );
      expect(github).not.toHaveBeenCalled();
      expect(answer).toMatchObject({ status: 'done', answer: { body: expect.stringContaining('Nothing was sent'), notSent: true } });
    });

    it('a key App', async () => {
      const deps = { resolve: async () => [{ address: '93.184.216.34', family: 4 }], send: jest.fn(async () => ({ status: 404, redirected: false, body: '{}', truncated: false, contentType: 'application/json' })) };
      const form = await openKeyForm({ ownerId: sara, service: 'examplepay' });
      const app = await submitKey({ requestId: form.id, ownerId: sara, key: `sk_test_${'a'.repeat(32)}` }, deps);
      const grant = (await prisma.botMcpServer.findFirst({ where: { botId: brick, connectionId: app.id } }))!;
      const { definitionHash } = await prisma.appConnection.findUniqueOrThrow({ where: { id: app.id } });
      const started = await claimedCard(grant.id);
      await signIn(grant.id);
      deps.send.mockClear();
      const outcome = await runKeyApp({ botId: brick, serverId: grant.id, requesterKey: `sara-${tag}`, callId: started.attemptId, operation: 'lookUpPayment', arguments: { chargeId: 'chg_1' }, definitionHash: definitionHash! }, deps);
      expect(outcome).toMatchObject({ status: 'refused' });
      expect(deps.send).not.toHaveBeenCalled();
    });
  });

  describe('a card whose attempt is over is not sent, whenever the new sign-in comes', () => {
    type Over = [string, (started: { action: { id: string }; attemptId: string }) => Promise<unknown>];
    const over: Over[] = [
      // The bot server ran out of patience while Orbit was still on the call
      ['reported as unsure', (started) => finishAttempt(brick, started.action.id, { attemptId: started.attemptId, outcome: 'uncertain' })],
      ['swept after its lease', () => sweep(brick, new Date(Date.now() + 60 * 60_000))],
    ];

    it.each(over)('a key App held before its send does not go out with the new key: %s', async (_name, end) => {
      const deps = { resolve: async () => [{ address: '93.184.216.34', family: 4 }], send: jest.fn(async () => ({ status: 404, redirected: false, body: '{}', truncated: false, contentType: 'application/json' })) };
      const key = async (letter: string) => {
        const form = await openKeyForm({ ownerId: sara, service: 'examplepay' });
        return submitKey({ requestId: form.id, ownerId: sara, key: `sk_test_${letter.repeat(32)}` }, deps);
      };
      const app = await key('a');
      const grant = (await prisma.botMcpServer.findFirst({ where: { botId: brick, connectionId: app.id } }))!;
      const { definitionHash } = await prisma.appConnection.findUniqueOrThrow({ where: { id: app.id } });
      const started = await claimedCard(grant.id);
      // The call waits its turn on the person's lock
      const shut = deferred();
      const taken = deferred();
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`key-calls:${sara}`}, 0))`;
          taken.release();
          await shut.released;
        },
        { timeout: 20_000 },
      );
      await taken.released;
      const running = runKeyApp({ botId: brick, serverId: grant.id, requesterKey: `sara-${tag}`, callId: started.attemptId, operation: 'lookUpPayment', arguments: { chargeId: 'chg_1' }, definitionHash: definitionHash! }, deps);
      await heldUp(running);
      await end(started);
      await key('b');
      deps.send.mockClear();
      shut.release();
      await holder;
      expect(await running).toMatchObject({ status: 'refused' });
      expect(deps.send).not.toHaveBeenCalled();
    });

    it.each(over)('a ready-made App, by use and by link, and GitHub: %s', async (_name, end) => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const connection = await gmail();
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const started = await claimedCard(grant.id);
      await end(started);
      await signIn(grant.id);
      const base = { botId: brick, connectionId: connection.id, ownerId: sara };
      await runReadyMade({ ...base, tool: 'GMAIL_SEND_EMAIL', arguments: {}, callId: started.attemptId });
      await linkReadyMade({ ...base, sessionId: null, callId: started.attemptId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'GMAIL_SEND_EMAIL', arguments: {} } } });
      expect(adapter.use).not.toHaveBeenCalled();
      expect(adapter.callLink).not.toHaveBeenCalled();

      const hub = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_1', login: 'sara-gh' })) },
      });
      const gitGrant = (await grantToBrick(sara, hub.id, brick))!;
      const git = await claimedCard(gitGrant.id);
      await end(git);
      await signIn(gitGrant.id);
      const github = jest.fn(async () => new Response('{}', { status: 201 }));
      await linkGitHub(
        { botId: brick, serverId: gitGrant.id, connectionId: hub.id, ownerId: sara, callId: git.attemptId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_create_issue', arguments: { repo: 'noor/site', title: 'x' } } } },
        github as unknown as typeof fetch,
      );
      expect(github).not.toHaveBeenCalled();
    });

    it('the sweep keeps the mark of what ended the card', async () => {
      const started = await claimedCard((await own()).id);
      await signIn(started.action.connectionRef!);
      expect(await sweep(brick, new Date(Date.now() + 60 * 60_000))).toMatchObject({ unconfirmed: 1 });
      expect(await readRequest(brick, started.action.id)).toMatchObject({ status: 'couldntConfirm', attempts: [{ state: 'uncertain', outcomeClass: 'signed_in_again' }] });
    });

    it('the sweep still says why it ended one that nothing else did', async () => {
      const started = await claimedCard((await own()).id);
      await sweep(brick, new Date(Date.now() + 60 * 60_000));
      expect(await readRequest(brick, started.action.id)).toMatchObject({ attempts: [{ state: 'uncertain', outcomeClass: 'lease_expired' }] });
    });
  });

  describe('a busy database makes them wait, not fail', () => {
    it('every step beside a send waits for a connection longer than two seconds', async () => {
      const server = await own();
      const toClaim = await ask(server.id);
      await tap(toClaim);
      const running = await claimedCard(server.id);
      const toDecide = await ask(server.id);
      const answered = await tap(await ask(server.id), 'approveAndRemember');
      const grantId = answered.outcome === 'decided' ? answered.grantId! : '';
      // Many calls at once on one Brick: each new query waits about two and a half seconds for a connection of the pool
      let busy = true;
      const load = Array.from({ length: 100 }, async () => {
        while (busy) await prisma.$executeRaw`SELECT pg_sleep(0.25)`;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      mockUser.current = { id: sara };
      const results = await Promise.allSettled([
        ask(server.id),
        tap(toDecide),
        claim(brick, toClaim.id),
        finishAttempt(brick, running.action.id, { attemptId: running.attemptId, outcome: 'succeeded' }),
        findGrant(brick, lookup(server.id)),
        endedSinceAllowed(brick, running.attemptId, [grantId]),
        revokeGrants(brick, { requesterKey: `someone-${tag}`, reason: 'ask_again' }),
        sweep(brick),
        PATCH(new NextRequest(`http://localhost/api/bots/${brick}/mcp-servers/${server.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ authConfig: 'token-2' }) }), { params: Promise.resolve({ id: brick, serverId: server.id }) }).then((answer) => {
          if (answer.status !== 200) throw new Error(`PATCH ${answer.status}`);
        }),
      ]);
      busy = false;
      await Promise.all(load);
      expect(results.map((result) => (result.status === 'rejected' ? String((result.reason as { code?: string }).code ?? result.reason) : 'ok'))).toEqual(Array(results.length).fill('ok'));
    }, 120_000);
  });

  describe('a new key, address or sign-in type on a Brick’s own server ends what was approved', () => {
    type Case = [string, { authType?: string; headers?: Record<string, string> }, Record<string, unknown>];
    const save = async (serverId: string, body: Record<string, unknown>) => {
      mockUser.current = { id: sara };
      const answer = await PATCH(new NextRequest(`http://localhost/api/bots/${brick}/mcp-servers/${serverId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: brick, serverId }) });
      expect(answer.status).toBe(200);
    };
    const prepared = async (extra: Record<string, unknown> = {}) => {
      const server = await own(extra);
      const waiting = await ask(server.id);
      await tap(await ask(server.id), 'approveAndRemember');
      return { server, waiting };
    };
    const oauth = () => encryptApiKey(JSON.stringify({ clientId: 'c', authorizeUrl: 'https://id.example.com/auth', tokenUrl: 'https://id.example.com/token', accessToken: 'at-1', scopes: 'mcp' }));

    it.each<Case>([
      ['a new token', {}, { authConfig: 'token-2' }],
      ['a new address', {}, { serverUrl: 'https://elsewhere.example.com/mcp' }],
      ['another sign-in type', {}, { authType: 'api-key', authConfig: 'token-1' }],
      ['sign-in turned off', {}, { authType: 'none' }],
      ['another key in an extra header', { headers: { 'X-Goog-Api-Key': 'key-1' } }, { headers: { 'X-Goog-Api-Key': 'key-2' } }],
      ['an extra header added', {}, { headers: { 'x-workspace-id': 'w-2' } }],
      ['an extra header taken away', { headers: { 'x-workspace-id': 'w-1' } }, { headers: {} }],
      ['another identity server', { authType: 'oauth' }, { authConfig: JSON.stringify({ clientId: 'c', authorizeUrl: 'https://other.example.com/auth', tokenUrl: 'https://other.example.com/token' }) }],
    ])('%s', async (_name, row, body) => {
      const { server, waiting } = await prepared(row.authType === 'oauth' ? { authType: 'oauth', authConfig: oauth() } : row);
      await save(server.id, body);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
      expect(await liveGrants()).toBe(0);
    });

    it.each<Case>([
      ['a new name', {}, { name: 'Renamed' }],
      ['the same extra headers saved again', { headers: { 'x-team': 'a', 'x-workspace-id': 'w-1' } }, { headers: { 'x-workspace-id': 'w-1', 'X-Team': 'a' } }],
      ['an empty list of headers where there were none', {}, { headers: {} }],
      ['a new name, the server having headers', { headers: { 'x-team': 'a' } }, { name: 'Renamed' }],
      ['the same token saved again', {}, { name: 'Own', authConfig: 'token-1', authType: 'bearer', serverUrl: 'https://own.example/mcp' }],
      ['the scopes of a sign-in', { authType: 'oauth' }, { authConfig: JSON.stringify({ scopes: 'mcp more' }) }],
    ])('%s ends nothing', async (_name, row, body) => {
      const { server, waiting } = await prepared(row.authType === 'oauth' ? { authType: 'oauth', authConfig: oauth() } : row);
      await save(server.id, body);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'waiting' });
      expect(await liveGrants()).toBe(1);
    });

    it('writes the new token in the same step', async () => {
      const { server } = await prepared();
      await save(server.id, { authConfig: 'token-2' });
      expect(decryptApiKey((await prisma.botMcpServer.findUniqueOrThrow({ where: { id: server.id } })).authConfig!)).toBe('token-2');
    });
  });

  describe('removing a repository key ends what was approved when the account changes', () => {
    const answers = (login: string) => jest.fn(async (url: string) => new Response(JSON.stringify(String(url).endsWith('/user') ? { login } : { full_name: 'noor/site', permissions: { push: true } }), { status: 200 })) as unknown as typeof fetch;
    const prepared = async (keyLogin: string) => {
      const hub = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_1', login: 'sara-gh' })) },
      });
      const grant = (await grantToBrick(sara, hub.id, brick))!;
      expect(await saveRepoKey(hub.id, 'noor/site', 'github_pat_key', answers(keyLogin))).toMatchObject({ status: 'saved' });
      const waiting = await ask(grant.id);
      await tap(await ask(grant.id), 'approveAndRemember');
      return { hub, waiting };
    };
    const ways: [string, (connectionId: string) => Promise<unknown>][] = [
      ['removed by hand', (id) => dropRepoKey(id, 'noor/site')],
      ['refused by GitHub', (id) => repoKeyRefused(id, 'noor/site', 'github_pat_key')],
    ];

    it.each(ways)('%s', async (_name, remove) => {
      const { hub, waiting } = await prepared('noor-bot');
      await remove(hub.id);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'closed', closedReason: 'signed_in_again' });
      expect(await liveGrants()).toBe(0);
    });

    it.each(ways)('%s: a key of the same account ends nothing', async (_name, remove) => {
      const { hub, waiting } = await prepared('Sara-GH');
      await remove(hub.id);
      expect(await readRequest(brick, waiting.id)).toMatchObject({ status: 'waiting' });
      expect(await liveGrants()).toBe(1);
    });
  });

  describe('a call that an "allow more" let through is not sent once that approval is over', () => {
    // As the bot server sends it: the approvals that let this call through ride in a header, so an Orbit that does not read it is unchanged
    const post = (path: string, body: unknown, allowedBy?: string[]) =>
      new NextRequest(`http://localhost${path}`, { method: 'POST', headers: { authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json', ...(allowedBy ? { 'x-allowed-by-grant': allowedBy.join(',') } : {}) }, body: JSON.stringify(body) });
    const allow = async (serverId: string) => {
      const answer = await tap(await ask(serverId), 'approveAndRemember');
      if (answer.outcome !== 'decided' || !answer.grantId) throw new Error('not remembered');
      return answer.grantId;
    };
    const who = () => ({ requesterKey: `sara-${tag}` });
    const use = async (serverId: string, allowedBy?: string[]) =>
      (await appCheckRoute(post(`/api/bots/${brick}/mcp-servers/${serverId}/use`, { ...who(), callId: 'toolu_1' }, allowedBy), { params: Promise.resolve({ id: brick, serverId }) })).json();
    const notes = () => prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
    const ready = () => gmail();

    beforeAll(async () => {
      process.env.BOT_SERVICE_TOKEN = SERVICE;
      // A paid use is held against two Limits (lib/app-use-cap.ts) and other suites change that shared setting, so this one states its own
      await saveMeterSettings({ appUseCeilingMicros: 1_000_000_000, appUseMemberCeilingMicros: 1_000_000_000 }, sara);
    });
    afterAll(() => {
      if (tokenBefore === undefined) delete process.env.BOT_SERVICE_TOKEN;
      else process.env.BOT_SERVICE_TOKEN = tokenBefore;
    });

    it('the use check: a new sign-in, the end of its time, an unknown approval, one of several; an old bot server names none', async () => {
      const grant = (await grantToBrick(sara, (await notes()).id, brick))!;
      const first = await allow(grant.id);
      expect(await use(grant.id, [first])).toMatchObject({ allowed: true });
      expect(await use(grant.id, ['no-such-approval'])).toMatchObject({ allowed: false });
      await prisma.botActionGrant.update({ where: { id: first }, data: { idleExpiresAt: new Date(Date.now() - 1000) } });
      expect(await use(grant.id, [first])).toMatchObject({ allowed: false });

      const second = await allow(grant.id);
      await signIn(grant.id);
      expect(await use(grant.id, [second])).toMatchObject({ allowed: false, reason: 'gone' });
      expect(await use(grant.id, [await allow(grant.id), second])).toMatchObject({ allowed: false });
      expect(await use(grant.id)).toMatchObject({ allowed: true });
    });

    it('a Brick’s own server: the bot server asks here too, so another key ends the card and the approval it was let through by', async () => {
      const server = await own();
      const before = await claimedCard(server.id);
      const allowed = await allow(server.id);
      const asCard = async () => (await appCheckRoute(post(`/api/bots/${brick}/mcp-servers/${server.id}/use`, { callId: before.attemptId }), { params: Promise.resolve({ id: brick, serverId: server.id }) })).json();
      expect(await asCard()).toMatchObject({ allowed: true, viaConnection: false });
      expect(await use(server.id, [allowed])).toMatchObject({ allowed: true, viaConnection: false });
      await signIn(server.id);
      expect(await asCard()).toMatchObject({ allowed: false, reason: 'gone' });
      expect(await use(server.id, [allowed])).toMatchObject({ allowed: false, reason: 'gone' });
    });

    it('a sign-in still being saved is waited for, then refuses', async () => {
      const grant = (await grantToBrick(sara, (await notes()).id, brick))!;
      const allowed = await allow(grant.id);
      const writing = await signingIn(grant.id);
      const used = use(grant.id, [allowed]);
      await heldUp(used);
      await writing.commit();
      expect(await used).toMatchObject({ allowed: false });
    });

    it('a ready-made App, by use and by link, and the code it would run', async () => {
      const adapter = fake();
      setAdapterForTests(adapter);
      const connection = await ready();
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const allowed = await allow(grant.id);
      const base = { botId: brick, serverId: grant.id, ...who() };
      const run = (callId: string, allowedBy?: string[]) => readyUseRoute(post('/api/ready-made/use', { ...base, tool: 'GMAIL_SEND_EMAIL', arguments: {}, callId }, allowedBy));
      const link = async (callId: string, name: string, allowedBy?: string[]) =>
        (await linkRoute(post('/api/ready-made/link', { ...base, callId, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } } }, allowedBy))).json();

      await run('use-1', [allowed]);
      // What the App itself answers, whatever it says about itself, is never marked as not sent
      adapter.callLink.mockResolvedValueOnce({ status: 200, contentType: 'application/json', sessionId: null, body: JSON.stringify({ jsonrpc: '2.0', id: 1, notSent: true, result: { isError: true, notSent: true, _meta: { notSent: true }, content: [{ type: 'text', text: 'Nothing was sent' }] } }) });
      expect(await link('link-1', 'GMAIL_SEND_EMAIL', [allowed])).not.toHaveProperty('notSent');
      expect(adapter.use).toHaveBeenCalledTimes(1);
      expect(adapter.callLink).toHaveBeenCalledTimes(1);

      await signIn(grant.id);
      expect(await (await run('use-2', [allowed])).json()).toMatchObject({ ok: false, data: { error: expect.stringContaining('Nothing was sent') } });
      expect(await link('link-2', 'GMAIL_SEND_EMAIL', [allowed])).toMatchObject({ body: expect.stringContaining('Nothing was sent'), notSent: true });
      expect(await link('link-3', TOOL_START, [allowed])).toMatchObject({ body: expect.stringContaining('Nothing was sent'), notSent: true });
      expect(adapter.use).toHaveBeenCalledTimes(1);
      expect(adapter.callLink).toHaveBeenCalledTimes(1);
      // An old bot server names no approval: as before
      await run('use-3');
      expect(adapter.use).toHaveBeenCalledTimes(2);
    });

    it('GitHub', async () => {
      const connection = await prisma.appConnection.create({
        data: { ownerId: sara, name: 'GitHub', serverUrl: 'https://api.github.com', authType: 'oauth', source: 'github', catalogKey: '@github', authConfig: encryptApiKey(JSON.stringify({ provider: 'github', accessToken: 'ghu_1', login: 'sara-gh' })) },
      });
      const grant = (await grantToBrick(sara, connection.id, brick))!;
      const allowed = await allow(grant.id);
      await signIn(grant.id);
      const github = jest.fn(async () => new Response('{}', { status: 201 }));
      global.fetch = github as unknown as typeof fetch;
      const answer = await linkRoute(
        post('/api/ready-made/link', { botId: brick, serverId: grant.id, ...who(), callId: 'gh-1', message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_create_issue', arguments: { repo: 'noor/site', title: 'x' } } } }, [allowed]),
      );
      expect(await answer.json()).toMatchObject({ body: expect.stringContaining('Nothing was sent') });
      expect(github).not.toHaveBeenCalled();
    });

    it('a key App', async () => {
      const deps = { resolve: async () => [{ address: '93.184.216.34', family: 4 }], send: jest.fn(async () => ({ status: 404, redirected: false, body: '{}', truncated: false, contentType: 'application/json' })) };
      const form = await openKeyForm({ ownerId: sara, service: 'examplepay' });
      const app = await submitKey({ requestId: form.id, ownerId: sara, key: `sk_test_${'a'.repeat(32)}` }, deps);
      const grant = (await prisma.botMcpServer.findFirst({ where: { botId: brick, connectionId: app.id } }))!;
      const { definitionHash } = await prisma.appConnection.findUniqueOrThrow({ where: { id: app.id } });
      const allowed = await allow(grant.id);
      await signIn(grant.id);
      deps.send.mockClear();
      const body = { ...who(), operation: 'lookUpPayment', arguments: { chargeId: 'chg_1' }, definitionHash: definitionHash! };
      expect(await runKeyApp({ botId: brick, serverId: grant.id, ...body, callId: 'key-1', allowedBy: [allowed] }, deps)).toMatchObject({ status: 'refused' });
      expect(deps.send).not.toHaveBeenCalled();
      const answer = await keyRoute(post(`/api/bots/${brick}/key-apps/${grant.id}/call`, { ...body, callId: 'key-2' }, [allowed]), { params: Promise.resolve({ id: brick, serverId: grant.id }) });
      expect(await answer.json()).toMatchObject({ allowed: false, reason: 'gone' });
    });
  });

  describe('"ask again", leaving and signing out leave nothing live beside a tap made at the same moment', () => {
    it.each(['ask_again', 'left', 'signed_out'] as const)('%s', async (reason) => {
      const server = await own();
      const action = await ask(server.id);
      const held = await gate('bot_action_grants');
      const tapped = tap(action, 'approveAndRemember');
      await heldUp(tapped);
      const ending = revokeGrants(brick, { requesterKey: `sara-${tag}`, reason });
      await heldUp(ending, 2);
      await held.open();
      await Promise.all([tapped, ending]);
      expect(await liveGrants()).toBe(0);
      // "Ask me again" leaves cards alone; leaving or signing out closes them
      expect((await readRequest(brick, action.id)).status).toBe(reason === 'ask_again' ? 'approved' : 'closed');
    });

    it.each(['left', 'signed_out'] as const)('%s, for a card that names no server row', async (reason) => {
      const action = await ask('computer');
      const held = await gate('bot_action_grants');
      const tapped = tap(action, 'approveAndRemember');
      await heldUp(tapped);
      const ending = revokeGrants(brick, { requesterKey: `sara-${tag}`, reason });
      await heldUp(ending, 2);
      await held.open();
      await Promise.all([tapped, ending]);
      expect(await liveGrants()).toBe(0);
      expect(await readRequest(brick, action.id)).toMatchObject({ status: 'closed', closedReason: 'revoked' });
    });
  });

  it('taps, claims, ends of runs, cards and lookups all at once with sign-ins never deadlock', async () => {
    const connection = await prisma.appConnection.create({ data: { ownerId: sara, name: 'Notes', serverUrl: 'https://notes.example/mcp' } });
    const grant = (await grantToBrick(sara, connection.id, brick))!;
    const server = await own();
    for (let round = 0; round < 6; round += 1) {
      const waiting = await Promise.all([ask(grant.id), ask(server.id)]);
      const approved = await Promise.all([ask(grant.id), ask(server.id)]);
      for (const action of approved) await tap(action);
      const running = await Promise.all([claimedCard(grant.id), claimedCard(server.id)]);
      const results = await Promise.allSettled([
        prisma.$transaction((tx) => endApprovalsForSignIn(tx, { connectionId: connection.id }), { timeout: 20_000 }),
        ...waiting.map((action) => tap(action, 'approveAndRemember')),
        ...approved.map((action) => claim(brick, action.id)),
        ...running.map((one) => finishAttempt(brick, one.action.id, { attemptId: one.attemptId, outcome: 'notSent' })),
        signIn(server.id),
        ask(grant.id),
        findGrant(brick, lookup(server.id)),
        revokeGrants(brick, { requesterKey: `sara-${tag}`, reason: round % 3 ? 'left' : 'ask_again' }),
        checkAppUse(brick, grant.id, { requesterKey: `sara-${tag}`, callId: `toolu_${round}` }, ['no-such-approval']),
        round % 2 ? prisma.$transaction((tx) => endAllApprovals(tx, brick), { timeout: 20_000 }) : checkAppUse(brick, grant.id, { requesterKey: `sara-${tag}`, callId: running[0].attemptId }),
      ]);
      expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
      // Nothing from before the sign-ins is left to run or to allow: an approved card was claimed before the end of it, or is closed
      for (const action of [...waiting, ...running.map((one) => one.action)]) expect((await readRequest(brick, action.id)).status).toBe('closed');
      for (const action of approved) expect(['closed', 'running']).toContain((await readRequest(brick, action.id)).status);
      expect(await liveGrants()).toBe(0);
      await prisma.botActionGrant.deleteMany({ where: { botId: brick } });
      await prisma.botActionRequest.deleteMany({ where: { botId: brick } });
    }
  }, 60_000);
});
