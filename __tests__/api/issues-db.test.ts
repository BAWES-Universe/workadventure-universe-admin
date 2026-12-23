/**
 * The Issues page against a real database: each source's records group into one card for each cause, nothing a person typed becomes a
 * cause, names are given for limit issues only, and a fixed issue that happens again is New again.
 */
import { prisma } from '@/lib/db';
import { issueDetail, listIssues, moveIssue } from '@/lib/issues';
import { pauseCodeJobs, resumeCodeJobs } from '@/lib/workbench/state';
import { prismaDecisionStore } from '@/lib/decisions/store-prisma';
import { VOICE_CAUSES } from '@/lib/decisions/voice';
import { issueWords } from '@/lib/issue-words';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

run('the Issues page', () => {
  const tag = `issues-${Date.now()}`;
  const now = new Date();
  const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  let ownerId = '';
  let botId = '';

  beforeAll(async () => {
    const owner = await prisma.user.create({ data: { uuid: tag, name: 'Sara Example', email: `${tag}@example.com` } });
    ownerId = owner.id;
    const bot = await prisma.bot.create({ data: { name: 'Email Brick', ownerId, createdById: ownerId, updatedById: ownerId } as never });
    botId = bot.id;
    await prisma.$executeRaw`INSERT INTO "limit_stops" ("day", "person_id", "bot_id", "product", "item", "reason", "times", "last_at") VALUES (${now.toISOString().slice(0, 10)}::date, ${ownerId}, ${botId}, 'apps', 'github', 'person', 4, ${now})`;
    const item = await prisma.brickItem.create({ data: { ownerId, botId, kind: 'watch', words: 'my private words', cadence: {}, timeZone: 'Asia/Kuwait' } });
    await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: ago(2), revision: 1, leaseUntil: ago(1), state: 'failed', error: 'The visa for Sara is not ready', finishedAt: ago(1) } });
    await prisma.brickItemRun.create({ data: { itemId: item.id, dueAt: ago(3), revision: 1, leaseUntil: ago(2), state: 'failed', error: 'It did not finish in time', finishedAt: ago(2) } });
    await prisma.botReplyLimitHit.create({ data: { botId, kind: 'guest', talkedUserId: tag, windowEndsAt: ago(-5) } });
  });

  afterAll(async () => {
    await prisma.$executeRaw`DELETE FROM "limit_stops" WHERE "person_id" = ${ownerId} OR "bot_id" = ${botId}`;
    await prisma.computerJob.deleteMany({ where: { botId } });
    await prisma.botsAiUsage.deleteMany({ where: { botId } });
    await prisma.issueCase.deleteMany({});
    await prisma.bot.delete({ where: { id: botId } });
    await prisma.user.delete({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('groups each source by cause, without anything a person typed', async () => {
    const list = await listIssues('new');
    const keys = list.issues.map((issue) => issue.key);
    expect(keys).toEqual(expect.arrayContaining(['limit.apps_limit_person', 'check.could_not', 'check.timed_out', 'replies.guest']));
    expect(list.issues.find((issue) => issue.key === 'limit.apps_limit_person')).toMatchObject({ times: 4, people: 1, effect: 'stopped' });
    expect(list.counts.new).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(list)).not.toMatch(/visa|private words|Sara|example\.com/);
  });

  it('names people on a limit issue only', async () => {
    const limit = await issueDetail('limit.apps_limit_person');
    expect(limit?.who).toEqual([{ name: 'Sara Example', times: 4, brick: 'Email Brick' }]);
    expect(limit?.each).toEqual([expect.objectContaining({ label: 'GitHub', times: 4 })]);
    expect(limit?.fix).toEqual({ href: '/admin/ai-providers#limits', kind: 'limit' });
    expect(limit?.draft?.body).not.toMatch(/Sara|Email Brick|\$/);
    const check = await issueDetail('check.could_not');
    expect(check?.who).toEqual([]);
    expect(check?.each).toEqual([expect.objectContaining({ label: 'watch', times: 1 })]);
    expect(JSON.stringify(check)).not.toMatch(/visa|private words|Sara/);
  });

  it('moves an issue, and brings a fixed one back when it happens again', async () => {
    expect(await moveIssue('check.timed_out', 'fixed', undefined, ago(5))).toBe(true);
    // It happened after it was marked fixed
    expect((await issueDetail('check.timed_out'))?.state).toBe('new');
    expect((await issueDetail('check.timed_out'))?.cameBack).toBe(true);
    await moveIssue('check.timed_out', 'fixed');
    expect((await listIssues('fixed')).issues.map((issue) => issue.key)).toContain('check.timed_out');
    await moveIssue('check.timed_out', 'new');
    expect((await issueDetail('check.timed_out'))?.state).toBe('new');
    expect(await moveIssue('check.nothing', 'fixed')).toBe(false);
  });

  const job = (over: Record<string, unknown>) =>
    prisma.computerJob.create({ data: { botId, personId: ownerId, title: 'my private job', status: 'failed', endedAt: ago(1), ...over } as never });
  const fault = (jobId: string, kind: string, reason: string, at: Date, callId: string) => prisma.computerJobFault.create({ data: { jobId, callId, kind, reason, source: 'universe-ai', at } });

  it('takes a computer job’s cause from a fault it did not get over, and lists what a limit is holding', async () => {
    const recovered = await job({ endedBy: 'error' });
    await fault(recovered.id, 'not_ours', 'provider_429', ago(3), 'a');
    await fault(recovered.id, 'answered', 'ok', ago(2), 'b');
    const stuck = await job({ endedBy: 'error' });
    await fault(stuck.id, 'uncertain', 'stream_cut', ago(3), 'a');
    // Reaching Universe's connection is not a call that worked
    await fault(stuck.id, 'answered', 'relay_reached', ago(2), 'b');
    await job({ status: 'stopped', endedBy: 'rule' });
    await job({ status: 'queued', endedAt: null, queuedFor: 'pool', lastTriedAt: ago(1) });
    await job({ status: 'queued', endedAt: null, queuedFor: 'paused', pausedWhy: 'allowance', pausedAt: ago(1) });
    await job({ status: 'queued', endedAt: null, queuedFor: 'paused', pausedWhy: 'person', pausedAt: ago(1) });
    await job({ status: 'stopped', endedBy: 'person' });
    const list = await listIssues('new');
    const computer = Object.fromEntries(list.issues.filter((issue) => issue.source === 'computer').map((issue) => [issue.code, issue.times]));
    expect(computer).toEqual({ unknown: 1, stream_cut: 1, rule: 1, waiting_pool: 1, paused_allowance: 1 });
    expect(JSON.stringify(list)).not.toMatch(/private job/);
    const waiting = await issueDetail('computer.waiting_pool');
    expect(waiting?.fix?.kind).toBe('limit');
    expect(waiting?.each).toHaveLength(1);
  });

  it('keeps one card for each AI cause on Universe AI and on people’s own keys', async () => {
    const own = await prisma.botsAiProvider.create({ data: { providerId: `${tag}-own`, name: 'Sara private key', type: 'openai', ownerId } });
    const ours = await prisma.botsAiProvider.create({ data: { providerId: `${tag}-ours`, name: 'Main provider', type: 'openai' } });
    const used = { botId, talkedUserId: tag, error: true, errorReason: 'busy', model: 'small-model', timestamp: ago(1) };
    await prisma.botsAiUsage.create({ data: { ...used, providerId: own.providerId, keyOwnerId: ownerId } as never });
    await prisma.botsAiUsage.create({ data: { ...used, providerId: ours.providerId } as never });
    const list = await listIssues('new');
    expect(list.issues.filter((issue) => issue.source === 'ai').map((issue) => issue.key).sort()).toEqual(['ai.busy.own', 'ai.busy.universe']);
    const universe = await issueDetail('ai.busy.universe');
    expect(universe?.people).toBe(1);
    // A counted reply whose follow-up call failed is a failure too; one that worked is not
    await prisma.botsAiUsage.create({ data: { ...used, error: false, providerId: ours.providerId } as never });
    await prisma.botsAiUsage.create({ data: { ...used, error: false, errorReason: null, providerId: ours.providerId } as never });
    expect((await issueDetail('ai.busy.universe'))?.each).toHaveLength(2);
    expect(universe?.models).toEqual(['Main provider · small-model']);
    expect(universe?.fix?.kind).toBe('ai');
    expect(universe?.draft?.body).toContain('issue: ai.busy.universe');
    expect(universe?.draft?.body).not.toMatch(/Main provider|small-model/);
    const theirs = await issueDetail('ai.busy.own');
    expect(theirs?.fix).toBeNull();
    expect(JSON.stringify(theirs)).not.toMatch(/Sara private key/);
    await prisma.botsAiUsage.deleteMany({ where: { botId } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [own.providerId, ours.providerId] } } });
  });

  it('brings back one that happened while the page was open', async () => {
    expect(await moveIssue('check.could_not', 'fixed', undefined, new Date(), ago(3))).toBe(true);
    expect((await issueDetail('check.could_not'))?.cameBack).toBe(true);
    await moveIssue('check.could_not', 'new');
  });

  it('shows a stop of code jobs while it is on, and never lets it be marked away', async () => {
    await pauseCodeJobs('provider_ran_tools');
    const row = (await listIssues('new')).issues.find((issue) => issue.source === 'codejobs');
    expect(row).toMatchObject({ key: 'codejobs.provider_ran_tools', effect: 'stopped' });
    const detail = await issueDetail('codejobs.provider_ran_tools');
    expect(detail?.resume).toBe(true);
    expect(detail?.draft).toBeNull();
    expect(await moveIssue('codejobs.provider_ran_tools', 'not_a_problem')).toBe(false);
    await resumeCodeJobs(ownerId);
    expect((await listIssues('new')).issues.some((issue) => issue.source === 'codejobs')).toBe(false);
  });

  it('shows a failing backup until one works again, without the job’s error text', async () => {
    const key = `backup-status:${tag}`;
    const good = ago(30).toISOString();
    const failed = { startedAt: ago(1).toISOString(), finishedAt: ago(1).toISOString(), ok: false, items: [{ kind: 'postgres', name: 'app', ok: false, error: 'pg_dump exited 1: private words' }] };
    await prisma.appSetting.create({ data: { key, value: { full: failed, lastGoodFullAt: good } } });
    try {
      const row = (await listIssues('new')).issues.find((issue) => issue.source === 'backup');
      expect(row).toMatchObject({ key: `backup.failed.${tag}`, effect: 'unfinished', lastAt: failed.finishedAt, backup: { source: tag, goodAt: good } });
      expect(JSON.stringify(row)).not.toContain('private words');
      const detail = await issueDetail(`backup.failed.${tag}`);
      expect(detail?.fix).toEqual({ href: '/admin/server', kind: 'server' });
      expect(detail?.draft).toBeNull();
      expect(await moveIssue(`backup.failed.${tag}`, 'fixed')).toBe(false);
      const worked = { ...failed, finishedAt: now.toISOString(), ok: true, items: [] };
      await prisma.appSetting.update({ where: { key }, data: { value: { full: worked, lastGoodFullAt: worked.finishedAt } } });
      expect((await listIssues('new')).issues.some((issue) => issue.source === 'backup')).toBe(false);
    } finally {
      await prisma.appSetting.delete({ where: { key } });
    }
  });
});

