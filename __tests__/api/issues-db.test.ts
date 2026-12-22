/**
 * The Issues page against a real database: each source's records group into one card for each cause, nothing a person typed becomes a
 * cause, names are given for limit issues only, and a fixed issue that happens again is New again.
 */
import { prisma } from '@/lib/db';
import { issueDetail, listIssues, moveIssue } from '@/lib/issues';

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
    await prisma.$executeRaw`DELETE FROM "limit_stops" WHERE "person_id" = ${ownerId}`;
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
});