run('page and voice checks on the Issues page', () => {
  const tag = `checks-${Date.now()}`;
  const now = new Date();
  const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  let ownerId = '';
  let connectionId = '';
  let collectionId = '';

  const log = (over: Record<string, unknown>) =>
    prisma.decisionLog.create({ data: { jobId: `${tag}-job`, slot: 'discover-check', mode: 'live', subjectRef: `c:${collectionId}`, verdict: 'wait', reasonCode: 'provider_http_401', errorCode: 'provider_http_401', createdAt: ago(1), ...over } as never });
  const job = (name: string, status: string) =>
    prisma.decisionJob.create({ data: { slot: 'discover-check', mode: 'live', subjectRef: `c:${collectionId}`, fingerprint: name, dedupeKey: `${tag}-${name}`, status } as never });

  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { uuid: tag, name: 'Noor Example', email: `${tag}@example.com` } })).id;
    collectionId = (await prisma.discoverCollection.create({ data: { ownerId, title: 'my private collection', state: 'checking' } })).id;
    connectionId = (
      await prisma.decisionConnection.create({
        data: { company: 'custom', model: 'checker-1', name: 'Checker One', url: 'https://checker.example.com', apiKeyEncrypted: 'x', keyLast4: '0000', priceIn: 1, priceOut: 1, termsSeen: '2026-12-01', overchargedAt: ago(2) },
      })
    ).id;
    await log({});
    await log({ createdAt: ago(3) });
    await log({ errorCode: null, reasonCode: 'gate_unavailable' });
    await log({ errorCode: 'something a company sent', reasonCode: 'something a company sent' });
    // A check that only watched, and one that passed, are not failures
    await log({ mode: 'shadow', errorCode: 'timeout' });
    await log({ verdict: 'eligible', errorCode: null, reasonCode: 'clean' });
    await job('gave-up', 'failed');
    const settled = await job('not-handed-on', 'queued');
    await prisma.decisionJob.update({ where: { id: settled.id }, data: { verdict: { kind: 'eligible' } } });
    for (const reason of ['timeout', 'no_live_route', 'uncertain', 'no_credit']) await prisma.voiceDecisionLog.create({ data: { outcome: 'review', reason, latencyMs: 5 } });
  });

  afterAll(async () => {
    await prisma.decisionLog.deleteMany({ where: { jobId: `${tag}-job` } });
    await prisma.decisionJob.deleteMany({ where: { dedupeKey: { startsWith: tag } } });
    await prisma.decisionConnection.delete({ where: { id: connectionId } });
    await prisma.discoverCollection.delete({ where: { id: collectionId } });
    await prisma.voiceDecisionLog.deleteMany({ where: { latencyMs: 5 } });
    await prisma.decisionSlot.updateMany({ where: { slot: 'discover-check' }, data: { liveRevisionId: null } });
    await prisma.issueCase.deleteMany({ where: { key: { startsWith: 'pages.' } } });
    await prisma.user.delete({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('groups failed tries by cause, counting pages and their owners and naming neither', async () => {
    const list = await listIssues('new');
    const of = (key: string) => list.issues.find((issue) => issue.key === key);
    expect(of('pages.key_refused')).toMatchObject({ times: 2, pages: 1, people: 1, effect: 'unfinished' });
    expect(of('pages.inside')).toMatchObject({ times: 2 });
    expect(of('pages.other')).toMatchObject({ times: 1 });
    expect(of('pages.unsaved')).toMatchObject({ times: 1 });
    expect(of('pages.no_answer')).toBeUndefined();
    expect(of('voice.timeout')).toMatchObject({ times: 1 });
    expect(list.issues.filter((issue) => issue.source === 'voice').map((issue) => issue.key).sort()).toEqual(['voice.no_credit', 'voice.timeout']);
    expect(JSON.stringify(list)).not.toMatch(/private collection|Noor|example\.com|company sent/);
    const detail = await issueDetail('pages.key_refused');
    expect(detail?.each).toEqual([expect.objectContaining({ label: 'discover-check' }), expect.objectContaining({ label: 'discover-check' })]);
    expect(detail?.fix).toEqual({ href: '/admin/ai-providers#decision-models', kind: 'decisions' });
    expect(detail?.draft?.body).not.toMatch(/private collection|Noor|Checker/);
  });

  it('lists a model that charged too much until a person puts it away', async () => {
    const key = `pages.model_stopped.${connectionId}`;
    const detail = await issueDetail(key);
    expect(detail).toMatchObject({ effect: 'stopped', state: 'new', models: ['Checker One'] });
    expect(detail?.draft?.title).not.toMatch(/Checker/);
    expect(detail?.draft?.body).not.toMatch(/Checker|last 30 days/);
    expect(await moveIssue(key, 'fixed')).toBe(true);
    expect((await issueDetail(key))?.state).toBe('fixed');
  });

  it('leaves a stopped model that a check uses until another is chosen', async () => {
    const revision = await prisma.decisionRevision.create({
      data: { slot: 'discover-check', number: 9001, providerId: connectionId, protocol: 'chat', model: 'checker-1', policyVersion: 'p1', state: 'live' },
    });
    await prisma.decisionSlot.upsert({ where: { slot: 'discover-check' }, create: { slot: 'discover-check', liveRevisionId: revision.id }, update: { liveRevisionId: revision.id } });
    await prisma.issueCase.deleteMany({ where: { key: { startsWith: 'pages.' } } });
    const key = `pages.model_stopped_in_use.${connectionId}`;
    expect(await issueDetail(key)).toMatchObject({ state: 'new', draft: null });
    expect(await moveIssue(key, 'fixed')).toBe(false);
    await prisma.decisionRevision.delete({ where: { id: revision.id } });
  });

  it('says why pages are waiting, only while the engine still says so and pages still wait', async () => {
    await job('waiting', 'queued');
    await prismaDecisionStore.noteSpendBlocked('discover-check', 'spending_limit_required', ago(0.1));
    expect(await issueDetail('pages.month_empty')).toMatchObject({ pages: 1, people: 1, effect: 'stopped', draft: null, fix: { kind: 'decisions' } });
    expect(await moveIssue('pages.month_empty', 'fixed')).toBe(false);
    await prismaDecisionStore.noteSpendBlocked('discover-check', 'spending_limit_reached', ago(0.1));
    expect(await issueDetail('pages.month_used')).toMatchObject({ pages: 1 });
    expect(await issueDetail('pages.month_empty')).toBeNull();
    // A note the engine stopped writing, and a page that no longer waits
    await prismaDecisionStore.noteSpendBlocked('discover-check', 'spending_limit_reached', ago(2));
    expect(await issueDetail('pages.month_used')).toBeNull();
    await prismaDecisionStore.noteSpendBlocked('discover-check', 'spending_limit_reached', ago(0.1));
    await prisma.discoverCollection.update({ where: { id: collectionId }, data: { state: 'private' } });
    expect(await issueDetail('pages.month_used')).toBeNull();
    await prisma.appSetting.deleteMany({ where: { key: 'decision-blocked:discover-check' } });
  });

  it('has its own words for every cause the voice log names', () => {
    const said = (code: string) => issueWords({ source: 'voice', code, people: null }).cause;
    for (const code of VOICE_CAUSES) expect({ code, cause: said(code) }).not.toEqual({ code, cause: said('unavailable') });
  });

  it('drops a try the check got over, and one the monthly amount held back', async () => {
    const got = await job('got-over', 'done');
    await log({ jobId: got.id, errorCode: 'provider_http_429', reasonCode: 'provider_http_429' });
    await log({ errorCode: null, reasonCode: 'spending_limit_reached' });
    const keys = (await listIssues('new')).issues.map((issue) => issue.key);
    expect(keys).not.toContain('pages.busy');
    expect(keys.filter((key) => key === 'pages.other')).toHaveLength(1);
    expect((await issueDetail('pages.other'))?.fix).toBeNull();
    await prisma.decisionLog.deleteMany({ where: { jobId: got.id } });
  });
});
