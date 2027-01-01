/**
 * Cold storage for a Brick's computer against a real database, with the PRETEND provider and an in-memory bucket: what only the database can show.
 * A computer idle for the Limit's days is packed away: the copy is stored, restored on a throwaway computer and checked BEFORE the computer is
 * deleted, and the deletion is confirmed. A job that arrives, a Brick that is deleted, a proof that fails or a provider that still lists the computer
 * all keep the computer. A return restores the newest proved copy, falls back to the one before it (and says so), and leaves the Brick cold when no
 * copy restores. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/computer-cold-db.test.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';

jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => null) }));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn(), captureException: jest.fn(), addBreadcrumb: jest.fn(), withScope: jest.fn() }));
// The books' write path, wrapped so a test can make it refuse one kind of line
const actualRecord = jest.requireActual('@/lib/meter').recordMeterEvent;
jest.mock('@/lib/meter', () => {
  const actual = jest.requireActual('@/lib/meter');
  return { ...actual, recordMeterEvent: jest.fn(actual.recordMeterEvent) };
});

import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import { memoryStore } from '../helpers/archive-store';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';
import { createBrick } from '@/lib/brick-create';
import { COLD_RUN_MAX_MS } from '@/lib/computer-values';
import { saveServerLimits } from '@/lib/bot-limits';
import * as meter from '@/lib/meter';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { bringBackFromCold, coldReturnProven, consumePendingProof, settlePendingProofs, deleteColdCopies, coldStatus, coldStep, heartbeat, isWayFailure, packAway, restoreDrill, STUCK_MS } from '@/lib/computer-cold';
import { readOutsideManifest } from '@/lib/computer-outside';
import { computerView, giveComputer, startJob, sweepComputers } from '@/lib/computer';
import { finishOutside, purgeBrick } from '@/lib/brick-purge';
import { deleteBrick, undoBrickDelete } from '@/lib/brick-delete';
import { listDeletedBricks } from '@/lib/brick-default';
import { computerReadiness } from '@/lib/computer-readiness';
import { CopyOutcomeUnknown } from '@/lib/agent37/saved-copies';
import { archiveById, archiveObjectGone, setObjectProbeLimitForTests, coldHoldKey, coldProofPendingKey, deleteAllArchives, heldArchiveIds, releaseHeld, markVerified, removeBrickObjects, mintDownloadToken, pruneArchives, removeStrayCopies, setArchiveStoreForTests, setStrayPassForTests, setWriteLimitForTests, storageDeletionsWaiting, storeArchive, STORAGE_DELETION_ALERT_MS, STRAY_CURSOR_KEY, verifiedArchives } from '@/lib/computer-archives';
import { GET as download } from '@/app/api/computer/archives/[id]/download/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const NOW = new Date('2026-11-15T12:00:00Z');
const people: string[] = [];
let made = 0;
let provider: FakeComputerProvider;
const env = { provider: process.env.COMPUTER_PROVIDER, url: process.env.ADMIN_API_URL, publicUrl: process.env.NEXT_PUBLIC_API_URL };

let bucket: ReturnType<typeof memoryStore>;

async function idleBrick(daysIdle = 20) {
  const unique = `cold-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name: 'Cold' } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: 'Cold Brick' });
  await giveComputer(brick.id, user.id, NOW);
  const ref = `fake-${brick.id}`;
  await prisma.brickComputer.update({
    where: { botId: brick.id },
    data: { machine: 'resting', provider: 'fake', providerRef: ref, madeAt: new Date(NOW.getTime() - 60 * DAY), lastWorkedAt: new Date(NOW.getTime() - daysIdle * DAY) },
  });
  return { personId: user.id, botId: brick.id, ref };
}

/** The first proof: a computer has come back from cold storage on its newest copy, which opens idle packing. */
async function provenReturn() {
  await prisma.appSetting.upsert({ where: { key: 'cold-first-proof' }, create: { key: 'cold-first-proof', value: { at: NOW.toISOString(), botId: 'test', returnedAt: NOW.toISOString() } }, update: {} });
}

const row = (botId: string) => prisma.brickComputer.findUniqueOrThrow({ where: { botId } });
const names = () => provider.calls.map((call) => (call.ref ? `${call.name}:${call.ref}` : call.name));
const bearer = (id: string, ref: string) => ({ authorization: `Bearer ${mintDownloadToken(id, ref)}` });
const fetchCopy = (id: string, headers: Record<string, string>) => download(new NextRequest(`http://orbit.test/api/computer/archives/${id}/download`, { headers }), { params: Promise.resolve({ id }) });

run('cold storage for a Brick’s computer, in a real database', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
    // The restore keys are signed with a key made from it
    process.env.ENCRYPTION_KEY ||= 'ab'.repeat(32);
    process.env.ADMIN_API_URL = 'https://orbit.test';
    delete process.env.NEXT_PUBLIC_API_URL;
  });
  beforeEach(async () => {
    await prisma.computerJob.deleteMany({ where: { personId: { in: people } } });
    await prisma.computerArchive.deleteMany({});
    await prisma.computerColdRun.deleteMany({});
    await prisma.brickComputer.deleteMany({});
    await prisma.meterEvent.deleteMany({});
    await prisma.meterReservation.deleteMany({});
    await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits', 'computer-wind-down', 'cold-first-proof'] } } });
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
    bucket = memoryStore();
    setArchiveStoreForTests(bucket.store);
    provider = new FakeComputerProvider();
    provider.homeArchive = Buffer.from('the home folder as a tar.gz');
    setComputerProviderForTests(provider);
    // Idle packing opens once a computer has come back from cold storage (the first proof); the tests of that rule take it away
    await provenReturn();
  });
  afterAll(async () => {
    await prisma.computerArchive.deleteMany({});
    await prisma.computerColdRun.deleteMany({});
    await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits', 'computer-wind-down', 'cold-first-proof'] } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    setComputerProviderForTests(null);
    setArchiveStoreForTests(null);
    process.env.COMPUTER_PROVIDER = env.provider;
    if (env.url === undefined) delete process.env.ADMIN_API_URL;
    else process.env.ADMIN_API_URL = env.url;
    if (env.publicUrl !== undefined) process.env.NEXT_PUBLIC_API_URL = env.publicUrl;
    await prisma.$disconnect();
  });

  describe('packing away', () => {
    it('proves the copy on a throwaway computer BEFORE the computer is deleted, then confirms the deletion', async () => {
      const brick = await idleBrick();
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      const calls = names();
      const restored = calls.findIndex((call) => call.startsWith('restoreInto:scratch-'));
      const removed = calls.indexOf(`remove:${brick.ref}`);
      expect(restored).toBeGreaterThan(calls.indexOf(`streamFiles:${brick.ref}`));
      expect(removed).toBeGreaterThan(restored);
      expect(calls.indexOf(`confirmRemoved:${brick.ref}`)).toBeGreaterThan(removed);
      // The throwaway computer is removed too, and billing for both is confirmed stopped
      expect(calls).toContain('remove:scratch-1');
      expect(calls).toContain('confirmRemoved:scratch-1');
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null, packClaimedAt: null, packFailures: 0 });
      expect((await row(brick.botId)).packedAt).not.toBeNull();
      const [copy] = await verifiedArchives(brick.botId);
      expect(copy).toMatchObject({ generation: 1, state: 'verified', bytes: bucket.objects.get(copy.objectKey)!.length });
      expect(copy.proofMs).toBe(provider.restoreMs);
      // What the scratch computer was asked: this copy, a key for this copy and this computer, the sha the bytes must have
      expect(provider.restored[0].source).toMatchObject({ sha256: copy.sha256, url: `https://orbit.test/api/computer/archives/${copy.id}/download` });
      // The old plain copy is replaced by the cold ones, and the books say what is kept
      expect(provider.calls.some((call) => call.name === 'deleteSavedCopy')).toBe(true);
      const kept = await prisma.meterEvent.findFirst({ where: { kind: 'stored_bytes', botId: brick.botId }, orderBy: { recordedAt: 'desc' } });
      expect(Number(kept?.quantity)).toBe(copy.bytes);
      // The awake time it took (the computer's own and the throwaway one) is written down and costs the computer pool
      expect(await prisma.computerColdRun.count({ where: { botId: brick.botId, kind: 'pack', scratch: false } })).toBe(1);
      expect(await prisma.computerColdRun.count({ where: { botId: brick.botId, kind: 'pack', scratch: true } })).toBe(1);
      expect(await prisma.meterEvent.count({ where: { kind: 'computer_time', botId: brick.botId, jobId: null } })).toBe(2);
    });

    it('leaves a computer alone until it has been idle for the Limit’s days, and follows a changed Limit', async () => {
      const brick = await idleBrick(5);
      expect((await coldStep(provider, NOW)).packed).toBe(0);
      expect((await row(brick.botId)).machine).toBe('resting');
      await saveServerLimits({ bricks: { coldStorageDays: 3 } }, 'admin');
      expect((await coldStep(provider, NOW)).packed).toBe(1);
      expect((await row(brick.botId)).machine).toBe('cold');
    });

    it('never packs a computer a job holds or has queued, nor one used inside the idle days', async () => {
      const busy = await idleBrick();
      await prisma.computerJob.create({ data: { botId: busy.botId, personId: busy.personId, title: 'waiting', status: 'queued' } });
      const recent = await idleBrick();
      await prisma.computerJob.create({ data: { botId: recent.botId, personId: recent.personId, title: 'yesterday', status: 'done', startedAt: new Date(NOW.getTime() - 2 * DAY), endedAt: new Date(NOW.getTime() - 2 * DAY + 60_000) } });
      expect((await coldStep(provider, NOW)).packed).toBe(0);
      expect((await row(busy.botId)).machine).toBe('resting');
      expect((await row(recent.botId)).machine).toBe('resting');
    });

    it('a PAUSED job is not use: it holds nothing, so its computer is packed away (and the job comes back through the line when resumed); CONTROL: a job waiting in line still keeps it', async () => {
      const paused = await idleBrick();
      await prisma.computerJob.create({ data: { botId: paused.botId, personId: paused.personId, title: 'paused for weeks', status: 'queued', queuedFor: 'paused', pausedWhy: 'person', pausedAt: new Date(NOW.getTime() - 20 * DAY), createdAt: new Date(NOW.getTime() - 30 * DAY), pauses: 1 } });
      const waiting = await idleBrick();
      await prisma.computerJob.create({ data: { botId: waiting.botId, personId: waiting.personId, title: 'in line', status: 'queued', queuedFor: 'turn', createdAt: new Date(NOW.getTime() - 30 * DAY) } });
      expect((await coldStep(provider, NOW)).packed).toBe(1);
      expect((await row(paused.botId)).machine).toBe('cold');
      expect((await row(waiting.botId)).machine).toBe('resting');
    });

    it('packs only a few computers a sweep, so a first run is never one burst of spending', async () => {
      for (let i = 0; i < 4; i++) await idleBrick();
      expect((await coldStep(provider, NOW)).packed).toBe(2);
      expect(await prisma.brickComputer.count({ where: { machine: 'cold' } })).toBe(2);
    });

    it('keeps the computer when the proof fails: nothing is deleted, the bad copy is thrown away, and it is not tried again at once', async () => {
      const brick = await idleBrick();
      provider.restoreResults = [{ ok: false, reason: 'compare_failed', ms: 10 }];
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(names()).not.toContain(`remove:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', providerRef: brick.ref, packStage: null, packFailures: 1 });
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
      // The scratch computer was removed even though the proof failed
      expect(names()).toContain('remove:scratch-1');
      provider.calls.length = 0;
      expect((await coldStep(provider, NOW)).packed).toBe(0);
      expect(provider.calls.some((call) => call.name === 'prepack')).toBe(false);
      // After the wait it is tried again, and this time it passes
      expect((await coldStep(provider, new Date(Date.now() + 2 * 60 * 60_000))).packed).toBe(1);
    });

    it('a proof that could not reach the copy (refused at the edge) keeps the computer, throws the copy away as unproved, and reports the way it failed with the status, the place and Cloudflare\'s code', async () => {
      const brick = await idleBrick();
      provider.restoreResults = [{ ok: false, reason: 'http_403', phase: 'peek', note: 'cf_1010', ms: 10 }];
      (Sentry.captureMessage as jest.Mock).mockClear();
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(names()).not.toContain(`remove:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', providerRef: brick.ref, packFailures: 1 });
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'A computer could not be packed away',
        expect.objectContaining({ tags: expect.objectContaining({ area: 'computer', step: 'archive_download', reason: 'http_403' }), extra: expect.objectContaining({ botId: brick.botId, reason: 'http_403', phase: 'peek', note: 'cf_1010' }) }),
      );
      // Nothing of an answer, an address or a key is in what was sent
      const sent = JSON.stringify((Sentry.captureMessage as jest.Mock).mock.calls.filter((call) => String(call[0]).includes('packed away')));
      expect(sent).not.toMatch(/https?:|Bearer|token/i);
    });

    it('a proof that failed on the copy itself is reported as a copy problem, not a way problem', async () => {
      const brick = await idleBrick();
      provider.restoreResults = [{ ok: false, reason: 'differs_3', phase: 'compare', ms: 10 }];
      (Sentry.captureMessage as jest.Mock).mockClear();
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(Sentry.captureMessage).toHaveBeenCalledWith('A computer could not be packed away', expect.objectContaining({ tags: expect.objectContaining({ step: 'cold_restore_proof', reason: 'differs_3' }) }));
    });

    it('more idle computers in a long backoff than one page holds do not hide an eligible one behind them: the sweep goes on to the next page', async () => {
      const now = new Date();
      const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3600 * 1000);
      const stuck: string[] = [];
      // 32 idle computers (one page is 30) that keep failing: tried five hours ago, a day of backoff left
      for (let i = 0; i < 32; i++) {
        const brick = await idleBrick();
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packFailures: 7, packTriedAt: hoursAgo(5) } });
        stuck.push(brick.botId);
      }
      const ready = await idleBrick();
      await prisma.brickComputer.update({ where: { botId: ready.botId }, data: { packFailures: 1, packTriedAt: hoursAgo(2) } });
      await coldStep(provider, now);
      expect(await row(ready.botId)).toMatchObject({ machine: 'cold' });
      expect(await prisma.brickComputer.count({ where: { botId: { in: stuck }, machine: 'cold' } })).toBe(0);
    }, 120_000);

    describe('the first proof: idle computers wait until one has really come back from cold storage', () => {
      const unprove = () => prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });

      it('packs no idle computer before a first return', async () => {
        await unprove();
        expect(await coldReturnProven()).toBe(false);
        const brick = await idleBrick();
        expect((await coldStep(provider, NOW)).packed).toBe(0);
        expect(provider.calls.some((call) => call.name === 'prepack')).toBe(false);
        expect(await row(brick.botId)).toMatchObject({ machine: 'resting', providerRef: brick.ref });
      });

      it('the documented way to reopen idle packing (docs/RELEASE-0.5.0-MIGRATIONS.md, after a rollback to 0.5.7) works as written, in any session time zone: the proof is written for the Brick named, only for a return the sweep would settle, the database guard lets idle computers move to packing, and a proof that already counts is never replaced', async () => {
        const doc = readFileSync(join(process.cwd(), 'docs/RELEASE-0.5.0-MIGRATIONS.md'), 'utf8');
        const block = doc.slice(doc.indexOf('<!-- reopen-idle-packing:start -->'), doc.indexOf('<!-- reopen-idle-packing:end -->'));
        const sql = block.match(/```sql\n([\s\S]*?)\n```/)?.[1];
        expect(sql).toContain("'<bot id>'");
        // Run the way an operator's session may be set: not in UTC
        const reopen = (botId: string, zone = 'Asia/Kolkata') =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
            return tx.$executeRawUnsafe(sql!.replace('<bot id>', botId));
          });
        await unprove();
        const returned = await idleBrick();
        const other = await idleBrick();
        const back = new Date(Date.now() - 3_600_000);
        const worked = new Date(Date.now() - 1_800_000);
        // Guard closed: the move to packing answers 0 rows, as for the 0.5.7 packer
        const pack = (botId: string) => prisma.$executeRaw`UPDATE brick_computers SET machine = 'packing' WHERE bot_id = ${botId} AND machine = 'resting'`;
        expect(await pack(other.botId)).toBe(0);
        // Nothing is written for a return the sweep would not settle: none at all, one on an older copy, one the computer has not worked after, one of a computer that is not ready
        for (const data of [{ returnedAt: null }, { returnedAt: back, olderCopyUsed: true, lastWorkedAt: worked }, { returnedAt: back, olderCopyUsed: false, lastWorkedAt: new Date(back.getTime() - 60_000) }, { returnedAt: back, olderCopyUsed: false, lastWorkedAt: null }, { returnedAt: back, olderCopyUsed: false, lastWorkedAt: worked, machine: 'cold' as const }]) {
          await prisma.brickComputer.update({ where: { botId: returned.botId }, data });
          await reopen(returned.botId);
          expect(await coldReturnProven()).toBe(false);
        }
        // The one that came back, ready: one row, with its own return moment (not shifted by the session's zone), read the same way by the code and by the database
        await prisma.brickComputer.update({ where: { botId: returned.botId }, data: { returnedAt: back, olderCopyUsed: false, lastWorkedAt: worked, machine: 'resting' } });
        await reopen(returned.botId);
        expect(await coldReturnProven()).toBe(true);
        expect((await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT cold_first_return_proved() AS ok`)[0].ok).toBe(true);
        const written = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'cold-first-proof' } });
        expect(written.value).toMatchObject({ botId: returned.botId, returnedAt: back.toISOString() });
        expect(new Date((written.value as { at: string }).at).getTime()).toBeGreaterThan(Date.now() - 60_000);
        expect(new Date((written.value as { at: string }).at).getTime()).toBeLessThanOrEqual(Date.now());
        expect(await pack(other.botId)).toBe(1);
        // A second run for another Brick does not replace a proof that counts
        await prisma.brickComputer.update({ where: { botId: other.botId }, data: { returnedAt: new Date(Date.now() - 7_200_000), olderCopyUsed: false, lastWorkedAt: new Date(), machine: 'resting' } });
        await reopen(other.botId, 'America/New_York');
        expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'cold-first-proof' } })).value).toMatchObject({ botId: returned.botId });
        // A row that has no moment (a leftover) is fixed by it
        await prisma.appSetting.update({ where: { key: 'cold-first-proof' }, data: { value: { at: 'x', botId: 'old' } } });
        expect(await coldReturnProven()).toBe(false);
        await reopen(returned.botId, 'America/New_York');
        expect(await coldReturnProven()).toBe(true);
        expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'cold-first-proof' } })).value).toMatchObject({ returnedAt: back.toISOString() });
      });

      it('packs a deleted Brick\'s computer all the same, but only ONE computer is packed or cold until the first return has worked: the next sweeps leave the others alone', async () => {
        await unprove();
        const first = await idleBrick(0);
        const second = await idleBrick(0);
        const idle = await idleBrick();
        const now = new Date();
        for (const brick of [first, second]) await deleteBrick(brick.botId, brick.personId, now);
        expect((await coldStep(provider, now)).packed).toBe(1);
        expect(await prisma.brickComputer.count({ where: { machine: 'cold' } })).toBe(1);
        // Cold and not yet back: no other computer is packed, however many sweeps run
        expect((await coldStep(provider, now)).packed).toBe(0);
        expect((await coldStep(provider, now)).packed).toBe(0);
        expect(await prisma.brickComputer.count({ where: { machine: 'cold' } })).toBe(1);
        expect(await row(idle.botId)).toMatchObject({ machine: 'resting' });
      });

      it('holds across servers: two packs started at the same moment still pack only one computer before the first return', async () => {
        await unprove();
        const first = await idleBrick(0);
        const second = await idleBrick(0);
        const now = new Date();
        for (const brick of [first, second]) await deleteBrick(brick.botId, brick.personId, now);
        const results = await Promise.all([packAway(first.botId, provider, now), packAway(second.botId, provider, now)]);
        expect(results.filter((result) => result === 'packed')).toHaveLength(1);
        expect(results.filter((result) => result === 'skipped')).toHaveLength(1);
        expect(await prisma.brickComputer.count({ where: { machine: { in: ['cold', 'packing'] } } })).toBe(1);
      });

      it('a deleted Brick\'s computer that is still in its longer backoff does not hide an eligible one behind it: the one place before the first return goes to the one that can be tried', async () => {
        await unprove();
        const stuck = await idleBrick(0);
        const ready = await idleBrick(0);
        const now = new Date();
        for (const brick of [stuck, ready]) await deleteBrick(brick.botId, brick.personId, now);
        const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3600 * 1000);
        // Five failures, tried four hours ago: its backoff (longer than that) is not over, yet it passes the first 30-minute cutoff and is the OLDER try, so it comes first
        await prisma.brickComputer.update({ where: { botId: stuck.botId }, data: { packFailures: 5, packTriedAt: hoursAgo(4) } });
        // One failure, tried two hours ago: eligible
        await prisma.brickComputer.update({ where: { botId: ready.botId }, data: { packFailures: 1, packTriedAt: hoursAgo(2) } });
        expect((await coldStep(provider, now)).packed).toBe(1);
        expect(await row(ready.botId)).toMatchObject({ machine: 'cold' });
        expect(await row(stuck.botId)).toMatchObject({ machine: expect.not.stringMatching(/^cold$/), packFailures: 5 });
      });

      it('more computers in a long backoff than one page holds do not hide an eligible deleted Brick behind them: the sweep goes on to the next page', async () => {
        await unprove();
        const now = new Date();
        const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3600 * 1000);
        const stuck: string[] = [];
        // 32 computers (one page before the first return is 25) that keep failing: tried five hours ago, a day of backoff left
        for (let i = 0; i < 32; i++) {
          const brick = await idleBrick(0);
          await deleteBrick(brick.botId, brick.personId, now);
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packFailures: 7, packTriedAt: hoursAgo(5) } });
          stuck.push(brick.botId);
        }
        const ready = await idleBrick(0);
        await deleteBrick(ready.botId, ready.personId, now);
        await prisma.brickComputer.update({ where: { botId: ready.botId }, data: { packFailures: 1, packTriedAt: hoursAgo(2) } });
        expect((await coldStep(provider, now)).packed).toBe(1);
        expect(await row(ready.botId)).toMatchObject({ machine: 'cold' });
        expect(await prisma.brickComputer.count({ where: { botId: { in: stuck }, machine: 'cold' } })).toBe(0);
      }, 120_000);

      it('a return that had to use the older copy does not open it, and the proof is written once a return on the newest copy has made the computer ready', async () => {
        await unprove();
        const brick = await idleBrick();
        const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
        await markVerified(older.id, 5);
        const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
        await markVerified(newer.id, 5);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
        // The newest copy is damaged: the older one is used, which proves nothing about the newest
        provider.restoreResults = [{ ok: false, reason: 'sha_mismatch', ms: 1 }];
        expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
        expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: true });
        expect(await coldReturnProven()).toBe(false);
        // A return on the newest copy that never made the computer ready writes nothing either (the return ended before the ready mark)
        const stuck = await idleBrick();
        const copy = await storeArchive(stuck.botId, new Response('copy').body as ReadableStream<Uint8Array>);
        await markVerified(copy.id, 5);
        await prisma.brickComputer.update({ where: { botId: stuck.botId }, data: { machine: 'cold', providerRef: null } });
        provider.restoreResults = [{ ok: false, reason: 'unreachable', phase: 'peek', ms: 1 }];
        await startJob({ botId: stuck.botId, personId: stuck.personId, title: 'Wake up' }, NOW);
        expect(await coldReturnProven()).toBe(false);
        // A return on the newest copy that works
        const good = await idleBrick();
        const fine = await storeArchive(good.botId, new Response('fine').body as ReadableStream<Uint8Array>);
        await markVerified(fine.id, 5);
        await prisma.brickComputer.update({ where: { botId: good.botId }, data: { machine: 'cold', providerRef: null } });
        provider.restoreResults = [];
        expect((await startJob({ botId: good.botId, personId: good.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
        expect(await row(good.botId)).toMatchObject({ machine: 'working', olderCopyUsed: false });
        expect(await coldReturnProven()).toBe(true);
      });

      it('a start whose own clock is older than the return it makes ready still dates the computer\'s work after that return, so the sweep can settle the proof of a return it did not consume', async () => {
        await unprove();
        const brick = await idleBrick();
        const copy = await storeArchive(brick.botId, new Response('copy').body as ReadableStream<Uint8Array>);
        await markVerified(copy.id, 5);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
        // The start began an hour ago (a wake that was taken over and finished late): its `now` is before the moment the return stamped
        const early = new Date(Date.now() - 3600 * 1000);
        expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, early)).ok).toBe(true);
        const after = await row(brick.botId);
        expect(after.returnedAt).not.toBeNull();
        expect(after).toMatchObject({ machine: 'working' });
        expect(after.lastWorkedAt!.getTime()).toBeGreaterThanOrEqual(after.returnedAt!.getTime());
        // A return that no start consumed (a worker that does not write the proof made the computer ready): the sweep writes it, which it does only for work dated at or after the return
        await unprove();
        const value = { at: after.returnedAt!.toISOString(), archive: copy.id, returnedAt: after.returnedAt!.toISOString() };
        await prisma.appSetting.upsert({ where: { key: coldProofPendingKey(brick.botId) }, create: { key: coldProofPendingKey(brick.botId), value }, update: { value } });
        expect(await settlePendingProofs()).toBeGreaterThanOrEqual(1);
        expect(await coldReturnProven()).toBe(true);
      });

      it('opens by itself once a computer has come back on its newest copy: idle computers are packed, a few a sweep as before', async () => {
        await unprove();
        const test = await idleBrick(0);
        const waiting = await idleBrick(0);
        const now = new Date();
        await deleteBrick(test.botId, test.personId, now);
        expect((await coldStep(provider, now)).packed).toBe(1);
        // A second deleted Brick waits while the first is cold
        await deleteBrick(waiting.botId, waiting.personId, now);
        expect((await coldStep(provider, now)).packed).toBe(0);
        // Undo, and a job brings it back from the copy: the first return, for real
        await undoBrickDelete(test.botId, test.personId, now);
        const started = await startJob({ botId: test.botId, personId: test.personId, title: 'Wake up' }, now);
        expect(started.ok).toBe(true);
        expect(await row(test.botId)).toMatchObject({ olderCopyUsed: false });
        expect((await row(test.botId)).returnedAt).not.toBeNull();
        expect(await coldReturnProven()).toBe(true);
        for (let i = 0; i < 3; i++) await idleBrick();
        // The waiting deleted Brick goes first, then idle ones, a few a sweep as before
        expect((await coldStep(provider, now)).packed).toBe(2);
        expect(await row(waiting.botId)).toMatchObject({ machine: 'cold' });
      });
    });

    it('a give-up takes the computer\'s row, so it waits for a take-over leader\'s stop that holds it longer than Prisma\'s own 5 s, and still gives the computer back', async () => {
      const brick = await idleBrick();
      let release: () => void = () => undefined;
      let holder: Promise<void> = Promise.resolve();
      const restore = jest.spyOn(provider, 'restoreInto').mockImplementationOnce(async () => {
        // While the proof runs, another connection takes the row and holds it for 7 s
        let locked: () => void = () => undefined;
        const taken = new Promise<void>((resolve) => (locked = resolve));
        holder = prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1 AS one FROM "brick_computers" WHERE "bot_id" = ${brick.botId} FOR UPDATE`;
            locked();
            await new Promise<void>((resolve) => (release = resolve));
          },
          { timeout: 60_000 },
        );
        await taken;
        setTimeout(() => release(), 7_000);
        return { ok: false, reason: 'compare_failed', ms: 10 };
      });
      const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
        expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', providerRef: brick.ref, packStage: null, packFailures: 1 });
        // Not by a second try after a first one gave up with a transaction timeout
        expect(errors.mock.calls.map((call) => String(call.join(' '))).filter((line) => /Transaction API error|expired transaction/.test(line))).toEqual([]);
      } finally {
        errors.mockRestore();
        restore.mockRestore();
        release();
        await holder;
      }
    }, 60_000);

    it('a proof that ran so long its claim was taken over cannot fail the copy another run has proved since: the proved copy and the removal stay', async () => {
      const brick = await idleBrick();
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async () => {
        void original;
        // Meanwhile the other run proved the same copy and moved the row on to the removal
        const archive = (await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } }));
        await markVerified(archive.id, 5);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packStage: 'removing' } });
        return { ok: false, reason: 'late_failure', ms: 10 };
      };
      expect(await packAway(brick.botId, provider, NOW)).toBe('busy');
      const archive = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } });
      expect(archive.state).toBe('verified');
      expect(bucket.objects.size).toBeGreaterThan(0);
      expect(await row(brick.botId)).toMatchObject({ machine: 'packing', packStage: 'removing' });
    });

    it('says it is alive while a copy is being proved, so a slow proof is not taken for a stopped server', async () => {
      const brick = await idleBrick();
      const before = heartbeat.ms;
      heartbeat.ms = 25;
      try {
        const original = provider.restoreInto.bind(provider);
        let claimedAtStart: Date | null = null;
        let claimedAtEnd: Date | null = null;
        provider.restoreInto = async (ref, source) => {
          claimedAtStart = (await row(brick.botId)).packClaimedAt;
          await new Promise((resolve) => setTimeout(resolve, 200));
          claimedAtEnd = (await row(brick.botId)).packClaimedAt;
          return original(ref, source);
        };
        expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
        expect(claimedAtStart).not.toBeNull();
        expect((claimedAtEnd as unknown as Date).getTime()).toBeGreaterThan((claimedAtStart as unknown as Date).getTime());
      } finally {
        heartbeat.ms = before;
      }
    });

    it('another server’s clean-up leaves a copy alone while its pack-away is still alive, however old the copy is, and removes it once the pack-away stopped', async () => {
      const brick = await idleBrick();
      const old = new Date(NOW.getTime() - 3 * 3_600_000);
      const key = `computer-archives/${brick.botId}/1-test`;
      bucket.objects.set(key, Buffer.from('half written'));
      await prisma.computerArchive.create({ data: { botId: brick.botId, generation: 1, state: 'staging', objectKey: key, createdAt: old } });
      // A pack-away that has been copying for hours but said it was alive a minute ago
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'packing', packStage: 'claimed', packClaimedAt: new Date(NOW.getTime() - 60_000) } });
      expect(await pruneArchives(brick.botId, null, NOW)).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
      expect(bucket.objects.has(key)).toBe(true);
      // The same pack-away silent for longer than a server may be: the half written copy is left behind and goes
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimedAt: new Date(NOW.getTime() - STUCK_MS - 60_000) } });
      expect(await pruneArchives(brick.botId, null, NOW)).toBe(1);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a run whose claim was taken over during its proof changes nothing of the run that took over: the copy is not failed, the computer is not stopped', async () => {
      const brick = await idleBrick();
      provider.restoreInto = async () => {
        // Recovery took the claim over (a new id) while this run was still proving, and this run's proof then fails
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimId: 'taken-over', packClaimedAt: new Date() } });
        // Only what this run does from here on is looked at (the computer was put to sleep for the proof before it)
        provider.calls.length = 0;
        return { ok: false, reason: 'late_failure', ms: 10 };
      };
      expect(await packAway(brick.botId, provider, NOW)).toBe('busy');
      expect(await row(brick.botId)).toMatchObject({ machine: 'packing', packStage: 'stored', packClaimId: 'taken-over', packFailures: 0 });
      expect((await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } })).state).toBe('stored');
      expect(names().filter((call) => call.startsWith('stop:'))).toEqual([]);
    });

    it('CodeRabbit on #1040: a run that lost its claim between moving its step to `stored` and recording its stop records no stop and sends none', async () => {
      const brick = await idleBrick();
      const real = prisma.brickComputer.updateMany.bind(prisma.brickComputer);
      jest.spyOn(prisma.brickComputer, 'updateMany').mockImplementation((async (args: { data?: { packStage?: string } }) => {
        const done = await real(args as never);
        // Recovery takes the claim over right after the step moved to `stored`, before this run records its stop
        if (args.data?.packStage === 'stored') await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimId: 'taken-over', packClaimedAt: new Date() } });
        return done;
      }) as never);
      const result = await packAway(brick.botId, provider, NOW);
      jest.restoreAllMocks();
      expect(result).toBe('busy');
      expect(names().filter((call) => call.startsWith('stop:'))).toEqual([]);
      expect(await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT COUNT(*) AS n FROM "computer_power_ops" WHERE "bot_id" = ${brick.botId}`).toEqual([{ n: BigInt(0) }]);
    });

    it('a pack-away stopped between marking its copy verified and moving its step on goes on from the proved copy: no new copy and no second proof', async () => {
      const brick = await idleBrick();
      // The server stopped after the proof passed and the copy was marked verified, before the step moved from "stored" to "verified"
      const archive = await storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>);
      await markVerified(archive.id, 10);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'packing', packStage: 'stored', packArchiveId: archive.id, packClaimId: 'stopped-run', packClaimedAt: new Date(NOW.getTime() - STUCK_MS - 60_000) } });
      provider.calls.length = 0;
      const out = await coldStep(provider, NOW);
      expect(out.resumed).toBe(1);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null, packFailures: 0 });
      // No new copy was streamed and no proof of this pack-away ran (the weekly drill the same sweep may run is a different kind of run)
      expect(names().filter((call) => call.startsWith('streamFiles'))).toEqual([]);
      expect(await prisma.computerColdRun.count({ where: { botId: brick.botId, kind: 'pack' } })).toBe(0);
      expect((await prisma.computerArchive.findUniqueOrThrow({ where: { id: archive.id } })).state).toBe('verified');
    });

    it('a pack-away whose computer is already being removed finishes when a job arrives: the Brick goes cold and the job brings it back from the copy', async () => {
      const brick = await idleBrick();
      const removeComputer = provider.remove.bind(provider);
      let broken = true;
      provider.remove = async (ref) => {
        if (broken && ref === brick.ref) throw new Error('the provider did not answer');
        return removeComputer(ref);
      };
      // The removal stops half way: the row stays at "removing" for the sweep
      expect(await packAway(brick.botId, provider, NOW)).toBe('busy');
      expect(await row(brick.botId)).toMatchObject({ machine: 'packing', packStage: 'removing' });
      broken = false;
      // A job arrives, and the sweep resumes the pack-away later
      await prisma.computerJob.create({ data: { botId: brick.botId, personId: brick.personId, title: 'arrived', status: 'running', startedAt: NOW, stretchStarted: NOW } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimedAt: new Date(NOW.getTime() - STUCK_MS - 60_000) } });
      const out = await coldStep(provider, NOW);
      expect(out.resumed).toBe(1);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null });
    });

    it('a copy of a Brick purged while it was being written is not kept: no row and no object stay', async () => {
      const brick = await idleBrick();
      // The purge marker is written first, before the purge reads or deletes any copy
      await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
      await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow();
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
    });

    it('a write that fails before it takes up the stream (the Brick was purged) gives the stream up, so its connection is not held open', async () => {
      const brick = await idleBrick();
      await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
      let cancelled = false;
      const response = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined), cancel: () => { cancelled = true; } });
      await expect(storeArchive(brick.botId, response)).rejects.toThrow('deleted');
      expect(cancelled).toBe(true);
    });

    it('a write whose copy into place was given up on before it answered keeps a marked row: the purge is not done while that copy may still land, and then takes the row and whatever landed', async () => {
      const brick = await idleBrick();
      bucket.store.put = async () => {
        // The purge's marker is there, and the request is given up on: it is not known whether it will still finish at the bucket
        await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
        throw new CopyOutcomeUnknown();
      };
      await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow('no answer in time');
      const row = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } });
      expect(row.state).toBe('failed');
      // The copy lands at the bucket later, after the purge saw an empty prefix
      await deleteAllArchives(brick.botId, new Date());
      expect(bucket.objects.size).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
      bucket.objects.set(row.objectKey, Buffer.from('late'));
      // The clean-up sweep leaves it too, and a try soon after still finds the row
      await pruneArchives(brick.botId, null, new Date());
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
      // Long after (more than the hold), the row is taken with the object that landed meanwhile
      await deleteAllArchives(brick.botId, new Date(Date.now() + 5 * 3_600_000));
      expect(bucket.objects.size).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a copy that lands after its row was taken past the hold is found by listing: the purge is not done while it is young, and the sweep deletes it once no write can be running', async () => {
      const brick = await idleBrick();
      bucket.store.put = async () => {
        await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
        throw new CopyOutcomeUnknown();
      };
      await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow('no answer in time');
      const row = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } });
      // Past the hold the row is taken, and the bucket has nothing yet
      const past = new Date(Date.now() + 5 * 3_600_000);
      await deleteAllArchives(brick.botId, past);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(await removeBrickObjects(brick.botId, past)).toBe(0);
      // The copy finishes at the bucket after that: an object with no row
      bucket.objects.set(row.objectKey, Buffer.from('late'));
      bucket.written.set(row.objectKey, past);
      // Young: it may be a write still running, so it is left and the purge is not done
      expect(await removeBrickObjects(brick.botId, new Date(past.getTime() + 5 * 60_000))).toBe(1);
      expect(await removeStrayCopies(new Date(past.getTime() + 5 * 60_000))).toBe(0);
      expect(bucket.objects.size).toBe(1);
      // Once no write can be running it is deleted, by the purge or by the sweep
      expect(await removeStrayCopies(new Date(past.getTime() + 2 * 3_600_000))).toBe(1);
      expect(bucket.objects.size).toBe(0);
    });

    it('a copy that lands after the purge is done is reached by the sweep, however many objects the bucket holds before it', async () => {
      const brick = await idleBrick();
      bucket.store.put = async () => {
        await prisma.brickPurge.create({ data: { botId: brick.botId, provider: 'fake', providerRef: null, machinePending: false, copyPending: true } });
        throw new CopyOutcomeUnknown();
      };
      await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow('no answer in time');
      const row = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } });
      // Past the hold the purge finds nothing: it is done
      const past = new Date(Date.now() + 5 * 3_600_000);
      const outcome = await finishOutside(brick.botId, past);
      expect(outcome).toMatchObject({ done: true });
      expect(bucket.objects.size).toBe(0);
      // Then the copy lands, behind more objects than one pass of the sweep looks at
      for (const name of ['a', 'b', 'c', 'd', 'e']) bucket.objects.set(`computer-cold/0-${name}/other.txt`, Buffer.from(name));
      bucket.objects.set(row.objectKey, Buffer.from('late'));
      bucket.written.set(row.objectKey, past);
      const later = new Date(past.getTime() + 2 * 3_600_000);
      setStrayPassForTests(2);
      try {
        let passes = 0;
        while (bucket.objects.has(row.objectKey) && passes < 6) {
          await removeStrayCopies(later);
          passes++;
        }
        expect(bucket.objects.has(row.objectKey)).toBe(false);
        expect(passes).toBeGreaterThan(1);
      } finally {
        setStrayPassForTests(20_000);
        await prisma.appSetting.deleteMany({ where: { key: STRAY_CURSOR_KEY } });
      }
    });

    it('the sweep writes down how far it has looked, so a restart goes on from there; it moves the mark only once the page is dealt with', async () => {
      for (const name of ['a', 'b', 'c', 'd', 'e']) bucket.objects.set(`computer-cold/0-${name}/other.txt`, Buffer.from(name));
      const lastSeen = async () => ((await prisma.appSetting.findUnique({ where: { key: STRAY_CURSOR_KEY } }))?.value as { after: string | null } | null)?.after;
      // Where each pass began, as the bucket was asked
      const asked: Array<string | undefined> = [];
      const real = bucket.store.list;
      setArchiveStoreForTests({ ...bucket.store, list: async (prefix, max, startAfter) => { asked.push(startAfter); return real(prefix, max, startAfter); } });
      setStrayPassForTests(2);
      try {
        await removeStrayCopies(NOW);
        expect(await lastSeen()).toBe('computer-cold/0-b/other.txt');
        // Nothing of the first pass is kept in memory: the next one begins where the database says
        await removeStrayCopies(NOW);
        expect(asked).toEqual([undefined, 'computer-cold/0-b/other.txt']);
        expect(await lastSeen()).toBe('computer-cold/0-d/other.txt');
        // A pass whose page could not be dealt with (an object that has to go cannot be deleted) leaves the mark where it was
        bucket.objects.set('computer-cold/0-e/9.' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12) + '.ubc', Buffer.from('stray'));
        bucket.written.set('computer-cold/0-e/9.' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12) + '.ubc', new Date(NOW.getTime() - 2 * 3_600_000));
        setArchiveStoreForTests({ ...bucket.store, remove: async () => { throw new Error('the bucket is down'); } });
        await expect(removeStrayCopies(NOW)).rejects.toThrow('down');
        expect(await lastSeen()).toBe('computer-cold/0-d/other.txt');
        // Then it goes on, reaches the end of the bucket and the mark goes back to the top
        setArchiveStoreForTests(bucket.store);
        expect(await removeStrayCopies(NOW)).toBe(1);
        expect(await lastSeen()).toBe('computer-cold/0-e/other.txt');
        await removeStrayCopies(NOW);
        expect(await lastSeen()).toBeNull();
      } finally {
        setStrayPassForTests(20_000);
        setArchiveStoreForTests(bucket.store);
        await prisma.appSetting.deleteMany({ where: { key: STRAY_CURSOR_KEY } });
      }
    });

    it('the marker of a copy whose outcome is not known is tried again; if it cannot be written the row stays and the object is still found by listing', async () => {
      const brick = await idleBrick();
      bucket.store.put = async () => {
        throw new CopyOutcomeUnknown();
      };
      const body = () => Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>;
      // Two failed tries, the third writes it
      const flaky = jest.spyOn(prisma.computerArchive, 'updateMany').mockRejectedValueOnce(new Error('the database blinked') as never).mockRejectedValueOnce(new Error('the database blinked') as never);
      try {
        await expect(storeArchive(brick.botId, body())).rejects.toThrow('no answer in time');
      } finally {
        flaky.mockRestore();
      }
      expect((await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } })).state).toBe('failed');
      await prisma.computerArchive.deleteMany({ where: { botId: brick.botId } });
      // Never written: the row is left as it was, and is taken as abandoned after the time a write can last, with whatever landed
      const down = jest.spyOn(prisma.computerArchive, 'updateMany').mockRejectedValue(new Error('the database is down') as never);
      try {
        await expect(storeArchive(brick.botId, body())).rejects.toThrow('no answer in time');
      } finally {
        down.mockRestore();
      }
      const row = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } });
      expect(row.state).toBe('staging');
      bucket.objects.set(row.objectKey, Buffer.from('late'));
      await deleteAllArchives(brick.botId, new Date(Date.now() + 2 * 3_600_000));
      expect(bucket.objects.size).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a write whose row cannot be written gives the stream up too', async () => {
      const brick = await idleBrick();
      let cancelled = false;
      const response = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined), cancel: () => { cancelled = true; } });
      const spy = jest.spyOn(prisma.computerArchive, 'create').mockRejectedValueOnce(new Error('the database did not answer') as never);
      try {
        await expect(storeArchive(brick.botId, response)).rejects.toThrow('did not answer');
      } finally {
        spy.mockRestore();
      }
      expect(cancelled).toBe(true);
    });

    it('a copy that lands after the purge read its rows is deleted by the copy itself, and an object that cannot be deleted keeps a row so the clean-up finds it', async () => {
      const brick = await idleBrick();
      const put = bucket.store.put.bind(bucket.store);
      bucket.store.put = async (finalKey, stagingKey, stream) => {
        // The purge runs while the upload is out: marker first, then it deletes every row it can take. The copy's own row (still being written, its object
        // not landed yet) is the record that a writer is out: it is not taken, so the purge cannot call itself done
        await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
        await deleteAllArchives(brick.botId, new Date());
        expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'staging' } })).toBe(1);
        // The upload lands after the purge, and the bucket stops answering before the copy can take it back out
        const sealed = await put(finalKey, stagingKey, stream);
        failRemoval = true;
        return sealed;
      };
      const remove = bucket.store.remove.bind(bucket.store);
      let failRemoval = false;
      bucket.store.remove = async (keys) => {
        if (failRemoval) throw new Error('the bucket did not answer');
        return remove(keys);
      };
      await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow();
      // The object is still there, and so is a row that names it
      expect(bucket.objects.size).toBe(1);
      const left = await prisma.computerArchive.findMany({ where: { botId: brick.botId } });
      expect(left).toHaveLength(1);
      expect(left[0].state).toBe('superseded');
      // The next try (the Brick has no computer record, so the clean-up takes it) deletes the object and the row
      failRemoval = false;
      await deleteAllArchives(brick.botId);
      expect(bucket.objects.size).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('the purge deletes only the rows whose objects it deleted: a copy that began meanwhile keeps its row', async () => {
      const brick = await idleBrick();
      const first = await storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('one')])) as ReadableStream<Uint8Array>);
      const remove = bucket.store.remove.bind(bucket.store);
      bucket.store.remove = async (keys) => {
        await remove(keys);
        // A writer's row appears while the objects are being deleted
        await prisma.computerArchive.create({ data: { botId: brick.botId, generation: 99, state: 'staging', objectKey: `computer-cold/${brick.botId}/99.late.ubc` } });
      };
      await deleteAllArchives(brick.botId);
      const rowsLeft = await prisma.computerArchive.findMany({ where: { botId: brick.botId } });
      expect(rowsLeft.map((row) => row.generation)).toEqual([99]);
      expect(first.generation).toBe(1);
    });

    it('a write still uploading when the purge runs keeps its row, publishes nothing, and its row is taken by the next try', async () => {
      const brick = await idleBrick();
      const put = bucket.store.put.bind(bucket.store);
      bucket.store.put = async (finalKey, stagingKey, stream, mayPublish) => {
        // The purge runs while the upload is still out (marker first): the writer's row stays, and the purge is not done while it does
        await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
        await deleteAllArchives(brick.botId, new Date());
        expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'staging' } })).toBe(1);
        return put(finalKey, stagingKey, stream, mayPublish);
      };
      await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow();
      expect(bucket.objects.size).toBe(0);
      // The writer gave up and said so in its row; the next try takes it
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'failed' } })).toBe(1);
      await deleteAllArchives(brick.botId, new Date());
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a writer whose upload lands after the purge found the bucket empty, and that can neither take its object back nor write down that it failed, leaves its row: the purge is not done, and a try after a write can last deletes the object', async () => {
      const brick = await idleBrick();
      const put = bucket.store.put.bind(bucket.store);
      const remove = bucket.store.remove.bind(bucket.store);
      let down = false;
      bucket.store.put = async (finalKey, stagingKey, stream) => {
        // The purge runs now (marker first): the writer's row is kept as a write that is out, and the prefix lists empty
        await prisma.brickPurge.create({ data: { botId: brick.botId, machinePending: false, copyPending: true } });
        await deleteAllArchives(brick.botId, new Date());
        expect(await removeBrickObjects(brick.botId, new Date())).toBe(0);
        // The upload lands after that, and then neither the bucket nor the database answers the writer
        const sealed = await put(finalKey, stagingKey, stream);
        down = true;
        return sealed;
      };
      bucket.store.remove = async (keys) => {
        if (down) throw new Error('the bucket did not answer');
        return remove(keys);
      };
      const spies = [jest.spyOn(prisma.computerArchive, 'update'), jest.spyOn(prisma.computerArchive, 'updateMany'), jest.spyOn(prisma.computerArchive, 'upsert')];
      for (const spy of spies) spy.mockImplementation((() => Promise.reject(new Error('the database did not answer'))) as never);
      try {
        await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      // The object is in the bucket, and the writer's row is still there as it was: a purge that looked now would not be done
      expect(bucket.objects.size).toBe(1);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
      // A try while the write could still be out leaves it; one after a write can last takes the row and the object
      down = false;
      await deleteAllArchives(brick.botId, new Date());
      expect(bucket.objects.size).toBe(1);
      await deleteAllArchives(brick.botId, new Date(Date.now() + 61 * 60_000));
      expect(bucket.objects.size).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a write that runs past the limit is stopped: its stream is cancelled, nothing is published or left, and a write that finished its upload but waited past the limit is not published either', async () => {
      const brick = await idleBrick();
      setWriteLimitForTests(60);
      try {
        // An upload that never ends: it is stopped at the limit, so it cannot land an object after its row could have been taken
        const endless = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new Uint8Array([1, 2, 3])),
          pull: () => new Promise<void>(() => undefined),
        });
        await expect(storeArchive(brick.botId, endless)).rejects.toThrow('longer than a write may');
        expect(bucket.objects.size).toBe(0);
        expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'staging' } })).toBe(0);
        // One that finished its upload and then waited (a slow bucket) past the limit is not allowed to publish
        const put = bucket.store.put.bind(bucket.store);
        bucket.store.put = async (finalKey, stagingKey, stream, mayPublish) => {
          const sealed = await put(finalKey, stagingKey, stream, async () => {
            await new Promise((resolve) => setTimeout(resolve, 120));
            return mayPublish ? mayPublish() : true;
          });
          return sealed;
        };
        await expect(storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>)).rejects.toThrow();
        expect(bucket.objects.size).toBe(0);
        expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'stored' } })).toBe(0);
      } finally {
        setWriteLimitForTests(null);
      }
    });

    it('the purge keeps the row a writer changed while the purge was deleting: a copy that landed after its objects were deleted and could not be taken back out is still found by the next try', async () => {
      const brick = await idleBrick();
      // A writer's row that is old (a write cannot last this long), so the purge takes it
      const row = await prisma.computerArchive.create({ data: { botId: brick.botId, generation: 1, state: 'staging', objectKey: `computer-cold/${brick.botId}/1.writer.ubc`, createdAt: new Date(Date.now() - 3 * 3_600_000) } });
      const remove = bucket.store.remove.bind(bucket.store);
      bucket.store.remove = async (keys) => {
        await remove(keys);
        // The writer finishes its upload after the objects were deleted, cannot take the object out again, and says so in its row
        bucket.objects.set(row.objectKey, Buffer.from('late'));
        await prisma.computerArchive.update({ where: { id: row.id }, data: { state: 'superseded' } });
      };
      await deleteAllArchives(brick.botId);
      // The row is still there (the purge had read it as staging), and so is the object it names
      expect(await prisma.computerArchive.findUnique({ where: { id: row.id } })).toMatchObject({ state: 'superseded' });
      expect(bucket.objects.has(row.objectKey)).toBe(true);
      // The next try deletes the object and then the row
      bucket.store.remove = remove;
      await deleteAllArchives(brick.botId);
      expect(bucket.objects.has(row.objectKey)).toBe(false);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a clean-up takes a copy for deletion before it deletes its objects: a pack-away that proves the copy meanwhile cannot keep a copy whose objects are being removed', async () => {
      const brick = await idleBrick();
      const row = await prisma.computerArchive.create({ data: { botId: brick.botId, generation: 1, state: 'stored', objectKey: `computer-cold/${brick.botId}/1.old.ubc`, createdAt: new Date(NOW.getTime() - 3 * 3_600_000) } });
      bucket.objects.set(row.objectKey, Buffer.from('old'));
      const remove = bucket.store.remove.bind(bucket.store);
      let proved: unknown = 'not asked';
      bucket.store.remove = async (keys) => {
        // The pack-away that took the stale claim over proves this very copy while its objects are being deleted
        proved = await markVerified(row.id, 1000, NOW);
        await remove(keys);
      };
      await pruneArchives(brick.botId, null, NOW);
      bucket.store.remove = remove;
      expect(proved).toBeNull();
      // No copy is left that says it can be restored from while its object is gone
      const verified = await prisma.computerArchive.findMany({ where: { botId: brick.botId, state: 'verified' } });
      expect(verified.filter((one) => !bucket.objects.has(one.objectKey))).toEqual([]);
      expect(bucket.objects.has(row.objectKey)).toBe(false);
      expect(await prisma.computerArchive.count({ where: { id: row.id } })).toBe(0);
    });

    it('a write whose copy a clean-up took for deletion after the write was allowed to publish does not bring it back as stored', async () => {
      const brick = await idleBrick();
      const put = bucket.store.put.bind(bucket.store);
      const remove = bucket.store.remove.bind(bucket.store);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let pruning: Promise<number> = Promise.resolve(0);
      let heldOnce = false;
      bucket.store.put = async (finalKey, stagingKey, stream, mayPublish) => {
        // The write was allowed to publish and has published; then a clean-up (the row looks abandoned) takes the copy for deletion and is slow to delete
        const sealed = await put(finalKey, stagingKey, stream, mayPublish);
        await prisma.computerArchive.updateMany({ where: { botId: brick.botId }, data: { createdAt: new Date(NOW.getTime() - 3 * 3_600_000) } });
        bucket.store.remove = async (keys) => {
          if (!heldOnce) {
            heldOnce = true;
            await held;
          }
          return remove(keys);
        };
        pruning = pruneArchives(brick.botId, null, NOW);
        for (let tries = 0; tries < 100 && (await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'superseded' } })) === 0; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
        return sealed;
      };
      const outcome = await storeArchive(brick.botId, Readable.toWeb(Readable.from([Buffer.from('home')])) as ReadableStream<Uint8Array>).then(() => 'stored', () => 'refused');
      release();
      await pruning;
      bucket.store.put = put;
      bucket.store.remove = remove;
      expect(outcome).toBe('refused');
      // No copy stands as restorable while its object is gone
      const rows = await prisma.computerArchive.findMany({ where: { botId: brick.botId } });
      expect(rows.filter((row) => ['stored', 'verified'].includes(row.state) && !bucket.objects.has(row.objectKey))).toEqual([]);
    });

    it('a run that was open when its server stopped is closed at the longest a run may last, and its time is booked once', async () => {
      const brick = await idleBrick();
      const started = new Date(NOW.getTime() - 9 * 3_600_000);
      const run = await prisma.computerColdRun.create({ data: { kind: 'pack', botId: brick.botId, machineRef: brick.ref, scratch: false, startedAt: started } });
      await coldStep(provider, NOW);
      const closed = await prisma.computerColdRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(closed.endedAt?.getTime()).toBe(started.getTime() + COLD_RUN_MAX_MS);
      expect(closed).toMatchObject({ outcome: 'failed', seconds: COLD_RUN_MAX_MS / 1000 });
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:cold:${run.id}:time` } })).toBe(1);
      // Asked again it is the same line
      await coldStep(provider, NOW);
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:cold:${run.id}:time` } })).toBe(1);
    });

    it('writes the line of a run that ended but never reached the books (the write failed), once, and leaves one that ended a moment ago to write its own', async () => {
      const brick = await idleBrick();
      const ended = new Date(NOW.getTime() - 5 * 60_000);
      const lost = await prisma.computerColdRun.create({ data: { kind: 'pack', botId: brick.botId, machineRef: brick.ref, scratch: false, startedAt: new Date(ended.getTime() - 120_000), endedAt: ended, seconds: 120, outcome: 'ok' } });
      const justNow = await prisma.computerColdRun.create({ data: { kind: 'pack', botId: brick.botId, machineRef: brick.ref, scratch: false, startedAt: new Date(NOW.getTime() - 40_000), endedAt: new Date(NOW.getTime() - 10_000), seconds: 30, outcome: 'ok' } });
      await coldStep(provider, NOW);
      expect(await prisma.meterEvent.findUniqueOrThrow({ where: { eventId: `computer:cold:${lost.id}:time` } })).toMatchObject({ quantity: BigInt(120), botId: brick.botId });
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:cold:${justNow.id}:time` } })).toBe(0);
      // Asked again it is the same line
      await coldStep(provider, NOW);
      expect(await prisma.meterEvent.count({ where: { eventId: `computer:cold:${lost.id}:time` } })).toBe(1);
    });

    it('keeps the computer when it holds more outside its home folder than can be carried, and says why only by not packing it', async () => {
      const brick = await idleBrick();
      provider.inventory = { ...provider.inventory, blocked: 'too_big_outside' };
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(names()).not.toContain(`streamFiles:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', packFailures: 1 });
      expect((await coldStatus()).failing).toBe(1);
    });

    it('a file name that is not valid UTF-8 would be refused by the database; the computer reports it as blocked first, so the pack-away keeps the computer and no copy row is written', async () => {
      // The premise: a lone surrogate (what such a name reads as) cannot be kept in a JSON column
      const odd = { outside: { files: [['f', '/opt/x-\udcff', 1, 0o644, 'a'.repeat(64)]], packages: [] } };
      const brick = await idleBrick();
      await expect(storeArchive(brick.botId, new Response('x').body as ReadableStream<Uint8Array>, { manifest: odd })).rejects.toBeDefined();
      // What Orbit does with such a list: it is not one (readOutsideManifest), and the provider turns that into a blocked computer
      expect(readOutsideManifest(odd.outside)).toBeNull();
      provider.inventory = { ...provider.inventory, blocked: 'outside_name_not_utf8' };
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(names()).not.toContain(`streamFiles:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', packFailures: 1 });
    });

    it('keeps the computer when the copy cannot be read or stored (a stream that fails)', async () => {
      const brick = await idleBrick();
      provider.coldFail.stream = true;
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect((await row(brick.botId)).providerRef).toBe(brick.ref);
      expect(names()).not.toContain(`remove:${brick.ref}`);
    });

    it('a job that arrives during the proof keeps the computer: the copy stays proved, nothing is deleted', async () => {
      const brick = await idleBrick();
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async (ref, source) => {
        await prisma.computerJob.create({ data: { botId: brick.botId, personId: brick.personId, title: 'arrived', status: 'running', startedAt: NOW, stretchStarted: NOW } });
        return original(ref, source);
      };
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(names()).not.toContain(`remove:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'resting', providerRef: brick.ref, packStage: null, packFailures: 0 });
    });

    it('a Brick deleted during the proof (its Undo days still run) is packed away all the same, after the copy is proved', async () => {
      const brick = await idleBrick();
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async (ref, source) => {
        await prisma.bot.update({ where: { id: brick.botId }, data: { deletedAt: new Date(), goneAt: new Date(Date.now() + 7 * DAY), enabled: false } });
        return original(ref, source);
      };
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      expect(names()).toContain(`remove:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null });
      expect((await verifiedArchives(brick.botId)).length).toBe(1);
    });

    it('a Brick whose Undo days are over is not packed: the final purge needs no copy, so nothing is stored and nothing is made', async () => {
      const brick = await idleBrick();
      await prisma.bot.update({ where: { id: brick.botId }, data: { deletedAt: new Date(Date.now() - 8 * DAY), goneAt: new Date(Date.now() - DAY), enabled: false } });
      expect(await packAway(brick.botId, provider, NOW)).toBe('failed');
      expect(names().filter((call) => ['prepack', 'streamFiles', 'makeScratch'].includes(call.split(':')[0]))).toEqual([]);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(names()).not.toContain(`remove:${brick.ref}`);
    });

    it('is not cold until the provider says the computer is gone: still listed means it stays, and the sweep finishes it', async () => {
      const brick = await idleBrick();
      provider.stillThere = 1;
      expect(await packAway(brick.botId, provider, NOW)).toBe('busy');
      expect(await row(brick.botId)).toMatchObject({ machine: 'packing', packStage: 'removing', providerRef: brick.ref });
      expect(await computerView(brick.botId, brick.personId, NOW)).toMatchObject({ machine: 'packing' });
      // A server that stopped here: the claim is old, the sweep removes again and confirms
      const later = new Date(Date.now() + STUCK_MS + 60_000);
      const result = await coldStep(provider, later);
      expect(result.resumed).toBe(1);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null });
    });

    it('picks up a pack-away a stopped server left, from the step it reached, without storing the copy twice', async () => {
      const brick = await idleBrick();
      // The copy was stored and proved; the server stopped before the removal
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'packing', packStage: 'claimed', packPrevious: 'resting', packClaimedAt: new Date(NOW.getTime() - 3 * 60 * 60_000) } });
      const result = await coldStep(provider, NOW);
      expect(result.resumed).toBe(1);
      expect((await row(brick.botId)).machine).toBe('cold');
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
    });

    it('keeps the newest two proved copies and deletes the rest, from the bucket too', async () => {
      const brick = await idleBrick();
      for (let i = 0; i < 3; i++) {
        const stored = await storeArchive(brick.botId, new Response(`copy ${i}`).body as ReadableStream<Uint8Array>);
        await markVerified(stored.id, 100);
      }
      const bad = await storeArchive(brick.botId, new Response('bad').body as ReadableStream<Uint8Array>);
      await prisma.computerArchive.update({ where: { id: bad.id }, data: { state: 'failed' } });
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      const kept = await verifiedArchives(brick.botId);
      // Generation 4 failed its check and is never kept: the newest two that were proved are 5 and 3
      expect(kept.map((copy) => copy.generation)).toEqual([5, 3]);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(2);
      expect(bucket.objects.size).toBe(2);
    });

    it('does nothing for a provider that keeps its computers where they are, and nothing while a wind-down is on', async () => {
      const brick = await idleBrick();
      expect((await coldStep(provider, NOW, true)).packed).toBe(0);
      expect((await row(brick.botId)).machine).toBe('resting');
      const bare = { ...provider, prepack: undefined } as unknown as FakeComputerProvider;
      expect(await packAway(brick.botId, bare, NOW)).toBe('skipped');
    });

    it('the sweep runs it, and the daily check of the books counts a pack-away’s awake time so it is not “unbooked”', async () => {
      const brick = await idleBrick();
      await sweepComputers(NOW);
      expect((await row(brick.botId)).machine).toBe('cold');
      expect(await prisma.computerColdRun.count({ where: { botId: brick.botId, scratch: false, outcome: 'ok' } })).toBe(1);
    });
  });

  describe('the download a restore fetches', () => {
    it('gives the decrypted copy to the computer it was made for, and only while the key lasts', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const [copy] = await verifiedArchives(brick.botId);
      const ok = await fetchCopy(copy.id, bearer(copy.id, 'scratch-9'));
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-length')).toBe(String(copy.bytes));
      expect(Buffer.from(await ok.arrayBuffer()).toString()).toBe('the home folder as a tar.gz');
      // No key, a key for another copy, a key that ran out, a garbled key
      expect((await fetchCopy(copy.id, {})).status).toBe(401);
      expect((await fetchCopy(copy.id, bearer('another-copy', 'scratch-9'))).status).toBe(401);
      expect((await fetchCopy(copy.id, { authorization: `Bearer ${mintDownloadToken(copy.id, 'scratch-9', Date.now() - 2 * 60 * 60_000)}` })).status).toBe(401);
      expect((await fetchCopy(copy.id, { authorization: 'Bearer nonsense' })).status).toBe(401);
    });

    it('Opus on #1025 (universe-cold): the list prepack printed is kept on the copy’s row, handed to the proof on the throwaway computer, and handed back when the computer comes back; a copy with no list is handed null', async () => {
      const brick = await idleBrick();
      const outside = { files: [['f', '/etc/app.conf', 4, 0o640, 'c'.repeat(64)], ['l', '/opt/tool/latest', 0, 0, 'run.sh']] as Array<['f' | 'l', string, number, number, string]>, packages: ['ffmpeg'] };
      provider.inventory = { ...provider.inventory, outsideFiles: 2, packages: ['ffmpeg'], outside };
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      const [copy] = await verifiedArchives(brick.botId);
      // On the row (beside the counts, which no longer carry it), and handed to the proof
      expect(copy.manifest).toMatchObject({ outside, inventory: { outsideFiles: 2, packages: ['ffmpeg'] } });
      expect((copy.manifest as { inventory: Record<string, unknown> }).inventory).not.toHaveProperty('outside');
      expect(provider.restored[0].source.outside).toEqual(outside);
      // And back again when a job needs the computer
      provider.restored.length = 0;
      expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
      expect(provider.restored[0].source.outside).toEqual(outside);
    });

    it('Opus on #1025 (universe-cold): a copy with no list (made before the list was kept) is handed null on its proof and on its return', async () => {
      const brick = await idleBrick();
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      const [copy] = await verifiedArchives(brick.botId);
      expect((copy.manifest as { outside: unknown }).outside).toBeNull();
      // An older row with no `outside` key at all reads the same
      await prisma.computerArchive.update({ where: { id: copy.id }, data: { manifest: { inventory: { homeFiles: 1 } } } });
      expect(provider.restored[0].source.outside).toBeNull();
      provider.restored.length = 0;
      expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
      expect(provider.restored[0].source.outside).toBeNull();
    });

    it('a copy whose object is gone from the bucket answers 404 (about the copy, so a return may use an older one), and a bucket that cannot be read answers 500 (about the way)', async () => {
      const brick = await idleBrick();
      const stored = await storeArchive(brick.botId, new Response('x').body as ReadableStream<Uint8Array>);
      await markVerified(stored.id, 5);
      (Sentry.captureMessage as jest.Mock).mockClear();
      const original = bucket.store.open;
      bucket.store.open = async () => {
        throw new Error('the bucket is down');
      };
      expect((await fetchCopy(stored.id, bearer(stored.id, 'm1'))).status).toBe(500);
      bucket.store.open = original;
      bucket.objects.clear();
      expect((await fetchCopy(stored.id, bearer(stored.id, 'm1'))).status).toBe(404);
      expect(Sentry.captureMessage).toHaveBeenCalledWith('A stored computer copy is not in the bucket', expect.objectContaining({ tags: expect.objectContaining({ step: 'archive_missing' }) }));
    });

    it('does not give a copy that failed its check or one that is not there', async () => {
      const brick = await idleBrick();
      const stored = await storeArchive(brick.botId, new Response('x').body as ReadableStream<Uint8Array>);
      await prisma.computerArchive.update({ where: { id: stored.id }, data: { state: 'failed' } });
      expect((await fetchCopy(stored.id, bearer(stored.id, 'm1'))).status).toBe(404);
      expect((await fetchCopy('missing', bearer('missing', 'm1'))).status).toBe(404);
    });
  });

  describe('coming back', () => {
    it('makes a computer again and restores the newest proved copy when a job needs it, and measures how long it took', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      provider.calls.length = 0;
      provider.restored.length = 0;
      const [copy] = await verifiedArchives(brick.botId);
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      expect(names().filter((call) => ['create', 'restoreInto', 'wake'].includes(call.split(':')[0]))).toEqual([`create:${brick.botId}`, `restoreInto:fake-${brick.botId}`, `wake:fake-${brick.botId}`]);
      expect(provider.restored[0].source.sha256).toBe(copy.sha256);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', providerRef: `fake-${brick.botId}`, olderCopyUsed: false, restoredFrom: null, packStage: null });
      const back = await row(brick.botId);
      expect(back.returnMs).toBeGreaterThanOrEqual(0);
      expect(back.returnedAt).not.toBeNull();
      // The newest copy is no event to tell the person about
      expect(started.ok && started.restoredFrom).toBeNull();
      expect(await computerView(brick.botId, brick.personId, NOW)).toMatchObject({ machine: 'working', olderCopyUsed: false, packedAt: null });
    });

    it('falls back to the older copy on a fresh computer when the newest does not restore, and tells the person which day', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.computerArchive.update({ where: { id: older.id }, data: { createdAt: new Date('2026-10-30T10:00:00Z') } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      provider.restoreResults = [{ ok: false, reason: 'sha_mismatch', ms: 1 }];
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      // The half-restored computer is removed, never used, and the older copy goes on a fresh one
      expect(names().filter((call) => call.startsWith('remove:') || call.startsWith('confirmRemoved:') || call.startsWith('create:'))).toEqual([`create:${brick.botId}`, `remove:fake-${brick.botId}`, `confirmRemoved:fake-${brick.botId}`, `create:${brick.botId}`]);
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256, older.sha256]);
      const back = await row(brick.botId);
      expect(back).toMatchObject({ machine: 'working', olderCopyUsed: true });
      expect(back.restoredFrom?.toISOString()).toBe('2026-10-30T10:00:00.000Z');
      expect(started.ok && started.restoredFrom?.toISOString()).toBe('2026-10-30T10:00:00.000Z');
      expect(await computerView(brick.botId, brick.personId, NOW)).toMatchObject({ olderCopyUsed: true });
    });

    it('a failure on the WAY to the newest copy (refused at the edge) ends the return: the older copy is not tried, the computer is removed, both copies stay, and the next job tries the newest again', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.computerArchive.update({ where: { id: older.id }, data: { createdAt: new Date('2026-10-30T10:00:00Z') } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      provider.restoreResults = [{ ok: false, reason: 'http_403', phase: 'peek', note: 'cf_1010', ms: 1 }];
      (Sentry.captureMessage as jest.Mock).mockClear();
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started).toMatchObject({ ok: false, reason: 'broken_start' });
      expect(names().filter((call) => call.startsWith('remove:') || call.startsWith('confirmRemoved:') || call.startsWith('create:'))).toEqual([`create:${brick.botId}`, `remove:fake-${brick.botId}`, `confirmRemoved:fake-${brick.botId}`]);
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256]);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null, olderCopyUsed: false });
      expect((await verifiedArchives(brick.botId)).map((copy) => copy.id).sort()).toEqual([older.id, newer.id].sort());
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'A copy did not restore on a return from cold storage',
        expect.objectContaining({ tags: expect.objectContaining({ step: 'archive_download', reason: 'http_403' }), extra: expect.objectContaining({ phase: 'peek', note: 'cf_1010' }) }),
      );
      // Later the newest copy is tried again, and this time it restores
      provider.restoreResults = [];
      provider.restored.length = 0;
      const again = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Try again' }, new Date(NOW.getTime() + 2 * 60 * 60_000));
      expect(again).toMatchObject({ ok: true });
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256]);
      expect(await row(brick.botId)).toMatchObject({ olderCopyUsed: false });
    });

    it('an answer that says the newest copy is not there (404) is about that copy: the older one is tried', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.computerArchive.update({ where: { id: older.id }, data: { createdAt: new Date('2026-10-30T10:00:00Z') } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      provider.restoreResults = [{ ok: false, reason: 'http_404', phase: 'peek', ms: 1 }];
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256, older.sha256]);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: true });
    });

    describe('an older Orbit answers 500 for a copy whose object is gone from the bucket (rollout: 0.5.8 answers 404), CodeRabbit on #1104', () => {
      const twoCopies = async () => {
        const brick = await idleBrick();
        const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
        await markVerified(older.id, 5);
        const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
        await markVerified(newer.id, 5);
        await prisma.computerArchive.update({ where: { id: older.id }, data: { createdAt: new Date('2026-10-30T10:00:00Z') } });
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
        return { brick, older, newer };
      };

      it('a 500 for a newest copy that is not in the bucket is about that copy: the older one is tried', async () => {
        const { brick, older, newer } = await twoCopies();
        bucket.objects.delete((await archiveById(newer.id))!.objectKey);
        provider.restoreResults = [{ ok: false, reason: 'http_500', phase: 'peek', ms: 1 }];
        const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
        expect(started.ok).toBe(true);
        expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256, older.sha256]);
        expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: true });
      });

      it('a 500 for a copy that IS in the bucket is still about the way: the newest is kept, the older one is not tried', async () => {
        const { brick, newer } = await twoCopies();
        provider.restoreResults = [{ ok: false, reason: 'http_500', phase: 'peek', ms: 1 }];
        const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
        expect(started).toMatchObject({ ok: false, reason: 'broken_start' });
        expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256]);
        expect(await row(brick.botId)).toMatchObject({ machine: 'cold', olderCopyUsed: false });
      });

      it('a 500 while the bucket itself cannot be read (an outage, not a missing copy) is about the way: no copy is marked bad and the older one is not tried', async () => {
        const { brick, newer } = await twoCopies();
        const open = bucket.store.open.bind(bucket.store);
        bucket.store.open = async () => {
          throw new Error('The bucket cannot be read');
        };
        try {
          provider.restoreResults = [{ ok: false, reason: 'http_500', phase: 'peek', ms: 1 }];
          const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
          expect(started).toMatchObject({ ok: false, reason: 'broken_start' });
          expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256]);
        } finally {
          bucket.store.open = open;
        }
        expect(await row(brick.botId)).toMatchObject({ machine: 'cold', olderCopyUsed: false });
        expect((await verifiedArchives(brick.botId)).length).toBe(2);
      });

      it('the question to the bucket is a request that is ended when the wait is given up and when the check is over (a hung request keeps no socket)', async () => {
        const { newer } = await twoCopies();
        const archive = (await archiveById(newer.id))!;
        const signals: Array<AbortSignal | undefined> = [];
        const open = bucket.store.open.bind(bucket.store);
        bucket.store.open = (key, signal) => {
          signals.push(signal);
          return signals.length === 1 ? new Promise(() => undefined) : open(key, signal);
        };
        setObjectProbeLimitForTests(50);
        try {
          expect(await archiveObjectGone(archive)).toBe(false);
          expect(signals[0]).toBeDefined();
          expect(signals[0]!.aborted).toBe(true);
          // An answer that comes: the request is over too
          expect(await archiveObjectGone(archive)).toBe(false);
          expect(signals[1]!.aborted).toBe(true);
        } finally {
          setObjectProbeLimitForTests(null);
          bucket.store.open = open;
        }
      });

      it('a bucket that never answers the question is given a few seconds and then taken for an outage: the return ends as a failure of the way, it does not hold its claim for ever', async () => {
        const { brick, newer } = await twoCopies();
        const open = bucket.store.open.bind(bucket.store);
        bucket.store.open = () => new Promise(() => undefined);
        setObjectProbeLimitForTests(100);
        try {
          provider.restoreResults = [{ ok: false, reason: 'http_500', phase: 'peek', ms: 1 }];
          const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
          expect(started).toMatchObject({ ok: false, reason: 'broken_start' });
          expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256]);
        } finally {
          setObjectProbeLimitForTests(null);
          bucket.store.open = open;
        }
        expect(await row(brick.botId)).toMatchObject({ machine: 'cold', packStage: null, olderCopyUsed: false });
        expect((await verifiedArchives(brick.botId)).length).toBe(2);
      });
    });

    it('a computer that cannot be made ready for the newest copy (restoreInto THROWS) ends the return: the older copy is not tried, the computer is removed, and the next job tries the newest copy again', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.computerArchive.update({ where: { id: older.id }, data: { createdAt: new Date('2026-10-30T10:00:00Z') } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async () => {
        throw new Error('The computer could not take the current script');
      };
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started).toMatchObject({ ok: false, reason: 'broken_start' });
      // One computer was made and removed; the older copy never went on a computer
      expect(names().filter((call) => call.startsWith('remove:') || call.startsWith('confirmRemoved:') || call.startsWith('create:'))).toEqual([`create:${brick.botId}`, `remove:fake-${brick.botId}`, `confirmRemoved:fake-${brick.botId}`]);
      expect(provider.restored).toEqual([]);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null, olderCopyUsed: false });
      // Later the NEWEST copy is the one tried again
      provider.restoreInto = original;
      provider.restoreResults = [];
      const again = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Try again' }, new Date(NOW.getTime() + 2 * 60 * 60_000));
      expect(again).toMatchObject({ ok: true });
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([newer.sha256]);
    });

    it('leaves the Brick cold, with no computer left billing, when no copy restores', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      // One proved copy only, and it does not restore
      provider.restoreResults = [{ ok: false, reason: 'a', ms: 1 }];
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started).toMatchObject({ ok: false, reason: 'broken_start' });
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null });
      // Every computer that was made was removed again
      expect(names().filter((call) => call.startsWith('create:'))).toHaveLength(1);
      expect(names().filter((call) => call === `remove:fake-${brick.botId}`)).toHaveLength(2);
      expect((await verifiedArchives(brick.botId)).length).toBe(1);
      // The next job tries again, and works
      const again = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Try again' }, NOW);
      expect(again).toMatchObject({ ok: true });
      expect((await row(brick.botId)).machine).toBe('working');
    });

    it('a Brick with no proved copy is never made a blank computer: the start fails and it stays cold', async () => {
      const brick = await idleBrick();
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      expect(await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).toMatchObject({ ok: false, reason: 'broken_start' });
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null });
      expect(names().filter((call) => call.startsWith('create:'))).toEqual([]);
    });

    it('puts a job that arrives while the computer is being packed away in line, with nothing held, and starts it from cold storage after', async () => {
      const brick = await idleBrick();
      provider.stillThere = 1;
      expect(await packAway(brick.botId, provider, NOW)).toBe('busy');
      const waiting = await startJob({ botId: brick.botId, personId: brick.personId, title: 'During' }, NOW);
      expect(waiting.ok && waiting.job.status).toBe('queued');
      expect((await row(brick.botId)).machine).toBe('packing');
      expect(await prisma.meterReservation.count({ where: { state: 'held' } })).toBe(0);
      // The pack-away is finished; the sweep then brings the computer back for the job in line
      await coldStep(provider, new Date(Date.now() + STUCK_MS + 60_000));
      expect((await row(brick.botId)).machine).toBe('cold');
      const swept = await sweepComputers(new Date(Date.now() + STUCK_MS + 120_000));
      expect(swept.started).toBe(1);
      expect((await row(brick.botId)).machine).toBe('working');
    });

    it('after a newer plain copy exists, the cold copies are dropped (they say nothing newer and cost bucket space)', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
      if (started.ok) {
        const { finishJob } = await import('@/lib/computer');
        await finishJob(started.job.id, 'done', NOW);
      }
      // The rest saves a plain copy of the working computer, and that replaces the cold ones
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { updatedAt: new Date(NOW.getTime() - 10 * 60_000) } });
      await sweepComputers(new Date(NOW.getTime() + 10 * 60_000));
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
    });

    it('a return on the OLDER copy holds every cold copy through plain saves: the newest copy has files the computer does not, and a network break must not end with it deleted, even after the warning is cleared', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      // The newest copy breaks off while it is read (a copy problem, not the way), so the older one is used
      provider.restoreResults = [{ ok: false, reason: 'download', phase: 'unpack', ms: 1 }];
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: true });
      if (started.ok) {
        const { finishJob } = await import('@/lib/computer');
        await finishJob(started.job.id, 'done', NOW);
      }
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { updatedAt: new Date(NOW.getTime() - 10 * 60_000) } });
      await sweepComputers(new Date(NOW.getTime() + 10 * 60_000));
      // A plain copy was saved from the computer, and both cold copies are still there
      expect(provider.calls.some((call) => call.name === 'saveFiles')).toBe(true);
      // The copy that was used has its files on the computer and is dropped; the newest one, which the computer lacks, is held and stays
      const kept = async () => (await prisma.computerArchive.findMany({ where: { botId: brick.botId, state: 'verified' } })).map((copy) => copy.id);
      expect(await kept()).toEqual([newer.id]);
      // The hold is on the copies, not on the warning the person sees: when a later start has cleared that warning, the next save still leaves them
      expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).not.toBeNull();
      // (a later start finds the files saved after the return and clears it)
      const later = new Date(NOW.getTime() + 20 * 60_000);
      const saves = provider.calls.filter((call) => call.name === 'saveFiles').length;
      const again = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Work again' }, later);
      expect(again.ok).toBe(true);
      expect(await row(brick.botId)).toMatchObject({ olderCopyUsed: false });
      if (again.ok) {
        const { finishJob } = await import('@/lib/computer');
        await finishJob(again.job.id, 'done', later);
      }
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { updatedAt: new Date(later.getTime() - 10 * 60_000) } });
      await sweepComputers(new Date(later.getTime() + 10 * 60_000));
      expect(provider.calls.filter((call) => call.name === 'saveFiles').length).toBeGreaterThan(saves);
      expect(await kept()).toEqual([newer.id]);
    });

    it('the hold ends when a return restores the held copy itself (the plain save then drops the cold copies as usual), and when the Brick\'s copies are deleted', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const [copy] = await prisma.computerArchive.findMany({ where: { botId: brick.botId, state: 'verified' } });
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [copy.id], at: NOW.toISOString() } } });
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      expect(await row(brick.botId)).toMatchObject({ olderCopyUsed: false });
      expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).toBeNull();
      if (started.ok) {
        const { finishJob } = await import('@/lib/computer');
        await finishJob(started.job.id, 'done', NOW);
      }
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { updatedAt: new Date(NOW.getTime() - 10 * 60_000) } });
      await sweepComputers(new Date(NOW.getTime() + 10 * 60_000));
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a return on a LATER newest copy does not let go of a held copy whose files never reached the computer: the hold stands and the copy stays through a plain save', async () => {
      const brick = await idleBrick();
      const held = await storeArchive(brick.botId, new Response('held').body as ReadableStream<Uint8Array>);
      await markVerified(held.id, 5);
      const later = await storeArchive(brick.botId, new Response('later').body as ReadableStream<Uint8Array>);
      await markVerified(later.id, 5);
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [held.id], at: NOW.toISOString() } } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
      expect(started.ok).toBe(true);
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([later.sha256]);
      expect(await heldArchiveIds(brick.botId)).toEqual([held.id]);
      if (started.ok) {
        const { finishJob } = await import('@/lib/computer');
        await finishJob(started.job.id, 'done', NOW);
      }
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { updatedAt: new Date(NOW.getTime() - 10 * 60_000) } });
      await sweepComputers(new Date(NOW.getTime() + 10 * 60_000));
      expect((await prisma.computerArchive.findMany({ where: { botId: brick.botId } })).map((copy) => copy.id)).toEqual([held.id]);
    });

    it('a hold is let go once its copy is no longer a stored copy, and a second pack-away keeps a held copy on top of the two newest', async () => {
      const brick = await idleBrick();
      const copies: Array<Awaited<ReturnType<typeof storeArchive>>> = [];
      for (const name of ['one', 'two', 'three']) {
        const made = await storeArchive(brick.botId, new Response(name).body as ReadableStream<Uint8Array>);
        await markVerified(made.id, 5);
        copies.push(made);
      }
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [copies[0].id], at: NOW.toISOString() } } });
      // Three verified copies and the oldest is held: the clean-up that follows a pack-away keeps the two newest AND the held one
      expect(await pruneArchives(brick.botId, null, NOW)).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'verified' } })).toBe(3);
      // The held copy gone (deleted by hand here): the hold goes with the next return
      await prisma.computerArchive.delete({ where: { id: copies[0].id } });
      await releaseHeld(brick.botId, copies[2].id);
      expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).toBeNull();
    });

    it('deleting the copies of a Brick that has some takes the hold with them, and a purge of a Brick with none leaves no hold behind', async () => {
      const brick = await idleBrick();
      const made = await storeArchive(brick.botId, new Response('x').body as ReadableStream<Uint8Array>);
      await markVerified(made.id, 5);
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [made.id], at: NOW.toISOString() } } });
      await deleteAllArchives(brick.botId);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).toBeNull();
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: ['gone'], at: NOW.toISOString() } } });
      await deleteColdCopies(brick.botId);
      expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).toBeNull();
    });

    it('a hold that cannot be written ends the return like a computer that could not be made ready: the restored computer is removed, the Brick goes back to cold, both copies stay and nothing is left in the middle of a return', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      provider.restoreResults = [{ ok: false, reason: 'sha_mismatch', ms: 1 }];
      const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      // A write of the hold that the database refuses (a trigger that only this test has)
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_cold_hold() RETURNS trigger AS $$ BEGIN IF NEW.key LIKE 'cold-hold:%' THEN RAISE EXCEPTION 'the database is busy'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe('CREATE TRIGGER refuse_cold_hold BEFORE INSERT OR UPDATE ON app_settings FOR EACH ROW EXECUTE FUNCTION refuse_cold_hold()');
      try {
        const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW).catch(() => null);
        expect(started === null || !started.ok).toBe(true);
        // Not stuck in `restoring`/`returning` with the restored computer recorded: it was removed and the Brick is cold again
        expect(await row(brick.botId)).toMatchObject({ machine: 'cold', packStage: null, providerRef: null, olderCopyUsed: false });
        expect(names().filter((call) => call.startsWith('remove:'))).toHaveLength(2);
        expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'verified' } })).toBe(2);
        expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).toBeNull();
      } finally {
        await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_cold_hold ON app_settings');
        await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS refuse_cold_hold()');
        errors.mockRestore();
      }
    });

    it('the proof is written when the computer is made READY, by whichever start does it: a ready that fails writes none, and a later start that makes the same computer ready writes it', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold' });
      // (no return has worked yet in this test)
      await prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
      // The newest copy restores, then the computer cannot be made ready
      provider.failNext.ready = true;
      const first = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW).catch(() => null);
      expect(first === null || !first.ok).toBe(true);
      expect(await coldReturnProven()).toBe(false);
      expect(await prisma.appSetting.findUnique({ where: { key: coldProofPendingKey(brick.botId) } })).not.toBeNull();
      // Another start finds the computer the return made (no return of its own) and makes it ready
      const second = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Try again' }, new Date(NOW.getTime() + 60_000));
      expect(second.ok).toBe(true);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working' });
      expect(await coldReturnProven()).toBe(true);
      expect(await prisma.appSetting.findUnique({ where: { key: coldProofPendingKey(brick.botId) } })).toBeNull();
    });

    it('CodeRabbit on #1104: a computer made ready whose "it works" write is refused (the proof is in it) is put to sleep, not left awake behind a failed start, and the pending proof stays so a later start tries again', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold' });
      await prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
      const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      // A write of the first proof that the database refuses (a trigger that only this test has): the whole working-state write rolls back with it
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_cold_proof() RETURNS trigger AS $$ BEGIN IF NEW.key = 'cold-first-proof' THEN RAISE EXCEPTION 'the database is busy'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe('CREATE TRIGGER refuse_cold_proof BEFORE INSERT OR UPDATE ON app_settings FOR EACH ROW EXECUTE FUNCTION refuse_cold_proof()');
      try {
        const stopsBefore = names().filter((call) => call.startsWith('stop:')).length;
        const first = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW).catch(() => null);
        expect(first === null || !first.ok).toBe(true);
        // The restored computer was told to stop, and the row does not say it works
        expect(names().filter((call) => call.startsWith('stop:')).length).toBeGreaterThan(stopsBefore);
        expect((await row(brick.botId)).machine).not.toBe('working');
        // The error that reached the start is the database's own (it was rethrown, not swallowed): the start's failure line carries it
        expect(errors.mock.calls.some((call) => String(call[0]).includes('A machine did not start') && String(call[1]).includes('the database is busy'))).toBe(true);
        expect(await coldReturnProven()).toBe(false);
        // The pending mark stays
        expect(await prisma.appSetting.findUnique({ where: { key: coldProofPendingKey(brick.botId) } })).not.toBeNull();
      } finally {
        await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_cold_proof ON app_settings');
        await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS refuse_cold_proof()');
        errors.mockRestore();
      }
      // The write is possible again: a later start makes the same computer ready and writes the proof
      const second = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Try again' }, new Date(NOW.getTime() + 60_000));
      expect(second.ok).toBe(true);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working' });
      expect(await coldReturnProven()).toBe(true);
      expect(await prisma.appSetting.findUnique({ where: { key: coldProofPendingKey(brick.botId) } })).toBeNull();
    });

    it('CodeRabbit on #1104: the stop after a refused "it works" write is under THIS start\'s ticket: when a newer start has taken the next ticket by then, its computer is not stopped and the provider is not called', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      await prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
      const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let refused = 0;
      let newerTicket = -1;
      // The working-state write is refused, and by the time this start looks again a newer start has woken the computer under the next ticket
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((...args: unknown[]) => {
        if (typeof args[0] === 'function' && String(args[0]).includes('consumePendingProof') && refused === 0) {
          refused++;
          return prisma.brickComputer.update({ where: { botId: brick.botId }, data: { wakeEpoch: { increment: 1 }, machine: 'waking' } }).then((bumped) => {
            newerTicket = bumped.wakeEpoch;
            throw new Error('the database is busy');
          });
        }
        return real(...args);
      }) as never);
      try {
        const stopsBefore = names().filter((call) => call.startsWith('stop:')).length;
        const first = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW).catch(() => null);
        expect(refused).toBe(1);
        expect(first === null || !first.ok).toBe(true);
        // The newer start's wake is left as it is: not stopped (no stop call, not `stopping`), and its ticket is the one the row has
        expect(names().filter((call) => call.startsWith('stop:')).length).toBe(stopsBefore);
        expect(await row(brick.botId)).toMatchObject({ wakeEpoch: newerTicket });
        expect((await row(brick.botId)).machine).not.toBe('stopping');
        expect((await row(brick.botId)).machine).not.toBe('stopped');
      } finally {
        spy.mockRestore();
        errors.mockRestore();
      }
    });

    it('a return that had to use the older copy leaves no pending proof (and takes one away that an earlier return left)', async () => {
      await prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      await prisma.appSetting.create({ data: { key: coldProofPendingKey(brick.botId), value: { at: NOW.toISOString() } } });
      provider.restoreResults = [{ ok: false, reason: 'sha_mismatch', ms: 1 }];
      expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
      expect(await prisma.appSetting.findUnique({ where: { key: coldProofPendingKey(brick.botId) } })).toBeNull();
      expect(await coldReturnProven()).toBe(false);
    });

    it('the hold and the move to waking are one write: a return that was taken over while its older copy restored commits neither', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      provider.restoreResults = [{ ok: false, reason: 'sha_mismatch', ms: 1 }];
      const restore = provider.restoreInto.bind(provider);
      let calls = 0;
      provider.restoreInto = async (ref, source) => {
        const result = await restore(ref, source);
        // While the OLDER copy was being restored another run took the return over
        if (++calls === 2) await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimId: 'took-over' } });
        return result;
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      expect(await prisma.appSetting.findUnique({ where: { key: coldHoldKey(brick.botId) } })).toBeNull();
      expect(await row(brick.botId)).toMatchObject({ olderCopyUsed: false });
    });

    it('a clean-up that looked at the copies before a return held one does not delete it: the hold is read at the moment of deletion', async () => {
      const brick = await idleBrick();
      const copies: Array<Awaited<ReturnType<typeof storeArchive>>> = [];
      for (const name of ['one', 'two', 'three', 'four']) {
        const made = await storeArchive(brick.botId, new Response(name).body as ReadableStream<Uint8Array>);
        await markVerified(made.id, 5);
        copies.push(made);
      }
      // The oldest is outside the newest two, so only a hold keeps it. The hold is written after the clean-up has read the copies and the hold
      const realFind = prisma.brickComputer.findUnique.bind(prisma.brickComputer);
      let wrote = false;
      const spy = jest.spyOn(prisma.brickComputer, 'findUnique').mockImplementation(((args: never) => {
        if (!wrote) {
          wrote = true;
          return prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [copies[0].id], at: NOW.toISOString() } } }).then(() => realFind(args));
        }
        return realFind(args);
      }) as never);
      try {
        await pruneArchives(brick.botId, null, NOW);
      } finally {
        spy.mockRestore();
      }
      expect(wrote).toBe(true);
      const left = (await prisma.computerArchive.findMany({ where: { botId: brick.botId } })).map((copy) => copy.id).sort();
      expect(left).toEqual([copies[0].id, copies[2].id, copies[3].id].sort());
    });

    it('a computer whose return is under way still counts against the first-proof cap: no second Brick is packed while it can still fail back to cold', async () => {
      await prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
      const now = new Date();
      const returning = await idleBrick(0);
      // A return that is alive (it says so now)
      await prisma.brickComputer.update({ where: { botId: returning.botId }, data: { machine: 'restoring', packStage: 'returning', packClaimId: 'return-1', packClaimedAt: now, providerRef: 'fake-returning' } });
      const waiting = await idleBrick(0);
      await deleteBrick(waiting.botId, waiting.personId, now);
      expect((await coldStep(provider, now)).packed).toBe(0);
      expect(await row(waiting.botId)).toMatchObject({ machine: 'stopped', packStage: null });
      expect(provider.calls.some((call) => call.name === 'prepack')).toBe(false);
      // The return fails and the Brick is cold again: still one cold computer, still no second pack
      await prisma.brickComputer.update({ where: { botId: returning.botId }, data: { machine: 'cold', packStage: null, packClaimId: null, packClaimedAt: null, providerRef: null } });
      expect((await coldStep(provider, now)).packed).toBe(0);
      expect(await row(waiting.botId)).toMatchObject({ machine: 'stopped', packStage: null });
      expect(provider.calls.some((call) => call.name === 'prepack')).toBe(false);
    });

    it('a Brick whose deletion was Undone after the sweep chose it is not packed before the first proof', async () => {
      await prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
      const brick = await idleBrick(0);
      const now = new Date();
      await deleteBrick(brick.botId, brick.personId, now);
      await undoBrickDelete(brick.botId, brick.personId, now);
      expect(await packAway(brick.botId, provider, now)).toBe('skipped');
      expect(provider.calls.some((call) => call.name === 'prepack')).toBe(false);
      expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', packStage: null });
    });

    it('a held copy outside the newest two is a recovery: it is tried only after both newest copies failed as copies, and not before', async () => {
      const brick = await idleBrick();
      const copies: Array<Awaited<ReturnType<typeof storeArchive>>> = [];
      for (const name of ['held', 'two', 'three', 'four']) {
        const made = await storeArchive(brick.botId, new Response(name).body as ReadableStream<Uint8Array>);
        await markVerified(made.id, 5);
        copies.push(made);
      }
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [copies[0].id], at: NOW.toISOString() } } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      // Both newest copies do not check out: the held one is tried third and restores
      provider.restoreResults = [{ ok: false, reason: 'sha_mismatch', ms: 1 }, { ok: false, reason: 'sha_mismatch', ms: 1 }];
      expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([copies[3].sha256, copies[2].sha256, copies[0].sha256]);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: true });
      // The copies it skipped are held now, and the one it restored is let go
      expect((await heldArchiveIds(brick.botId)).sort()).toEqual([copies[2].id, copies[3].id].sort());
    });

    it('a held copy is never the first try: with the newest two sound, only the newest is restored', async () => {
      const brick = await idleBrick();
      const copies: Array<Awaited<ReturnType<typeof storeArchive>>> = [];
      for (const name of ['held', 'two', 'three']) {
        const made = await storeArchive(brick.botId, new Response(name).body as ReadableStream<Uint8Array>);
        await markVerified(made.id, 5);
        copies.push(made);
      }
      await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [copies[0].id], at: NOW.toISOString() } } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
      expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW)).ok).toBe(true);
      expect(provider.restored.map((entry) => entry.source.sha256)).toEqual([copies[2].sha256]);
      expect(await heldArchiveIds(brick.botId)).toEqual([copies[0].id]);
    });

    it('says it is alive while a copy is being restored for a return, so a slow return is not taken for a stopped server', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const before = heartbeat.ms;
      heartbeat.ms = 25;
      try {
        const original = provider.restoreInto.bind(provider);
        let claimedAtStart: Date | null = null;
        let claimedAtEnd: Date | null = null;
        provider.restoreInto = async (ref, source) => {
          claimedAtStart = (await row(brick.botId)).packClaimedAt;
          // Waits for the next "still alive", however slow the database is: a loaded runner can outlast a fixed pause
          const until = Date.now() + 3_000;
          do {
            await new Promise((resolve) => setTimeout(resolve, 25));
            claimedAtEnd = (await row(brick.botId)).packClaimedAt;
          } while (claimedAtEnd?.getTime() === claimedAtStart?.getTime() && Date.now() < until);
          return original(ref, source);
        };
        await bringBackFromCold(brick.botId, provider, NOW);
        expect(claimedAtStart).not.toBeNull();
        expect((claimedAtEnd as unknown as Date).getTime()).toBeGreaterThan((claimedAtStart as unknown as Date).getTime());
      } finally {
        heartbeat.ms = before;
      }
    });

    it('says it is alive while the provider makes the computer for a return and while a pack-away’s computer is being removed', async () => {
      const brick = await idleBrick();
      const before = heartbeat.ms;
      heartbeat.ms = 25;
      try {
        // The removal at the end of a pack-away is slow
        const removeComputer = provider.remove.bind(provider);
        let removeStart: Date | null = null;
        let removeEnd: Date | null = null;
        provider.remove = async (ref) => {
          if (ref === brick.ref) {
            removeStart = (await row(brick.botId)).packClaimedAt;
            await new Promise((resolve) => setTimeout(resolve, 200));
            removeEnd = (await row(brick.botId)).packClaimedAt;
          }
          return removeComputer(ref);
        };
        expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
        expect(removeStart).not.toBeNull();
        expect((removeEnd as unknown as Date).getTime()).toBeGreaterThan((removeStart as unknown as Date).getTime());
        // Making the computer for the return is slow too
        const create = provider.create.bind(provider);
        let madeStart: Date | null = null;
        let madeEnd: Date | null = null;
        provider.create = async (botId) => {
          madeStart = (await row(brick.botId)).packClaimedAt;
          await new Promise((resolve) => setTimeout(resolve, 200));
          madeEnd = (await row(brick.botId)).packClaimedAt;
          return create(botId);
        };
        await bringBackFromCold(brick.botId, provider, NOW);
        expect(madeStart).not.toBeNull();
        expect((madeEnd as unknown as Date).getTime()).toBeGreaterThan((madeStart as unknown as Date).getTime());
      } finally {
        heartbeat.ms = before;
      }
    });

    it('keeps the disk room of a computer made for a return while the books would not take its disk, until the sweep has written it', async () => {
      const brick = await idleBrick();
      provider.disk = 4_000_000_000;
      await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 90_000, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      const heldDisk = () => prisma.meterReservation.count({ where: { state: 'held', reservationKey: { startsWith: 'computer:diskroom:' } } });
      // A job brings it back, and the books refuse the line for the new computer's disk: the job is not failed for that, and the disk's room stays held
      (meter.recordMeterEvent as jest.Mock).mockImplementation(async (event: { kind: string }, ...rest: unknown[]) => {
        if (event.kind === 'stored_bytes') throw new Error('The books are down');
        return (actualRecord as (...args: unknown[]) => unknown)(event, ...rest);
      });
      try {
        const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Back' }, NOW);
        expect(started.ok && started.job.status).toBe('running');
        expect(await heldDisk()).toBe(1);
      } finally {
        (meter.recordMeterEvent as jest.Mock).mockImplementation(actualRecord);
      }
      // The books work again: the sweep writes the line first, then gives the room back
      await sweepComputers(new Date(NOW.getTime() + 21 * 60_000));
      expect(await prisma.meterEvent.count({ where: { botId: brick.botId, kind: 'stored_bytes' } })).toBeGreaterThanOrEqual(1);
      expect(await heldDisk()).toBe(0);
    });

    it('writes the line that says a packed-away computer’s disk is gone when the books refused it at the time, and only once', async () => {
      const brick = await idleBrick();
      provider.disk = 4_000_000_000;
      // The disk is in the books as kept storage
      const { recordKeptBytes } = await import('@/lib/computer-disk');
      expect(await recordKeptBytes({ botId: brick.botId, reason: 'made', machineBytes: 4_000_000_000, copyBytes: 0, now: new Date(NOW.getTime() - 60_000) })).toBe(true);
      (meter.recordMeterEvent as jest.Mock).mockImplementation(async (event: { kind: string }, ...rest: unknown[]) => {
        if (event.kind === 'stored_bytes') throw new Error('The books are down');
        return (actualRecord as (...args: unknown[]) => unknown)(event, ...rest);
      });
      try {
        // Packed and removed, but the line saying the disk is gone could not be written
        expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
        await coldStep(provider, NOW);
      } finally {
        (meter.recordMeterEvent as jest.Mock).mockImplementation(actualRecord);
      }
      const level = () => prisma.meterEvent.findMany({ where: { botId: brick.botId, kind: 'stored_bytes' }, orderBy: [{ occurredAt: 'asc' }, { recordedAt: 'asc' }] });
      expect(await level()).toHaveLength(1);
      // The books work again: the next sweep writes the level, which is the copy only
      await coldStep(provider, new Date(NOW.getTime() + 60_000));
      const lines = await level();
      expect(lines).toHaveLength(2);
      expect(Number(lines[1].quantity)).toBe(Number((await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId } })).bytes));
      // Asked again it is not written twice
      await coldStep(provider, new Date(NOW.getTime() + 120_000));
      expect(await level()).toHaveLength(2);
    });

    it('a return that was taken over while it restored changes nothing: the Brick is not marked awake on a computer the other run removed', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async (ref, source) => {
        const result = await original(ref, source);
        // The sweep took the return over (a new claim id), removed this computer and put the Brick back to cold, before this run finished
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', packStage: null, providerRef: null, packClaimId: 'took-over' } });
        return result;
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null, packClaimId: 'took-over' });
    });

    it('a return that lost its claim while its computer was being made leaves that computer to the return that took over, which got the same machine from the provider', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const before = names().length;
      const create = provider.create.bind(provider);
      provider.create = async (botId) => {
        const machine = await create(botId);
        // A sweep took the stopped return over and a replacement came: the provider gave it this very machine and it has recorded it
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimId: 'replacement', providerRef: machine.ref } });
        return machine;
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      expect(names().slice(before)).not.toContain(`remove:fake-${brick.botId}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'restoring', providerRef: `fake-${brick.botId}`, packClaimId: 'replacement' });
    });

    it('a return that lost its claim and whose replacement is still on its way (nothing recorded yet) leaves the machine alone too', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const before = names().length;
      const create = provider.create.bind(provider);
      provider.create = async (botId) => {
        const machine = await create(botId);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimId: 'replacement', providerRef: null } });
        return machine;
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      expect(names().slice(before)).not.toContain(`remove:fake-${brick.botId}`);
    });

    it('a return that lost its claim and finds nobody holding the Brick any more still removes the computer it made', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const before = names().length;
      const create = provider.create.bind(provider);
      provider.create = async (botId) => {
        const machine = await create(botId);
        // Taken over and put back to cold, with no replacement yet
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', packStage: null, providerRef: null, packClaimId: 'took-over' } });
        return machine;
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      expect(names().slice(before)).toContain(`remove:fake-${brick.botId}`);
    });

    it('no clean-up deletes the copies a return that is still alive is restoring from, whoever asks: a later save or another server\u2019s sweep leaves them, and takes them again once the return is over or has gone quiet', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'verified' } })).toBe(1);
      // A return is under way and says it is alive
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'restoring', packStage: 'returning', packClaimId: 'return-1', packClaimedAt: NOW, returnedAt: new Date(NOW.getTime() - 86_400_000) } });
      const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
      await dropColdCopiesIfNewer(brick.botId);
      expect(await pruneArchives(brick.botId, null, NOW, 0)).toBe(0);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'verified' } })).toBe(1);
      // The return went quiet for longer than a claim lives: it no longer holds them
      expect(await pruneArchives(brick.botId, null, new Date(NOW.getTime() + 60 * 60_000), 0)).toBe(1);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
    });

    it('a clean-up delayed after a plain save takes only the cold copies that were there when the save began: a copy a pack-away made since stays, and an older one goes', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const copy = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId, state: 'verified' } });
      const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
      // A computer that came back from cold storage and was saved plainly since (it works again, so its clean-up runs)
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: new Date(copy.createdAt.getTime() - 5000) } });
      // The save began before the copy was made (the copy is a pack-away's, made while the save's clean-up waited): it is not that save's to replace
      const early = new Date(copy.createdAt.getTime() - 1000);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { filesSaveBeganAt: early } });
      await dropColdCopiesIfNewer(brick.botId, early);
      expect(await prisma.computerArchive.count({ where: { id: copy.id, state: 'verified' } })).toBe(1);
      // A save that began after the copy was made replaces it, as before
      const late = new Date(copy.createdAt.getTime() + 1000);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { filesSaveBeganAt: late } });
      await dropColdCopiesIfNewer(brick.botId, late);
      expect(await prisma.computerArchive.count({ where: { id: copy.id } })).toBe(0);
    });

    it('a clean-up does not wait for a Brick row somebody else holds (a claim or a stop in the middle of its write): it leaves the copy for the next clean-up, and takes it when the row is free', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const copy = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId, state: 'verified' } });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const held = new Promise<void>((resolve) => (locked = resolve));
      const holder = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS one FROM "brick_computers" WHERE "bot_id" = ${brick.botId} FOR UPDATE`;
        locked();
        await gate;
      }, { timeout: 30_000 });
      try {
        await held;
        const started = Date.now();
        expect(await pruneArchives(brick.botId, null, new Date(), 0)).toBe(0);
        expect(Date.now() - started).toBeLessThan(3000);
        expect(await prisma.computerArchive.count({ where: { id: copy.id, state: 'verified' } })).toBe(1);
      } finally {
        release();
        await holder;
      }
      expect(await pruneArchives(brick.botId, null, new Date(), 0)).toBe(1);
    });

    it('a plain save takes its moment BEFORE it begins: a cold copy a pack-away makes while the save runs is not dropped by the save\'s own clean-up, an older one is', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { returnedAt: new Date(Date.now() - 60_000), machine: 'working' } });
      let newer = '';
      const save = provider.saveFiles.bind(provider);
      const spy = jest.spyOn(provider, 'saveFiles').mockImplementation(async (ref) => {
        const saved = await save(ref);
        // While the save runs, a pack-away made and proved another cold copy: it is newer than the save's start
        await new Promise((resolve) => setTimeout(resolve, 30));
        const made = await storeArchive(brick.botId, new Response('made while saving').body as ReadableStream<Uint8Array>);
        await markVerified(made.id, 5);
        newer = made.id;
        return saved;
      });
      try {
        const { stopComputerWork } = await import('@/lib/computer');
        await stopComputerWork(brick.botId, 'off');
      } finally {
        spy.mockRestore();
      }
      expect(newer).not.toBe('');
      // The row says when the save BEGAN as well as when its copy was published, and the start is the earlier
      const saved = await row(brick.botId);
      expect(saved.filesSaveBeganAt).not.toBeNull();
      expect(saved.filesSaveBeganAt!.getTime()).toBeLessThanOrEqual(saved.filesSavedAt!.getTime());
      expect(await prisma.computerArchive.count({ where: { id: older.id } })).toBe(0);
      expect(await prisma.computerArchive.count({ where: { id: newer, state: 'verified' } })).toBe(1);
    });

    describe('a computer that came back from an older copy through an Orbit that wrote no hold (0.5.7)', () => {
      const ago = (ms: number) => new Date(Date.now() - ms);
      /** Copies made at the given ages, oldest first, all verified; the computer is awake, came back on the one made 2 h ago (the flag set and `restored_from` written, NO hold), 60 minutes ago, and was saved plainly since. */
      const returnedOnOlder = async (olderCopyUsed: boolean, ages: number[] = [3 * 3_600_000, 2 * 3_600_000, 90 * 60_000]) => {
        const brick = await idleBrick();
        const ids: string[] = [];
        for (const age of ages) {
          const copy = await storeArchive(brick.botId, new Response(`copy ${age}`).body as ReadableStream<Uint8Array>);
          await markVerified(copy.id, 5);
          await prisma.computerArchive.update({ where: { id: copy.id }, data: { createdAt: ago(age) } });
          ids.push(copy.id);
        }
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: ago(60 * 60_000), olderCopyUsed, restoredFrom: olderCopyUsed ? ago(2 * 3_600_000) : null, filesSavedAt: new Date(Date.now() + 60_000), filesSaveBeganAt: new Date(Date.now() + 30_000) } });
        expect(await prisma.appSetting.count({ where: { key: coldHoldKey(brick.botId) } })).toBe(0);
        return { brick, ids };
      };
      const left = async (ids: string[]) => (await prisma.computerArchive.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((row) => row.id).sort();

      it('a plain save\'s clean-up keeps the copy the return skipped (it has files the computer lacks), and drops the copy that was used and the one before it; after a return on the newest copy it drops all of them', async () => {
        const { brick, ids } = await returnedOnOlder(true);
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        await dropColdCopiesIfNewer(brick.botId, (await row(brick.botId)).filesSaveBeganAt!);
        expect(await left(ids)).toEqual([ids[2]]);
        const plain = await returnedOnOlder(false);
        await dropColdCopiesIfNewer(plain.brick.botId, (await row(plain.brick.botId)).filesSaveBeganAt!);
        expect(await left(plain.ids)).toEqual([]);
      });

      it('a copy made after the return is no skipped copy: the clean-up takes it as it takes any copy a plain save replaces', async () => {
        const { brick, ids } = await returnedOnOlder(true, [3 * 3_600_000, 2 * 3_600_000, 90 * 60_000, 10 * 60_000]);
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        await dropColdCopiesIfNewer(brick.botId, (await row(brick.botId)).filesSaveBeganAt!);
        expect(await left(ids)).toEqual([ids[2]]);
      });

      it('the sweep keeps the skipped copy the same way', async () => {
        const { ids } = await returnedOnOlder(true);
        await coldStep(provider, new Date());
        expect(await left(ids)).toEqual([ids[2]]);
        const plain = await returnedOnOlder(false);
        await coldStep(provider, new Date());
        expect(await left(plain.ids)).toEqual([]);
      });

      it('the sweep\'s look for copies to drop is not filled by these Bricks: fifty of them with nothing to drop do not starve the one that needs it', async () => {
        const bricks = [];
        for (let i = 0; i < 52; i++) bricks.push(await idleBrick());
        bricks.sort((a, b) => (a.botId < b.botId ? -1 : 1));
        const target = bricks[bricks.length - 1];
        const mine = new Map<string, string[]>();
        for (const brick of bricks) {
          const ids: string[] = [];
          // Only the skipped copy for all but the target, which also has the copy it used
          for (const age of brick === target ? [2 * 3_600_000, 90 * 60_000] : [90 * 60_000]) {
            const copy = await storeArchive(brick.botId, new Response(`copy ${age}`).body as ReadableStream<Uint8Array>);
            await markVerified(copy.id, 5);
            await prisma.computerArchive.update({ where: { id: copy.id }, data: { createdAt: ago(age) } });
            ids.push(copy.id);
          }
          mine.set(brick.botId, ids);
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: ago(60 * 60_000), olderCopyUsed: true, restoredFrom: ago(2 * 3_600_000), filesSavedAt: new Date(Date.now() + 60_000), filesSaveBeganAt: new Date(Date.now() + 30_000) } });
        }
        await coldStep(provider, new Date());
        const ids = mine.get(target.botId)!;
        expect(await left(ids)).toEqual([ids[1]]);
      }, 120_000);

      /** Verified copies made at absolute times, oldest first. */
      const copiesAt = async (botId: string, times: Date[]) => {
        const ids: string[] = [];
        for (const at of times) {
          const copy = await storeArchive(botId, new Response(`copy ${at.getTime()}`).body as ReadableStream<Uint8Array>);
          await markVerified(copy.id, 5);
          await prisma.computerArchive.update({ where: { id: copy.id }, data: { createdAt: at } });
          ids.push(copy.id);
        }
        return ids;
      };

      it('the window is exact: a copy made at the very moment of the copy the computer was restored from is not skipped, one a millisecond later is; a copy made at the return is skipped, one a millisecond after it is not', async () => {
        const brick = await idleBrick();
        const restoredFrom = ago(2 * 3_600_000);
        const returnedAt = ago(60 * 60_000);
        const ids = await copiesAt(brick.botId, [restoredFrom, new Date(restoredFrom.getTime() + 1), returnedAt, new Date(returnedAt.getTime() + 1)]);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt, olderCopyUsed: true, restoredFrom, filesSavedAt: new Date(Date.now() + 60_000), filesSaveBeganAt: new Date(Date.now() + 30_000) } });
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        await dropColdCopiesIfNewer(brick.botId, (await row(brick.botId)).filesSaveBeganAt!);
        expect(await left(ids)).toEqual([ids[1], ids[2]].sort());
      });

      it('a computer marked as returned on an older copy with no date for it protects nothing, in the clean-up and in the sweep alike (the sweep looks at it and drops what a plain save replaced)', async () => {
        const { brick, ids } = await returnedOnOlder(true);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { restoredFrom: null } });
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        await dropColdCopiesIfNewer(brick.botId, (await row(brick.botId)).filesSaveBeganAt!);
        expect(await left(ids)).toEqual([]);
        const again = await returnedOnOlder(true);
        await prisma.brickComputer.update({ where: { botId: again.brick.botId }, data: { restoredFrom: null } });
        await coldStep(provider, new Date());
        expect(await left(again.ids)).toEqual([]);
      });

      it('a clean-up that is not after a plain save (the count of copies kept) leaves the skipped copy too, however many newer copies there are', async () => {
        const brick = await idleBrick();
        const times = [5, 4, 3, 2, 1.5].map((hours) => ago(hours * 3_600_000));
        const ids = await copiesAt(brick.botId, times);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: ago(60 * 60_000), olderCopyUsed: true, restoredFrom: times[1] } });
        await pruneArchives(brick.botId, null, new Date());
        // The two newest stay as always, the skipped one before them stays for the flag
        expect(await left(ids)).toEqual([ids[2], ids[3], ids[4]].sort());
      });

      it('the hold of the skipped copies is written inside one transaction (the hold lock is kept from the look at the copies to the write)', async () => {
        const brick = await idleBrick();
        const restoredFrom = ago(3 * 3_600_000);
        const [, skipped] = await copiesAt(brick.botId, [restoredFrom, ago(90 * 60_000)]);
        const through = jest.spyOn(prisma, '$transaction');
        try {
          const { holdCopiesSkippedBy } = await import('@/lib/computer-archives');
          await holdCopiesSkippedBy(brick.botId, restoredFrom, ago(60 * 60_000));
          expect(through).toHaveBeenCalledTimes(1);
        } finally {
          through.mockRestore();
        }
        expect(await heldArchiveIds(brick.botId)).toEqual([skipped]);
      });

      // CodeRabbit on cd179a92 (Minor): only verified copies are protected as skipped ones
      it('a copy that failed, made between the restored copy and the return, is no skipped copy: the clean-up takes it as it takes any failed copy', async () => {
        const { brick, ids } = await returnedOnOlder(true);
        // The middle copy's publish failed with a known outcome (nothing can arrive late)
        await prisma.computerArchive.update({ where: { id: ids[2] }, data: { state: 'failed', failure: 'restore proof failed: sha_mismatch' } });
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        await dropColdCopiesIfNewer(brick.botId, (await row(brick.botId)).filesSaveBeganAt!);
        expect(await left(ids)).toEqual([]);
      });

      // CodeRabbit on cd179a92 (Minor): the copies are chosen after the hold lock is taken, not before it
      it('looks for the skipped copies only once it has the hold lock: a copy that appears while another writer holds the lock is held too', async () => {
        const brick = await idleBrick();
        const restoredFrom = ago(3 * 3_600_000);
        const returnedAt = ago(60 * 60_000);
        const [, first] = await copiesAt(brick.botId, [restoredFrom, ago(90 * 60_000)]);
        const { holdCopiesSkippedBy, lockColdHold } = await import('@/lib/computer-archives');
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let locked!: () => void;
        const holding = new Promise<void>((resolve) => (locked = resolve));
        const other = prisma.$transaction(async (tx) => {
          await lockColdHold(tx, brick.botId);
          locked();
          await gate;
        }, { timeout: 20_000 });
        await holding;
        const pending = holdCopiesSkippedBy(brick.botId, restoredFrom, returnedAt);
        await waitUntilBlockedOnLock();
        // Made while the call waits: inside the window, so a look that ran before the wait would not have seen it
        const [second] = await copiesAt(brick.botId, [ago(70 * 60_000)]);
        release();
        await other;
        await pending;
        expect((await heldArchiveIds(brick.botId)).sort()).toEqual([first, second].sort());
      });

      // CodeRabbit on cd179a92 (architecture, Major): the plain save that lets a clean-up take a cold copy is checked again under the deletion claim
      it('a clean-up chosen after a plain save takes nothing when, by the time it holds the claim, the computer has come back again since that save (a pack-away kept the older copy and the return was on it)', async () => {
        const brick = await idleBrick();
        const [older, newer] = await copiesAt(brick.botId, [ago(3 * 3_600_000), ago(2 * 3_600_000)]);
        const saveBegan = ago(90 * 60_000);
        // The sweep read this save; since then the computer was packed and brought back, so the save is no longer the last word
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: ago(30 * 60_000), filesSaveBeganAt: saveBegan } });
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        await dropColdCopiesIfNewer(brick.botId, saveBegan);
        expect(await left([older, newer])).toEqual([older, newer].sort());
        // The same save with no return since it takes them as before
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { returnedAt: ago(100 * 60_000) } });
        await dropColdCopiesIfNewer(brick.botId, saveBegan);
        expect(await left([older, newer])).toEqual([]);
      });

      it('a clean-up for a save that is not the one the row names (the row names an earlier cutoff: another save replaced it) takes nothing; one for an older save than the row names still takes what was there before that older save', async () => {
        const brick = await idleBrick();
        const [one, two] = await copiesAt(brick.botId, [ago(3 * 3_600_000), ago(2 * 3_600_000)]);
        const named = ago(90 * 60_000);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: ago(100 * 60_000), filesSaveBeganAt: named } });
        const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
        // Asked for a cutoff LATER than the one the row names: the row says a different save stands
        await dropColdCopiesIfNewer(brick.botId, new Date(named.getTime() + 60_000));
        expect(await left([one, two])).toEqual([one, two].sort());
        // Asked for an earlier one: that save's copies (before it) go, the later one stays
        await dropColdCopiesIfNewer(brick.botId, ago(150 * 60_000));
        expect(await left([one, two])).toEqual([two]);
      });

      describe('a pack-away by this Orbit of a computer an Orbit from before the holds brought back on an older copy', () => {
        const idleReturnedOnOlder = async () => {
          const brick = await idleBrick();
          const restoredFrom = ago(3 * 3_600_000);
          const [used, skipped] = await copiesAt(brick.botId, [restoredFrom, ago(90 * 60_000)]);
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { returnedAt: ago(60 * 60_000), olderCopyUsed: true, restoredFrom } });
          return { brick, used, skipped };
        };

        it('holds the skipped copy with the cold write, so no clean-up after the computer comes back deletes it', async () => {
          const { brick, used, skipped } = await idleReturnedOnOlder();
          expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
          expect(await row(brick.botId)).toMatchObject({ machine: 'cold', olderCopyUsed: false, restoredFrom: null });
          expect(await heldArchiveIds(brick.botId)).toEqual([skipped]);
          // It comes back on the newest copy (the one this pack made), and a plain save follows
          const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW);
          expect(started.ok).toBe(true);
          const { dropColdCopiesIfNewer } = await import('@/lib/computer-cold');
          const saveBegan = new Date(Date.now() + 60_000);
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { filesSaveBeganAt: saveBegan } });
          await dropColdCopiesIfNewer(brick.botId, saveBegan);
          expect(await left([used, skipped])).toEqual([skipped]);
          await pruneArchives(brick.botId, null, new Date());
          expect(await left([skipped])).toEqual([skipped]);
        });

        it('keeps the cold write back when the hold cannot be written: the flag and the date stay, and the pack finishes when the hold can', async () => {
          const { brick, skipped } = await idleReturnedOnOlder();
          // The hold is written inside the cold write's transaction: its client answers every write of the hold with an error
          type Tx = { appSetting: { upsert: unknown } };
          const through = prisma.$transaction.bind(prisma) as unknown as (fn: (tx: Tx) => Promise<unknown>) => Promise<unknown>;
          const failing = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: (tx: Tx) => Promise<unknown>) => through((tx) => fn(new Proxy(tx, {
            get: (target, key, receiver) => (key === 'appSetting' ? new Proxy(target.appSetting, { get: (inner, name, innerReceiver) => (name === 'upsert' ? () => Promise.reject(new Error('settings table is down')) : Reflect.get(inner, name, innerReceiver)) }) : Reflect.get(target, key, receiver)),
          })))) as never);
          try {
            expect(await packAway(brick.botId, provider, NOW)).toBe('busy');
          } finally {
            failing.mockRestore();
          }
          expect(await row(brick.botId)).toMatchObject({ machine: 'packing', packStage: 'removing', olderCopyUsed: true });
          expect((await row(brick.botId)).restoredFrom).not.toBeNull();
          expect(await heldArchiveIds(brick.botId)).toEqual([]);
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimedAt: new Date(NOW.getTime() - STUCK_MS - 60_000) } });
          expect((await coldStep(provider, NOW)).resumed).toBe(1);
          expect(await row(brick.botId)).toMatchObject({ machine: 'cold', olderCopyUsed: false, restoredFrom: null });
          expect(await heldArchiveIds(brick.botId)).toEqual([skipped]);
        });

        it('writes no hold for a computer that did not come back on an older copy', async () => {
          const brick = await idleBrick();
          await copiesAt(brick.botId, [ago(3 * 3_600_000), ago(90 * 60_000)]);
          expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
          expect(await prisma.appSetting.count({ where: { key: coldHoldKey(brick.botId) } })).toBe(0);
        });
      });
    });

    it('a save that hands back a copy older than itself (a stopped machine answers with its last one) cuts off at THAT copy: a cold copy made after it stays, one made before it goes', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      const reusedAt = new Date(Date.now() - 20_000);
      await prisma.computerArchive.update({ where: { id: older.id }, data: { createdAt: new Date(reusedAt.getTime() - 60_000) } });
      await prisma.computerArchive.update({ where: { id: newer.id }, data: { createdAt: new Date(reusedAt.getTime() + 5_000) } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { returnedAt: new Date(Date.now() - 600_000), machine: 'working' } });
      // The provider has nothing new to save: it returns the copy it made earlier
      const spy = jest.spyOn(provider, 'saveFiles').mockImplementation(async () => ({ bytes: 10, savedAt: reusedAt }));
      try {
        const { stopComputerWork } = await import('@/lib/computer');
        await stopComputerWork(brick.botId, 'off');
      } finally {
        spy.mockRestore();
      }
      const saved = await row(brick.botId);
      // The row says the save's cutoff is the reused copy's moment, not the later moment this save began
      expect(saved.filesSaveBeganAt!.getTime()).toBe(reusedAt.getTime());
      expect(await prisma.computerArchive.count({ where: { id: older.id } })).toBe(0);
      expect(await prisma.computerArchive.count({ where: { id: newer.id, state: 'verified' } })).toBe(1);
      // The sweep reads the same cutoff, so it does not take the newer copy either
      await coldStep(provider, new Date());
      expect(await prisma.computerArchive.count({ where: { id: newer.id, state: 'verified' } })).toBe(1);
    });

    it('a clean-up after a plain save that reaches the copies after the Brick went cold keeps every copy: the older one is the fallback when the newest fails as a copy', async () => {
      const brick = await idleBrick();
      const older = await storeArchive(brick.botId, new Response('older').body as ReadableStream<Uint8Array>);
      await markVerified(older.id, 5);
      const newer = await storeArchive(brick.botId, new Response('newer').body as ReadableStream<Uint8Array>);
      await markVerified(newer.id, 5);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: new Date() } });
      const through = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let packed = false;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
        if (!packed) {
          packed = true;
          // The pack-away committed `cold` while the clean-up waited; no return has claimed the Brick yet
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null } });
        }
        return through(...args);
      }) as never);
      try {
        // The older copy was made before the save began, so the filter alone would take it
        expect(await pruneArchives(brick.botId, null, new Date(), 0, new Date(Date.now() + 60_000))).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(packed).toBe(true);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId, state: 'verified' } })).toBe(2);
    });

    it('the sweep takes the older cold copies a plain save\'s clean-up could not (its Brick row was held, or it failed): a copy made before the last plain save goes, one made after it stays', async () => {
      const stale = await idleBrick();
      const fresh = await idleBrick();
      const made = async (botId: string) => {
        const copy = await storeArchive(botId, new Response('copy').body as ReadableStream<Uint8Array>);
        await markVerified(copy.id, 5);
        return copy;
      };
      const before = await made(stale.botId);
      const after = await made(fresh.botId);
      // stale: saved plainly AFTER its cold copy; fresh: saved BEFORE the cold copy (the copy is newer than the save, a return may restore from it)
      await prisma.brickComputer.update({ where: { botId: stale.botId }, data: { machine: 'working', returnedAt: new Date(Date.now() - 60_000), filesSavedAt: new Date(Date.now() + 60_000), filesSaveBeganAt: new Date(Date.now() + 30_000) } });
      await prisma.brickComputer.update({ where: { botId: fresh.botId }, data: { machine: 'working', returnedAt: new Date(Date.now() - 60_000), filesSavedAt: new Date(Date.now() - 3600_000), filesSaveBeganAt: new Date(Date.now() - 3601_000) } });
      await coldStep(provider, new Date());
      expect(await prisma.computerArchive.count({ where: { id: before.id } })).toBe(0);
      expect(await prisma.computerArchive.count({ where: { id: after.id, state: 'verified' } })).toBe(1);
    });

    it('the sweep\'s look for cold copies a save left is not filled by Bricks whose old copies are HELD: fifty of them do not starve the one that needs it', async () => {
      const bricks = [];
      for (let i = 0; i < 52; i++) bricks.push(await idleBrick());
      bricks.sort((a, b) => (a.botId < b.botId ? -1 : 1));
      const target = bricks[bricks.length - 1];
      const copies = new Map<string, string>();
      for (const brick of bricks) {
        const copy = await storeArchive(brick.botId, new Response('copy').body as ReadableStream<Uint8Array>);
        await markVerified(copy.id, 5);
        copies.set(brick.botId, copy.id);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', returnedAt: new Date(Date.now() - 60_000), filesSavedAt: new Date(Date.now() + 60_000), filesSaveBeganAt: new Date(Date.now() + 30_000) } });
        // Every Brick but the target holds its copy (a return that used an older copy leaves the newer one held)
        if (brick !== target) await prisma.appSetting.create({ data: { key: coldHoldKey(brick.botId), value: { ids: [copy.id], at: new Date().toISOString() } } });
      }
      await coldStep(provider, new Date());
      expect(await prisma.computerArchive.count({ where: { id: copies.get(target.botId) } })).toBe(0);
      expect(await prisma.computerArchive.count({ where: { id: { in: bricks.filter((b) => b !== target).map((b) => copies.get(b.botId)!) }, state: 'verified' } })).toBe(51);
    }, 120_000);

    it('a save that was going while a pack-away made a copy and the Brick came back does not cost that copy in the sweep: only the cold copies made before the save BEGAN go', async () => {
      const brick = await idleBrick();
      const made = async () => {
        const copy = await storeArchive(brick.botId, new Response('copy').body as ReadableStream<Uint8Array>);
        await markVerified(copy.id, 5);
        return copy;
      };
      const before = await made();
      const during = await made();
      const base = Date.now();
      // S (the save began) < the pack-away's copy < R (the return) < F (the save's copy was published)
      await prisma.computerArchive.update({ where: { id: before.id }, data: { createdAt: new Date(base - 600_000) } });
      await prisma.computerArchive.update({ where: { id: during.id }, data: { createdAt: new Date(base - 300_000) } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', filesSaveBeganAt: new Date(base - 400_000), returnedAt: new Date(base - 200_000), filesSavedAt: new Date(base - 100_000) } });
      await coldStep(provider, new Date());
      // That save began before the return: it says nothing of the computer that came back, and neither copy is replaced by it
      expect(await prisma.computerArchive.count({ where: { id: { in: [before.id, during.id] }, state: 'verified' } })).toBe(2);
      // A save that began after the return replaces the copies made before it began, and the sweep's reading of it is its start, not when it was published
      const after = await made();
      await prisma.computerArchive.update({ where: { id: after.id }, data: { createdAt: new Date(base - 100_000) } });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { filesSaveBeganAt: new Date(base - 250_000), returnedAt: new Date(base - 280_000) } });
      await coldStep(provider, new Date());
      expect(await prisma.computerArchive.count({ where: { id: { in: [before.id, during.id] } } })).toBe(0);
      expect(await prisma.computerArchive.count({ where: { id: after.id, state: 'verified' } })).toBe(1);
    });

    it('the sweep drops nothing for a Brick that came back from cold storage and has not been saved plainly since: its copies are the ones it came from', async () => {
      const brick = await idleBrick();
      const copy = await storeArchive(brick.botId, new Response('copy').body as ReadableStream<Uint8Array>);
      await markVerified(copy.id, 5);
      // The save stamp is the one the pack-away wrote (before the return)
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', filesSavedAt: new Date(Date.now() + 60_000), filesSaveBeganAt: new Date(Date.now() + 30_000), returnedAt: new Date(Date.now() + 120_000) } });
      await coldStep(provider, new Date());
      expect(await prisma.computerArchive.count({ where: { id: copy.id, state: 'verified' } })).toBe(1);
    });

    it('a clean-up that looked at the computer before a return claimed it, and reaches the copy only after, takes nothing: the copy the return reads is not superseded under it', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const copy = await prisma.computerArchive.findFirstOrThrow({ where: { botId: brick.botId, state: 'verified' } });
      // The clean-up has looked at the Brick (cold, nobody returning) and at its copies; before it takes this one, a return claims the Brick and starts reading the copy
      const through = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let claimed = false;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
        if (!claimed) {
          claimed = true;
          await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'restoring', packStage: 'returning', packClaimId: 'return-2', packClaimedAt: new Date() } });
        }
        return through(...args);
      }) as never);
      let removed: number;
      try {
        removed = await pruneArchives(brick.botId, null, new Date(), 0);
      } finally {
        spy.mockRestore();
      }
      expect(claimed).toBe(true);
      expect(removed).toBe(0);
      expect(await prisma.computerArchive.count({ where: { id: copy.id, state: 'verified' } })).toBe(1);
      // The return is over: the same clean-up takes it
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'working', packStage: null, packClaimId: null, packClaimedAt: null } });
      expect(await pruneArchives(brick.botId, null, new Date(), 0)).toBe(1);
    });

    it('a replacement return cannot claim the Brick between the look and the removal: the removal holds the computer row until the machine is gone', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const create = provider.create.bind(provider);
      provider.create = async (botId) => {
        const machine = await create(botId);
        // Taken over and put back to cold, with no replacement yet: nobody holds the Brick when the cleanup looks
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', packStage: null, providerRef: null, packClaimId: 'took-over' } });
        return machine;
      };
      let claimTried: Promise<{ count: number }> | null = null;
      let claimAnswered = false;
      let answeredEarly: boolean | null = null;
      const remove = provider.remove.bind(provider);
      provider.remove = async (ref) => {
        // A replacement return tries to claim the Brick while the machine is being removed (it would be handed this very machine)
        claimTried = prisma.brickComputer
          .updateMany({ where: { botId: brick.botId, machine: 'cold', providerRef: null }, data: { machine: 'restoring', packStage: 'returning', packClaimId: 'replacement' } })
          .then((done) => { claimAnswered = true; return done; });
        await waitUntilBlockedOnLock();
        answeredEarly = claimAnswered;
        return remove(ref);
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      // It was not let in while the removal was still going on, and is let in after
      expect(answeredEarly).toBe(false);
      expect(claimTried).not.toBeNull();
      expect(await claimTried).toMatchObject({ count: 1 });
      expect(await row(brick.botId)).toMatchObject({ packClaimId: 'replacement' });
    });

    it('a return that lost its claim during the restore does not remove the half-restored computer the return that took over now holds', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const before = names().length;
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async (ref, source) => {
        await original(ref, source);
        await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { packClaimId: 'replacement' } });
        return { ok: false, reason: 'did not check out', ms: 1 };
      };
      await expect(bringBackFromCold(brick.botId, provider, NOW)).rejects.toMatchObject({ why: 'busy' });
      expect(names().slice(before)).not.toContain(`remove:fake-${brick.botId}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'restoring', providerRef: `fake-${brick.botId}`, packClaimId: 'replacement' });
    });

    it('the line that says a packed-away disk is gone is written only while the Brick is still cold: a return that claimed meanwhile keeps its own disk line as the newest', async () => {
      const brick = await idleBrick();
      const { recordKeptBytes } = await import('@/lib/computer-disk');
      expect(await recordKeptBytes({ botId: brick.botId, reason: 'made', machineBytes: 4_000_000_000, copyBytes: 0, now: new Date(NOW.getTime() - 60_000) })).toBe(true);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null, packStage: null } });
      const lines = () => prisma.meterEvent.count({ where: { botId: brick.botId, kind: 'stored_bytes' } });
      // The return claims the row and holds it while it makes its computer: the correction waits for it, then finds the Brick is not cold and writes nothing
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let claimed!: () => void;
      const claimedIt = new Promise<void>((resolve) => { claimed = resolve; });
      const returning = prisma.$transaction(async (tx) => {
        await tx.brickComputer.updateMany({ where: { botId: brick.botId, machine: 'cold' }, data: { machine: 'restoring', packStage: 'returning', packClaimId: 'return-1' } });
        claimed();
        await held;
      });
      await claimedIt;
      const settling = recordKeptBytes({ botId: brick.botId, reason: 'gone', machineBytes: null, copyBytes: 7, now: NOW, onlyWhileCold: true });
      // It has not finished while the return holds the row: the database shows it waiting on that row
      let settled = false;
      void settling.then(() => { settled = true; });
      await waitUntilBlockedOnLock();
      expect(settled).toBe(false);
      release();
      await returning;
      expect(await settling).toBe(true);
      expect(await lines()).toBe(1);
    });

    it('the line that says a packed-away disk is gone is still written when the Brick stays cold', async () => {
      const brick = await idleBrick();
      const { recordKeptBytes } = await import('@/lib/computer-disk');
      await recordKeptBytes({ botId: brick.botId, reason: 'made', machineBytes: 4_000_000_000, copyBytes: 0, now: new Date(NOW.getTime() - 60_000) });
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'cold', providerRef: null, packStage: null } });
      expect(await recordKeptBytes({ botId: brick.botId, reason: 'gone', machineBytes: null, copyBytes: 7, now: NOW, onlyWhileCold: true })).toBe(true);
      const lines = await prisma.meterEvent.findMany({ where: { botId: brick.botId, kind: 'stored_bytes' }, orderBy: [{ occurredAt: 'asc' }] });
      expect(lines.map((line) => Number(line.quantity))).toEqual([4_000_000_000, 7]);
    });

    it('the disk of a computer made for a return sorts after a correction the sweep wrote while the Brick was cold, even when the job started before that correction', async () => {
      const brick = await idleBrick();
      provider.disk = 4_000_000_000;
      expect(await packAway(brick.botId, provider, NOW)).toBe('packed');
      const { recordKeptBytes } = await import('@/lib/computer-disk');
      // The correction ran at a later time than the job's own start (the job's `now` is the day it was asked, which can be older than the sweep's clock)
      expect(await recordKeptBytes({ botId: brick.botId, reason: 'gone', machineBytes: null, copyBytes: 7, now: new Date(NOW.getTime() + DAY), onlyWhileCold: true })).toBe(true);
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Back' }, NOW);
      expect(started.ok && started.job.status).toBe('running');
      const newest = await prisma.meterEvent.findFirstOrThrow({ where: { botId: brick.botId, kind: 'stored_bytes' }, orderBy: [{ occurredAt: 'desc' }, { recordedAt: 'desc' }] });
      // The newest level counts the new computer's disk
      expect(Number(newest.quantity)).toBeGreaterThanOrEqual(4_000_000_000);
    });

    it('a second job that comes in while a machine is waking after an older-copy return keeps the day the files are from, even though the saved-copy date is later than that day', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const cameFrom = new Date(NOW.getTime() - 3 * DAY);
      // The newest copy (a day ago) stayed the saved-copy date; the older copy (3 days ago) was restored an hour ago and nothing was saved since
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'waking', providerRef: `fake-${brick.botId}`, olderCopyUsed: true, restoredFrom: cameFrom, filesSavedAt: new Date(NOW.getTime() - DAY), returnedAt: new Date(NOW.getTime() - 60 * 60_000) } });
      // The machine is `waking` with no start behind it (its wake is older than a start can take): this start wakes it
      await prisma.$executeRaw`UPDATE "brick_computers" SET "updated_at" = (NOW() AT TIME ZONE 'UTC') - INTERVAL '10 minutes' WHERE "bot_id" = ${brick.botId}`;
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Second' }, NOW);
      expect(started.ok && started.job.status).toBe('running');
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: true, restoredFrom: cameFrom });
    });

    it('that day is dropped once the files were saved after the return', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const cameFrom = new Date(NOW.getTime() - 3 * DAY);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'waking', providerRef: `fake-${brick.botId}`, olderCopyUsed: true, restoredFrom: cameFrom, filesSavedAt: new Date(NOW.getTime() - 10 * 60_000), returnedAt: new Date(NOW.getTime() - 60 * 60_000) } });
      // The machine is `waking` with no start behind it (its wake is older than a start can take): this start wakes it
      await prisma.$executeRaw`UPDATE "brick_computers" SET "updated_at" = (NOW() AT TIME ZONE 'UTC') - INTERVAL '10 minutes' WHERE "bot_id" = ${brick.botId}`;
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Third' }, NOW);
      expect(started.ok && started.job.status).toBe('running');
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', olderCopyUsed: false, restoredFrom: null });
    });

    it('cleans up a return a stopped server left: the half-restored computer is removed and the Brick is cold again', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      await prisma.brickComputer.update({ where: { botId: brick.botId }, data: { machine: 'restoring', packStage: 'returning', providerRef: 'half-1', packClaimedAt: new Date(NOW.getTime() - 3 * 60 * 60_000) } });
      const result = await coldStep(provider, NOW);
      expect(result.recovered).toBe(1);
      expect(names()).toEqual(expect.arrayContaining(['remove:half-1', 'confirmRemoved:half-1']));
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null, packStage: null });
    });
  });

  describe('deleting a Brick', () => {
    it('the final purge removes every cold copy with it, from the bucket too, and is tried again while one cannot be deleted', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      expect(bucket.objects.size).toBe(1);
      await prisma.brickPurge.create({ data: { botId: brick.botId, provider: 'fake', providerRef: null, machinePending: false, copyPending: true, nextTryAt: NOW } });
      const failing = { ...bucket.store, remove: async () => { throw new Error('the bucket is down'); } };
      setArchiveStoreForTests(failing);
      expect(await finishOutside(brick.botId, NOW)).toMatchObject({ done: false });
      expect(bucket.objects.size).toBe(1);
      setArchiveStoreForTests(bucket.store);
      expect(await finishOutside(brick.botId, new Date(NOW.getTime() + 60 * 60_000))).toMatchObject({ done: true });
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
      await prisma.brickPurge.deleteMany({ where: { botId: brick.botId } });
    });

    it('a purge is not finished while any copy row of the Brick remains: it is tried again, and finishes when none is left', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      await prisma.brickPurge.create({ data: { botId: brick.botId, provider: 'fake', providerRef: null, machinePending: false, copyPending: true, nextTryAt: NOW } });
      // A copy begins to be written while the purge deletes the others: its row did not exist when the rows were read
      let lateId = '';
      const removeObjects = bucket.store.remove.bind(bucket.store);
      setArchiveStoreForTests({
        ...bucket.store,
        remove: async (keys) => {
          await removeObjects(keys);
          const late = await prisma.computerArchive.create({ data: { botId: brick.botId, generation: 99, state: 'staging', objectKey: `computer-cold/${brick.botId}/99.${randomUUID()}.ubc` } });
          lateId = late.id;
        },
      });
      try {
        const first = await finishOutside(brick.botId, NOW);
        expect(first.done).toBe(false);
        expect(first.left).toContain('cold storage copies');
        expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(1);
        expect(await prisma.brickPurge.findUniqueOrThrow({ where: { botId: brick.botId } })).toMatchObject({ copyPending: true, doneAt: null });
      } finally {
        setArchiveStoreForTests(bucket.store);
      }
      // The next try finds the late row too and deletes it
      expect((await finishOutside(brick.botId, new Date(Date.now() + 61 * 60_000))).done).toBe(true);
      expect(await prisma.computerArchive.count({ where: { id: lateId } })).toBe(0);
      await prisma.brickPurge.deleteMany({ where: { botId: brick.botId } });
    });

    it('a write that stopped after a purge took its row leaves an object no row points at, and the sweep finds it once no write can still be running', async () => {
      const brick = await idleBrick();
      // The process dies after the check that let the copy publish: nothing it would have done after that (removing its objects) happens
      const real = bucket.store.remove.bind(bucket.store);
      let dead = false;
      setArchiveStoreForTests({
        ...bucket.store,
        put: async (finalKey, stagingKey, archive, mayPublish) => {
          const sealed = await bucket.store.put(finalKey, stagingKey, archive, async () => {
            const allowed = mayPublish ? await mayPublish() : true;
            // The purge deletes the writer's row right after the check (the process is gone before the copy and before any clean-up)
            await prisma.computerArchive.deleteMany({ where: { botId: brick.botId } });
            dead = true;
            return allowed;
          });
          return sealed;
        },
        remove: async (keys) => {
          if (dead) return; // the process is gone: it removes nothing
          return real(keys);
        },
      });
      try {
        await expect(storeArchive(brick.botId, new Response('half done').body as ReadableStream<Uint8Array>)).rejects.toBeDefined();
      } finally {
        setArchiveStoreForTests(bucket.store);
      }
      // An object with no row is left
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(1);
      const [key] = [...bucket.objects.keys()];
      // A young one may belong to a write that is still running: it is left
      bucket.written.set(key, new Date(NOW.getTime() - 5 * 60_000));
      expect(await removeStrayCopies(NOW)).toBe(0);
      expect(bucket.objects.size).toBe(1);
      // Old enough that no write can still be running: it goes
      bucket.written.set(key, new Date(NOW.getTime() - 2 * 60 * 60_000));
      expect(await removeStrayCopies(NOW)).toBe(1);
      expect(bucket.objects.size).toBe(0);
    });

    it('a purge is not done while an object is left that its writer could neither take back nor write a row for: found by listing the Brick’s part of the bucket, and removed once no write can still be running', async () => {
      const brick = await idleBrick();
      // The Brick is purged while its copy is written: the row is taken and the marker written right after the check that let it publish, and then the bucket
      // cannot delete the object and the database cannot write the record that would let a clean-up find it
      setArchiveStoreForTests({
        ...bucket.store,
        put: async (finalKey, stagingKey, archive, mayPublish) => {
          const sealed = await bucket.store.put(finalKey, stagingKey, archive, mayPublish);
          await prisma.computerArchive.deleteMany({ where: { botId: brick.botId } });
          await prisma.brickPurge.create({ data: { botId: brick.botId, provider: 'fake', providerRef: null, machinePending: false, copyPending: true, nextTryAt: NOW } });
          return sealed;
        },
        remove: async () => {
          throw new Error('the bucket is down');
        },
      });
      const upsert = jest.spyOn(prisma.computerArchive, 'upsert').mockRejectedValue(new Error('the database is down'));
      try {
        await expect(storeArchive(brick.botId, new Response('half done').body as ReadableStream<Uint8Array>)).rejects.toBeDefined();
      } finally {
        upsert.mockRestore();
        setArchiveStoreForTests(bucket.store);
      }
      // The object is in the bucket with no row anywhere: a purge that works from rows would call the Brick clear
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(1);
      const [key] = [...bucket.objects.keys()];
      // It may belong to a write that is still running: it is left, and the purge is not done
      bucket.written.set(key, new Date(NOW.getTime() - 5 * 60_000));
      const first = await finishOutside(brick.botId, NOW);
      expect(first).toMatchObject({ done: false });
      expect(first.left).toContain('cold storage copies');
      expect(bucket.objects.size).toBe(1);
      // Old enough that no write can still be running, but the bucket is still down: still not done, still there
      bucket.written.set(key, new Date(NOW.getTime() - 2 * 60 * 60_000));
      setArchiveStoreForTests({ ...bucket.store, remove: async () => { throw new Error('the bucket is down'); } });
      expect(await finishOutside(brick.botId, NOW)).toMatchObject({ done: false });
      setArchiveStoreForTests(bucket.store);
      expect(bucket.objects.size).toBe(1);
      // The bucket is back: it is removed, and only then is the Brick clear
      expect(await finishOutside(brick.botId, NOW)).toMatchObject({ done: true });
      expect(bucket.objects.size).toBe(0);
      await prisma.brickPurge.deleteMany({ where: { botId: brick.botId } });
    });

    it('the sweep leaves an old object alone while a row points at it', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      const [copy] = await verifiedArchives(brick.botId);
      bucket.written.set(copy.objectKey, new Date(NOW.getTime() - 5 * 60 * 60_000));
      expect(await removeStrayCopies(NOW)).toBe(0);
      expect(bucket.objects.has(copy.objectKey)).toBe(true);
    });

    it('the sweep removes the copies of a Brick that no longer has a computer record (a pack-away that met the purge)', async () => {
      const brick = await idleBrick();
      await storeArchive(brick.botId, new Response('left behind').body as ReadableStream<Uint8Array>);
      await prisma.brickComputer.delete({ where: { botId: brick.botId } });
      await coldStep(provider, NOW);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
    });

    it('a pack-away whose Brick was purged half way gives up quietly and removes only what it made', async () => {
      const brick = await idleBrick();
      const original = provider.restoreInto.bind(provider);
      provider.restoreInto = async (ref, source) => {
        await prisma.brickComputer.delete({ where: { botId: brick.botId } });
        return original(ref, source);
      };
      expect(await packAway(brick.botId, provider, NOW)).not.toBe('packed');
      expect(names()).toContain('remove:scratch-1');
      expect(names()).not.toContain(`remove:${brick.ref}`);
      // The copy it stored for a Brick that is gone is removed by the sweep
      await coldStep(provider, NOW);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
    });
  });

  describe('a deleted Brick while its Undo days run (the computer is removed only after a copy passes the restore check)', () => {
    const deleteNow = async (brick: { botId: string; personId: string }) => {
      const now = new Date();
      await deleteBrick(brick.botId, brick.personId, now);
      return now;
    };

    it('is packed at once, without waiting for the idle days, and the owner sees the day the provider’s copy of it went', async () => {
      const brick = await idleBrick(0);
      const now = await deleteNow(brick);
      expect((await coldStep(provider, now)).packed).toBe(1);
      expect(await row(brick.botId)).toMatchObject({ machine: 'cold', providerRef: null });
      expect(names()).toContain(`remove:${brick.ref}`);
      const [card] = (await listDeletedBricks(brick.personId, now)).filter((entry) => entry.id === brick.botId);
      expect(card.computerRemovedAt).not.toBeNull();
      // The two clocks are separate: Undo ends on its own date, the computer went on its own
      expect(card.goneAt).not.toBe(card.computerRemovedAt);
    });

    it('stays tracked and stopped when the copy does not pass the restore check: nothing is removed, and it is tried again after the wait', async () => {
      const brick = await idleBrick(0);
      const now = await deleteNow(brick);
      provider.restoreResults = [{ ok: false, reason: 'compare_failed', ms: 10 }];
      expect((await coldStep(provider, now)).packed).toBe(0);
      expect(names()).not.toContain(`remove:${brick.ref}`);
      expect(await row(brick.botId)).toMatchObject({ machine: 'stopped', providerRef: brick.ref, packFailures: 1 });
      expect((await listDeletedBricks(brick.personId, now)).find((entry) => entry.id === brick.botId)?.computerRemovedAt).toBeNull();
      provider.calls.length = 0;
      expect((await coldStep(provider, now)).packed).toBe(0);
      expect(provider.calls.some((call) => call.name === 'prepack')).toBe(false);
      expect((await coldStep(provider, new Date(Date.now() + 2 * 60 * 60_000))).packed).toBe(1);
    });

    it('Undo, then a job: the computer comes back from the copy on a fresh machine, with no old key or authority on it', async () => {
      const brick = await idleBrick(0);
      const now = await deleteNow(brick);
      await coldStep(provider, now);
      expect((await row(brick.botId)).machine).toBe('cold');
      expect(await undoBrickDelete(brick.botId, brick.personId, new Date())).not.toBeNull();
      provider.calls.length = 0;
      const started = await startJob({ botId: brick.botId, personId: brick.personId, title: 'Back again' }, new Date());
      expect(started.ok).toBe(true);
      expect(names().filter((call) => ['create', 'restoreInto'].includes(call.split(':')[0]))).toEqual([`create:${brick.botId}`, `restoreInto:fake-${brick.botId}`]);
      expect(await row(brick.botId)).toMatchObject({ machine: 'working', packStage: null });
    });

    it('the final purge removes the copies and the computer without making a new copy', async () => {
      const brick = await idleBrick(0);
      const now = await deleteNow(brick);
      await coldStep(provider, now);
      provider.calls.length = 0;
      await prisma.bot.update({ where: { id: brick.botId }, data: { goneAt: new Date(Date.now() - 1000) } });
      const purged = await purgeBrick(brick.botId, new Date());
      expect(['purged', 'books']).toContain(purged);
      if (purged === 'purged') await finishOutside(brick.botId, new Date());
      expect(names().filter((call) => ['prepack', 'streamFiles', 'makeScratch', 'restoreInto'].includes(call.split(':')[0]))).toEqual([]);
      expect(await prisma.computerArchive.count({ where: { botId: brick.botId } })).toBe(0);
      expect(bucket.objects.size).toBe(0);
    });
  });

  describe('the weekly restore drill', () => {
    it('restores one proved copy on a throwaway computer once a week, writes it down, and removes the computer', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      provider.calls.length = 0;
      expect(await restoreDrill(provider, NOW)).toBe('ok');
      expect(names()).toEqual(expect.arrayContaining(['makeScratch', 'remove:scratch-2', 'confirmRemoved:scratch-2']));
      expect(await prisma.computerColdRun.count({ where: { kind: 'drill', scratch: true, outcome: 'ok' } })).toBe(1);
      // Not again inside the week, and again after it
      expect(await restoreDrill(provider, new Date(Date.now() + 6 * DAY))).toBeNull();
      expect(await restoreDrill(provider, new Date(Date.now() + 8 * DAY))).toBe('ok');
      expect((await coldStatus()).lastDrill).toMatchObject({ ok: true });
    });

    it('says plainly when a stored copy cannot be restored, and the readiness page is not ready until it passes', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      provider.restoreResults = [{ ok: false, reason: 'damaged', ms: 1 }];
      expect(await restoreDrill(provider, new Date(Date.now() + 8 * DAY))).toBe('failed');
      // The run is written down as failed (not as a run that went fine), and the readiness page is not ready
      expect(await prisma.computerColdRun.count({ where: { kind: 'drill', outcome: 'failed' } })).toBe(1);
      expect((await coldStatus()).lastDrill).toMatchObject({ ok: false });
      const readiness = await computerReadiness();
      const cold = readiness.checks.find((check) => check.name === 'cold storage');
      expect(cold).toMatchObject({ ok: false });
      expect(cold?.detail).toContain('FAILED');
      expect(cold?.detail).toContain('1 computer packed away');
    });

    it('says so on the readiness page, and is not ready, when the cold storage status cannot be read', async () => {
      const spy = jest.spyOn(prisma.computerColdRun, 'findFirst').mockRejectedValue(new Error('the database is down') as never);
      try {
        const readiness = await computerReadiness();
        expect(readiness.checks.find((check) => check.name === 'cold storage')).toMatchObject({ ok: false, detail: 'The cold storage status could not be read' });
        expect(readiness.ready).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it('does nothing when there is no proved copy to restore', async () => {
      expect(await restoreDrill(provider, NOW)).toBeNull();
      expect(provider.calls.some((call) => call.name === 'makeScratch')).toBe(false);
    });
  });

  it('a computer packed away is as the owner is told: cold, with the day it was packed', async () => {
    const brick = await idleBrick();
    await packAway(brick.botId, provider, NOW);
    const view = await computerView(brick.botId, brick.personId, NOW);
    expect(view).toMatchObject({ machine: 'cold', olderCopyUsed: false });
    expect(view?.packedAt).toBeInstanceOf(Date);
    expect((await archiveById((await verifiedArchives(brick.botId))[0].id))?.state).toBe('verified');
  });

  it('the status sizes the storage by the bytes really kept, at the storage Limit, and counts the awake seconds measured', async () => {
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 50_000, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
    const brick = await idleBrick();
    provider.homeArchive = Buffer.alloc(2_000_000_000 / 1000, 1);
    await packAway(brick.botId, provider, NOW);
    const status = await coldStatus();
    expect(status.storedBytes).toBe(provider.homeArchive.length);
    // 2 MB at $0.05 a GB-month is rounded up to whole millionths of a dollar: 100 micros
    expect(status.storageMonthMicros).toBe(100);
    expect(status.last30Days.runs).toBeGreaterThan(0);
    expect(status.last30Days.scratchSeconds).toBeGreaterThanOrEqual(0);
  });
  // GPT money review O1b: a deletion that cannot finish keeps its record (never dropped to make the page look clean) and says how long it has waited, so a
  // slow bucket and one that has stopped accepting deletes can be told apart. Aged in whole hours here; the bucket is the in-memory one with `remove` refused.
  describe('the oldest deletion still waiting', () => {
    const HOUR = 3_600_000;
    const down = () => setArchiveStoreForTests({ ...bucket.store, remove: async () => { throw new Error('the bucket is down'); } });
    const copy = async (botId: string, generation: number, state: 'failed' | 'verified' | 'superseded', extra: { deletionSince?: Date | null } = {}) => {
      const id = randomUUID();
      const objectKey = `computer-cold/${botId}/${generation}.${id}.ubc`;
      bucket.objects.set(objectKey, Buffer.from('copy'));
      bucket.written.set(objectKey, new Date(NOW.getTime() - 40 * DAY));
      return prisma.computerArchive.create({ data: { id, botId, generation, state, objectKey, createdAt: new Date(NOW.getTime() - 40 * DAY), ...extra } });
    };

    it('says nothing is waiting when nothing is', async () => {
      expect(await storageDeletionsWaiting(NOW)).toEqual({ count: 0, oldestSince: null, ageMs: null, strayCopiesSince: null });
    });

    it('a copy whose object cannot be deleted keeps its row and counts from the FIRST try, not from the copy’s own age or the latest try', async () => {
      const brick = await idleBrick();
      const old = await copy(brick.botId, 1, 'failed');
      down();
      expect(await pruneArchives(brick.botId, null, NOW)).toBe(0);
      const waiting = await prisma.computerArchive.findUniqueOrThrow({ where: { id: old.id } });
      expect(waiting.state).toBe('superseded');
      expect(waiting.deletionSince?.toISOString()).toBe(NOW.toISOString());
      // Three hours and another failed try later: still one wait that began at the first try
      expect(await pruneArchives(brick.botId, null, new Date(NOW.getTime() + 3 * HOUR))).toBe(0);
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 3 * HOUR))).toEqual({ count: 1, oldestSince: NOW, ageMs: 3 * HOUR, strayCopiesSince: null });
      // The bucket comes back: the object and the row go, and nothing waits
      setArchiveStoreForTests(bucket.store);
      expect(await pruneArchives(brick.botId, null, new Date(NOW.getTime() + 4 * HOUR))).toBe(1);
      expect(bucket.objects.size).toBe(0);
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 4 * HOUR))).toMatchObject({ count: 0, ageMs: null });
    });

    it('the wait begins when the copy is taken for deletion, before its object is touched (a server that stops there leaves the time written)', async () => {
      const brick = await idleBrick();
      const old = await copy(brick.botId, 1, 'failed');
      let seenWhenDeleting: Date | null | undefined;
      setArchiveStoreForTests({ ...bucket.store, remove: async () => { seenWhenDeleting = (await prisma.computerArchive.findUnique({ where: { id: old.id } }))?.deletionSince; throw new Error('the bucket is down'); } });
      await pruneArchives(brick.botId, null, NOW);
      expect(seenWhenDeleting?.toISOString()).toBe(NOW.toISOString());
    });

    it('a copy left superseded by an older version, with no time written, begins its wait at the first try that fails', async () => {
      const brick = await idleBrick();
      const old = await copy(brick.botId, 1, 'superseded');
      expect(await storageDeletionsWaiting(NOW)).toMatchObject({ count: 0 });
      down();
      await pruneArchives(brick.botId, null, NOW);
      expect((await prisma.computerArchive.findUniqueOrThrow({ where: { id: old.id } })).deletionSince?.toISOString()).toBe(NOW.toISOString());
    });

    it('the oldest of several is the one read, and a purge that cannot delete marks every copy it tried', async () => {
      const brick = await idleBrick();
      const first = await copy(brick.botId, 1, 'verified');
      const second = await copy(brick.botId, 2, 'verified');
      down();
      await expect(deleteAllArchives(brick.botId, NOW)).rejects.toThrow('down');
      await expect(deleteAllArchives(brick.botId, new Date(NOW.getTime() + 2 * HOUR))).rejects.toThrow('down');
      const rows = await prisma.computerArchive.findMany({ where: { id: { in: [first.id, second.id] } } });
      expect(rows.map((row) => row.deletionSince?.toISOString())).toEqual([NOW.toISOString(), NOW.toISOString()]);
      // A younger one on another Brick does not hide the older wait
      const other = await idleBrick();
      await copy(other.botId, 1, 'failed', { deletionSince: new Date(NOW.getTime() + 5 * HOUR) });
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 6 * HOUR))).toEqual({ count: 3, oldestSince: NOW, ageMs: 6 * HOUR, strayCopiesSince: null });
    });

    it('a sweep for copies no row points at that cannot delete says since when, keeps where it was, and clears when it can', async () => {
      const key = 'computer-cold/0-z/9.' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12) + '.ubc';
      bucket.objects.set(key, Buffer.from('stray'));
      bucket.written.set(key, new Date(NOW.getTime() - 2 * HOUR));
      down();
      await expect(removeStrayCopies(NOW)).rejects.toThrow('down');
      await expect(removeStrayCopies(new Date(NOW.getTime() + 2 * HOUR))).rejects.toThrow('down');
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 2 * HOUR))).toEqual({ count: 0, oldestSince: NOW, ageMs: 2 * HOUR, strayCopiesSince: NOW });
      setArchiveStoreForTests(bucket.store);
      expect(await removeStrayCopies(new Date(NOW.getTime() + 3 * HOUR))).toBe(1);
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 3 * HOUR))).toMatchObject({ oldestSince: null, ageMs: null, strayCopiesSince: null });
      await prisma.appSetting.deleteMany({ where: { key: STRAY_CURSOR_KEY } });
    });

    it('a prune that read the row before a purge wrote its first failure keeps the earlier time: the wait is the database’s own, not the one read', async () => {
      const brick = await idleBrick();
      const old = await copy(brick.botId, 1, 'failed');
      const early = new Date(NOW.getTime() - 3 * HOUR);
      const real = prisma.brickComputer.findUnique.bind(prisma.brickComputer);
      // Between the prune's read of the rows and its guarded update, a purge writes down its own (earlier) first failure, leaving the row's state as it was
      const spy = jest.spyOn(prisma.brickComputer, 'findUnique').mockImplementationOnce(((args: never) =>
        prisma.computerArchive.update({ where: { id: old.id }, data: { deletionSince: early } }).then(() => real(args))) as never);
      down();
      try {
        expect(await pruneArchives(brick.botId, null, NOW)).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect((await prisma.computerArchive.findUniqueOrThrow({ where: { id: old.id } })).deletionSince).toEqual(early);
      expect(await storageDeletionsWaiting(NOW)).toMatchObject({ count: 1, oldestSince: early, ageMs: 3 * HOUR });
    });

    it('when the stray-sweep state cannot be read the status says so (never "nothing waits"), while a sweep pass still goes on from the top and writes nothing it cannot check', async () => {
      const key = 'computer-cold/0-z/9.' + '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12) + '.ubc';
      bucket.objects.set(key, Buffer.from('stray'));
      bucket.written.set(key, new Date(NOW.getTime() - 2 * HOUR));
      down();
      await expect(removeStrayCopies(NOW)).rejects.toThrow('down');
      await expect(removeStrayCopies(new Date(NOW.getTime() + 2 * HOUR))).rejects.toThrow('down');
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 2 * HOUR))).toMatchObject({ strayCopiesSince: NOW });
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const realFind = prisma.appSetting.findUnique.bind(prisma.appSetting);
      // Only the stray-sweep row cannot be read; everything else the readiness page reads works
      const unreadable = jest.spyOn(prisma.appSetting, 'findUnique').mockImplementation(((args: { where: { key: string } }) => (args.where.key === STRAY_CURSOR_KEY ? Promise.reject(new Error('the database is busy')) : realFind(args as never))) as never);
      try {
        // The status caller is told: an overdue failure that cannot be read is not "no wait"
        await expect(storageDeletionsWaiting(new Date(NOW.getTime() + 30 * HOUR))).rejects.toThrow('busy');
        const readiness = (await computerReadiness()).checks.find((one) => one.name === 'storage deletions');
        expect(readiness).toMatchObject({ ok: false, detail: 'The deletions waiting in storage could not be read' });
        // Cursor recovery is tolerant: the pass lists from the top and deletes, but writes nothing (it cannot tell whether a newer pass wrote since)
        setArchiveStoreForTests(bucket.store);
        expect(await removeStrayCopies(new Date(NOW.getTime() + 30 * HOUR))).toBe(1);
      } finally {
        unreadable.mockRestore();
        quiet.mockRestore();
      }
      // The failure written before is still there, not cleared by a pass that could not read it
      expect(await storageDeletionsWaiting(new Date(NOW.getTime() + 30 * HOUR))).toMatchObject({ strayCopiesSince: NOW });
      await prisma.appSetting.deleteMany({ where: { key: STRAY_CURSOR_KEY } });
    });

    it('an older pass that finishes after a newer one wrote a failure never clears that failure or moves the cursor back', async () => {
      for (const name of ['a', 'b', 'c', 'd']) bucket.objects.set(`computer-cold/0-${name}/other.txt`, Buffer.from(name));
      setStrayPassForTests(2);
      const real = bucket.store.list;
      let overtaken = false;
      // While the older pass is listing, a newer pass records a failure and has already moved the cursor on
      setArchiveStoreForTests({
        ...bucket.store,
        list: async (prefix, max, startAfter) => {
          if (!overtaken) {
            overtaken = true;
            await prisma.appSetting.upsert({ where: { key: STRAY_CURSOR_KEY }, create: { key: STRAY_CURSOR_KEY, value: { after: 'computer-cold/0-d/other.txt', failingSince: NOW.toISOString() } }, update: { value: { after: 'computer-cold/0-d/other.txt', failingSince: NOW.toISOString() } } });
          }
          return real(prefix, max, startAfter);
        },
      });
      try {
        await removeStrayCopies(new Date(NOW.getTime() + HOUR));
        // The older pass looked at the first page only: what it wrote does not replace the newer state
        expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: STRAY_CURSOR_KEY } })).value).toEqual({ after: 'computer-cold/0-d/other.txt', failingSince: NOW.toISOString() });
        expect(await storageDeletionsWaiting(new Date(NOW.getTime() + HOUR))).toMatchObject({ strayCopiesSince: NOW });
      } finally {
        setStrayPassForTests(20_000);
        setArchiveStoreForTests(bucket.store);
        await prisma.appSetting.deleteMany({ where: { key: STRAY_CURSOR_KEY } });
      }
    });

    it('the readiness page shows how long, is still ready inside a day, and is not ready once a deletion has waited longer than a day', async () => {
      const brick = await idleBrick();
      const old = await copy(brick.botId, 1, 'superseded', { deletionSince: new Date() });
      const check = async () => (await computerReadiness()).checks.find((one) => one.name === 'storage deletions');
      expect(await check()).toMatchObject({ ok: true, detail: expect.stringMatching(/^1 copy deletion waiting; the oldest for \d+ min$/) });
      await prisma.computerArchive.update({ where: { id: old.id }, data: { deletionSince: new Date(Date.now() - 5 * HOUR) } });
      expect(await check()).toMatchObject({ ok: true, detail: '1 copy deletion waiting; the oldest for 5 hours' });
      await prisma.computerArchive.update({ where: { id: old.id }, data: { deletionSince: new Date(Date.now() - 50 * HOUR) } });
      const stalled = await check();
      expect(stalled).toMatchObject({ ok: false });
      expect(stalled?.detail).toBe('1 copy deletion waiting; the oldest for 2 days: the bucket may have stopped accepting deletes');
      expect((await computerReadiness()).ready).toBe(false);
      await prisma.computerArchive.deleteMany({ where: { id: old.id } });
      expect(await check()).toMatchObject({ ok: true, detail: 'No deletion is waiting in storage' });
    });

    it('the sweep tells the team once a deletion has waited more than a day, and not again until some hours later', async () => {
      const brick = await idleBrick();
      await copy(brick.botId, 1, 'superseded', { deletionSince: new Date(NOW.getTime() - STORAGE_DELETION_ALERT_MS + HOUR) });
      down();
      (Sentry.captureMessage as jest.Mock).mockClear();
      await coldStep(provider, NOW);
      expect(Sentry.captureMessage).not.toHaveBeenCalledWith(expect.stringContaining('deletion of stored computer copies'), expect.anything());
      const later = new Date(NOW.getTime() + 2 * HOUR);
      await coldStep(provider, later);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(expect.stringContaining('deletion of stored computer copies has waited more than a day'), expect.objectContaining({ level: 'warning', extra: expect.objectContaining({ waiting: 1 }) }));
      const times = () => (Sentry.captureMessage as jest.Mock).mock.calls.filter((call) => String(call[0]).includes('deletion of stored computer copies')).length;
      expect(times()).toBe(1);
      await coldStep(provider, new Date(later.getTime() + HOUR));
      expect(times()).toBe(1);
      await coldStep(provider, new Date(later.getTime() + 7 * HOUR));
      expect(times()).toBe(2);
    });
  });

  describe('the first return, for an older Orbit running beside this one or after a rollback (CodeRabbit on #1104, architecture findings A to C)', () => {
    /** What Orbit 0.5.7 writes to take a computer for packing, word for word: no proof, no count, no look at the Brick. */
    const oldClaim = (botId: string) =>
      prisma.$executeRaw`UPDATE "brick_computers" SET "machine" = 'packing', "pack_stage" = 'claimed', "pack_previous" = "machine", "pack_claimed_at" = now(), "pack_claim_id" = ${randomUUID()} WHERE "bot_id" = ${botId} AND "machine" IN ('resting', 'working', 'stopped') AND "pack_stage" IS NULL`;
    const unprove = () => prisma.appSetting.deleteMany({ where: { key: 'cold-first-proof' } });
    const deleteIt = (botId: string) => prisma.bot.update({ where: { id: botId }, data: { deletedAt: new Date(), goneAt: new Date(Date.now() + 7 * DAY), enabled: false } });
    const pendingOf = (botId: string) => prisma.appSetting.findUnique({ where: { key: coldProofPendingKey(botId) } });
    const proofRow = () => prisma.appSetting.findUnique({ where: { key: 'cold-first-proof' } });
    const returnOf = (botId: string, returnedAt: Date, extra: { olderCopyUsed?: boolean; machine?: string; lastWorkedAt?: Date } = {}) =>
      prisma.brickComputer.update({ where: { botId }, data: { returnedAt, olderCopyUsed: extra.olderCopyUsed ?? false, ...(extra.machine ? { machine: extra.machine } : {}), ...(extra.lastWorkedAt ? { lastWorkedAt: extra.lastWorkedAt } : {}) } });
    const markerFor = (botId: string, returnedAt: Date | null) =>
      prisma.appSetting.upsert({ where: { key: coldProofPendingKey(botId) }, create: { key: coldProofPendingKey(botId), value: { at: NOW.toISOString(), archive: 'a', ...(returnedAt ? { returnedAt: returnedAt.toISOString() } : {}) } }, update: { value: { at: NOW.toISOString(), archive: 'a', ...(returnedAt ? { returnedAt: returnedAt.toISOString() } : {}) } } });
    const consume = (botId: string) => prisma.$transaction((tx) => consumePendingProof(tx, botId));
    /**
     * A transaction that takes the lock the 0.5.8 claim takes first and keeps it until `release`. `ready` fulfils when the lock is held and REJECTS as soon as the transaction fails (it cannot start, or the statement
     * fails), so a test that waits for it reports the database error instead of running into Jest's timeout.
     */
    const holdLock = (take: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown> = (tx) => (tx as typeof prisma).$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('cold-first-proof', 0))`) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held!: () => void;
      let broke!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        held = resolve;
        broke = reject;
      });
      const done = prisma.$transaction(async (tx) => {
        await take(tx);
        held();
        await gate;
      });
      done.catch((error) => broke(error));
      return { ready, release, done };
    };

    it('A: before a return is proved the claim of an older packer is refused for an idle Brick, for a second Brick, and goes through for the one deleted Brick; with the proof it goes through', async () => {
      await unprove();
      const idle = await idleBrick();
      expect(await oldClaim(idle.botId)).toBe(0);
      expect(await row(idle.botId)).toMatchObject({ machine: 'resting', packStage: null });
      // A deleted Brick's computer, one at a time
      const first = await idleBrick();
      const second = await idleBrick();
      await deleteIt(first.botId);
      await deleteIt(second.botId);
      expect(await oldClaim(first.botId)).toBe(1);
      expect(await row(first.botId)).toMatchObject({ machine: 'packing' });
      expect(await oldClaim(second.botId)).toBe(0);
      expect(await row(second.botId)).toMatchObject({ machine: 'resting' });
      // Once a return is proved it is the packer's own rule again
      await provenReturn();
      expect(await oldClaim(idle.botId)).toBe(1);
      expect(await row(idle.botId)).toMatchObject({ machine: 'packing' });
    });

    it('A: a proof that names no return does not open the claim either, and 0.5.8 itself still packs a deleted Brick and, once proved, an idle one', async () => {
      await prisma.appSetting.update({ where: { key: 'cold-first-proof' }, data: { value: { at: NOW.toISOString(), botId: 'old' } } });
      const idle = await idleBrick();
      expect(await coldReturnProven()).toBe(false);
      expect(await oldClaim(idle.botId)).toBe(0);
      const gone = await idleBrick(0);
      const now = new Date();
      await deleteBrick(gone.botId, gone.personId, now);
      expect(await packAway(gone.botId, provider, now)).toBe('packed');
      await prisma.appSetting.update({ where: { key: 'cold-first-proof' }, data: { value: { at: NOW.toISOString(), botId: 'test', returnedAt: NOW.toISOString() } } });
      expect(await packAway(idle.botId, provider, now)).toBe('packed');
    });

    it('A: the guard only tries the lock the 0.5.8 claim holds: an older packer that finds it taken gets 0 rows at once instead of waiting, and goes through when it is free', async () => {
      await unprove();
      const gone = await idleBrick();
      await deleteIt(gone.botId);
      // What the 0.5.8 claim does first, in a transaction that stays open
      const taken = holdLock();
      try {
        await taken.ready;
        const claim = oldClaim(gone.botId);
        const outcome = await Promise.race([claim, new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 1500))]);
        expect(outcome).toBe(0);
        expect(await row(gone.botId)).toMatchObject({ machine: 'resting' });
      } finally {
        taken.release();
        await taken.done.catch(() => undefined);
      }
      expect(await oldClaim(gone.botId)).toBe(1);
    });

    it('A: the claim of 0.5.8 inside its own transaction, which holds the lock, is not refused by the guard (the lock is the same session\'s)', async () => {
      await unprove();
      const gone = await idleBrick(0);
      const now = new Date();
      await deleteBrick(gone.botId, gone.personId, now);
      expect(await packAway(gone.botId, provider, now)).toBe('packed');
    });

    it('A: a proof whose returnedAt is not a moment proves nothing, here or in the code, and a deleted Brick whose Undo days are over is not claimed', async () => {
      await prisma.appSetting.update({ where: { key: 'cold-first-proof' }, data: { value: { at: NOW.toISOString(), botId: 'x', returnedAt: 'junk' } } });
      expect(await coldReturnProven()).toBe(false);
      const idle = await idleBrick();
      expect(await oldClaim(idle.botId)).toBe(0);
      await unprove();
      const over = await idleBrick();
      await deleteIt(over.botId);
      await prisma.bot.update({ where: { id: over.botId }, data: { goneAt: new Date(Date.now() - 1000) } });
      expect(await oldClaim(over.botId)).toBe(0);
      await prisma.bot.update({ where: { id: over.botId }, data: { goneAt: new Date(Date.now() + DAY) } });
      expect(await oldClaim(over.botId)).toBe(1);
    });

    it('A: a test that waits for the lock of the claim hears of a setup that failed at once (not after the timeout)', async () => {
      const taken = holdLock(async () => {
        throw new Error('the lock query broke');
      });
      const outcome = await Promise.race([taken.ready.then(() => 'ready', (error) => (error as Error).message), new Promise<string>((resolve) => setTimeout(() => resolve('timed out'), 1500))]);
      expect(outcome).toBe('the lock query broke');
      taken.release();
      await taken.done.catch(() => undefined);
    });

    it('B: two Bricks that become ready together, both having read a proof that names no return, leave the first valid proof in place (the second write is conditional on what it read)', async () => {
      const first = await idleBrick();
      const second = await idleBrick();
      const at = new Date(NOW.getTime() - 5000);
      await prisma.appSetting.update({ where: { key: 'cold-first-proof' }, data: { value: { at: NOW.toISOString(), botId: 'from-a-leftover-marker' } } });
      for (const brick of [first, second]) {
        await markerFor(brick.botId, at);
        await returnOf(brick.botId, at);
      }
      let secondRead!: () => void;
      const secondHasRead = new Promise<void>((resolve) => (secondRead = resolve));
      let firstDone!: () => void;
      const firstFinished = new Promise<void>((resolve) => (firstDone = resolve));
      // Each transaction reads the proof once, and then waits: the first for the second to have read it too, the second for the first to be written and committed
      const reading = (tx: unknown, after: () => Promise<void>) => {
        let waited = false;
        return new Proxy(tx as typeof prisma, {
          get(target, key, receiver) {
            if (key !== 'appSetting') return Reflect.get(target, key, receiver);
            return new Proxy(target.appSetting, {
              get(model, name) {
                if (name !== 'findUnique') return Reflect.get(model, name);
                return async (...args: unknown[]) => {
                  const answer = await (model.findUnique as (...a: unknown[]) => Promise<unknown>)(...args);
                  if (!waited && (args[0] as { where?: { key?: string } })?.where?.key === 'cold-first-proof') {
                    waited = true;
                    await after();
                  }
                  return answer;
                };
              },
            });
          },
        });
      };
      const one = prisma.$transaction((tx) => consumePendingProof(reading(tx, () => secondHasRead) as never, first.botId));
      one.then(firstDone, firstDone);
      const two = prisma.$transaction((tx) =>
        consumePendingProof(
          reading(tx, async () => {
            secondRead();
            await firstFinished;
          }) as never,
          second.botId,
        ),
      );
      await Promise.all([one, two]);
      expect((await proofRow())!.value).toMatchObject({ botId: first.botId, returnedAt: at.toISOString() });
      expect(await pendingOf(second.botId)).toBeNull();
    });

    it('C: markers that cannot settle yet do not keep the ones behind them from being looked at: the sweep goes on from where it stopped and starts again at the end', async () => {
      await unprove();
      await prisma.appSetting.deleteMany({ where: { key: { startsWith: 'cold-proof-pending:' } } });
      // With no marker the sweep's place is back at the start: what an earlier test left behind decides nothing here
      await settlePendingProofs();
      const returnedAt = new Date(NOW.getTime() - 60_000);
      const bricks = [await idleBrick(), await idleBrick(), await idleBrick(), await idleBrick()].sort((a, b) => (a.botId < b.botId ? -1 : 1));
      // The first three are still being made ready; the one with the LAST key was made ready by a worker that does not write the proof
      for (const brick of bricks.slice(0, 3)) {
        await returnOf(brick.botId, returnedAt, { machine: 'waking', lastWorkedAt: new Date(NOW.getTime() - 120_000) });
        await markerFor(brick.botId, returnedAt);
      }
      const ready = bricks[3];
      await returnOf(ready.botId, returnedAt, { machine: 'working', lastWorkedAt: new Date(NOW.getTime() - 1000) });
      await markerFor(ready.botId, returnedAt);
      // Two at a time: the same two would be read for ever if every sweep began at the first key
      for (let sweeps = 0; sweeps < 4 && !(await coldReturnProven()); sweeps++) await settlePendingProofs(2);
      expect(await coldReturnProven()).toBe(true);
      expect((await proofRow())!.value).toMatchObject({ botId: ready.botId });
      // The ones still waiting were kept
      for (const brick of bricks.slice(0, 3)) expect(await pendingOf(brick.botId)).not.toBeNull();
    });

    it('C: when the sweep has reached the last key it starts again at the first (a marker behind it that was not ready then is looked at again)', async () => {
      await unprove();
      await prisma.appSetting.deleteMany({ where: { key: { startsWith: 'cold-proof-pending:' } } });
      // With no marker the sweep's place is back at the start: what an earlier test left behind decides nothing here
      await settlePendingProofs();
      const returnedAt = new Date(NOW.getTime() - 60_000);
      const bricks = [await idleBrick(), await idleBrick(), await idleBrick()].sort((a, b) => (a.botId < b.botId ? -1 : 1));
      for (const brick of bricks) {
        await returnOf(brick.botId, returnedAt, { machine: 'waking', lastWorkedAt: new Date(NOW.getTime() - 120_000) });
        await markerFor(brick.botId, returnedAt);
      }
      // A sweep that looks at every marker: none is ready, all stay, and the next one goes on after the last key
      expect(await settlePendingProofs(100)).toBe(0);
      // The computer with the FIRST key is made ready by an older Orbit now: only starting again from the first key can see it
      await returnOf(bricks[0].botId, returnedAt, { machine: 'working', lastWorkedAt: new Date(NOW.getTime() - 1000) });
      expect(await settlePendingProofs(2)).toBe(1);
      expect(await coldReturnProven()).toBe(true);
      expect((await proofRow())!.value).toMatchObject({ botId: bricks[0].botId });
    });

    it('C: the sweep looks at the pending proofs in the order of their keys', async () => {
      await unprove();
      const bricks = [await idleBrick(), await idleBrick(), await idleBrick()];
      for (const brick of bricks) await markerFor(brick.botId, new Date(NOW.getTime() - 60_000));
      const queried = jest.spyOn(prisma.appSetting, 'findMany');
      try {
        await settlePendingProofs();
        const call = queried.mock.calls.find((args) => JSON.stringify(args[0]?.where ?? {}).includes('cold-proof-pending:'));
        expect(call?.[0]?.orderBy).toEqual({ key: 'asc' });
      } finally {
        queried.mockRestore();
      }
    });

    it('B: the proof a return leaves belongs to that return: it carries the moment the row says, and the start that makes the computer ready writes the proof from it', async () => {
      const brick = await idleBrick();
      await packAway(brick.botId, provider, NOW);
      await unprove();
      provider.failNext.ready = true;
      await startJob({ botId: brick.botId, personId: brick.personId, title: 'Wake up' }, NOW).catch(() => null);
      const pending = (await pendingOf(brick.botId))!;
      const returned = (await row(brick.botId)).returnedAt!;
      expect((pending.value as { returnedAt: string }).returnedAt).toBe(returned.toISOString());
      expect((await startJob({ botId: brick.botId, personId: brick.personId, title: 'Again' }, new Date(NOW.getTime() + 60_000))).ok).toBe(true);
      expect(await coldReturnProven()).toBe(true);
      expect((await proofRow())!.value).toMatchObject({ botId: brick.botId, returnedAt: returned.toISOString() });
    });

    it('B: a return by another worker after the pending proof was written (the computer packed again and brought back by an older Orbit, on the newest copy or an older one) makes it prove nothing, and it is taken back', async () => {
      const brick = await idleBrick();
      await unprove();
      const mine = new Date(NOW.getTime() - 60_000);
      await markerFor(brick.botId, mine);
      // The older Orbit's return wrote its own moment, on the newest copy
      await returnOf(brick.botId, new Date(NOW.getTime() + 1000));
      await consume(brick.botId);
      expect(await coldReturnProven()).toBe(false);
      expect(await proofRow()).toBeNull();
      expect(await pendingOf(brick.botId)).toBeNull();
      // And one that used the older copy, even with the moment unchanged
      await markerFor(brick.botId, mine);
      await returnOf(brick.botId, mine, { olderCopyUsed: true });
      await consume(brick.botId);
      expect(await coldReturnProven()).toBe(false);
      expect(await pendingOf(brick.botId)).toBeNull();
      // A pending proof that names no return (written before it was tied to one) proves nothing either
      await markerFor(brick.botId, null);
      await consume(brick.botId);
      expect(await coldReturnProven()).toBe(false);
      expect(await pendingOf(brick.botId)).toBeNull();
      // CONTROL: the return it was written with, on the newest copy, does prove
      await markerFor(brick.botId, mine);
      await returnOf(brick.botId, mine, { olderCopyUsed: false });
      await consume(brick.botId);
      expect(await coldReturnProven()).toBe(true);
    });

    it('B: a proof written before it was tied to a return does not count and is written again by the next real return; one that names its return is never overwritten', async () => {
      const brick = await idleBrick();
      const at = new Date(NOW.getTime() - 5000);
      await prisma.appSetting.update({ where: { key: 'cold-first-proof' }, data: { value: { at: NOW.toISOString(), botId: 'from-a-leftover-marker' } } });
      expect(await coldReturnProven()).toBe(false);
      await markerFor(brick.botId, at);
      await returnOf(brick.botId, at);
      await consume(brick.botId);
      expect((await proofRow())!.value).toMatchObject({ botId: brick.botId, returnedAt: at.toISOString() });
      expect(await coldReturnProven()).toBe(true);
      // A second return does not replace it
      const other = await idleBrick();
      await markerFor(other.botId, at);
      await returnOf(other.botId, at);
      await consume(other.botId);
      expect((await proofRow())!.value).toMatchObject({ botId: brick.botId });
      expect(await pendingOf(other.botId)).toBeNull();
    });

    it('C: the sweep writes the proof for a return that an older Orbit made ready (the computer works, after that return), takes back another return\'s, and leaves one that is still being made ready', async () => {
      await unprove();
      const ready = await idleBrick();
      const waking = await idleBrick();
      const staleOne = await idleBrick();
      const returnedAt = new Date(NOW.getTime() - 60_000);
      // Made ready by a worker that does not write the proof: working, after the return
      await returnOf(ready.botId, returnedAt, { machine: 'working', lastWorkedAt: new Date(NOW.getTime() - 1000) });
      await markerFor(ready.botId, returnedAt);
      await returnOf(waking.botId, returnedAt, { machine: 'waking', lastWorkedAt: new Date(NOW.getTime() - 120_000) });
      await markerFor(waking.botId, returnedAt);
      await returnOf(staleOne.botId, new Date(NOW.getTime() + 5000), { machine: 'working' });
      await markerFor(staleOne.botId, returnedAt);
      await coldStep(provider, NOW);
      expect(await pendingOf(staleOne.botId)).toBeNull();
      expect(await pendingOf(waking.botId)).not.toBeNull();
      expect(await pendingOf(ready.botId)).toBeNull();
      expect(await coldReturnProven()).toBe(true);
      expect((await proofRow())!.value).toMatchObject({ botId: ready.botId, returnedAt: returnedAt.toISOString() });
    });

    it('C: the sweep does not prove from a computer that worked BEFORE the return (a wake that failed, whether or not it was stopped after), but does from one that was made ready and then stopped by its owner', async () => {
      await unprove();
      const early = await idleBrick();
      const failedThenStopped = await idleBrick();
      const readyThenStopped = await idleBrick();
      const returnedAt = new Date(NOW.getTime() - 60_000);
      await returnOf(early.botId, returnedAt, { machine: 'working', lastWorkedAt: new Date(NOW.getTime() - 120_000) });
      await markerFor(early.botId, returnedAt);
      await returnOf(failedThenStopped.botId, returnedAt, { machine: 'stopped', lastWorkedAt: new Date(NOW.getTime() - 120_000) });
      await markerFor(failedThenStopped.botId, returnedAt);
      expect(await settlePendingProofs()).toBe(0);
      expect(await coldReturnProven()).toBe(false);
      expect(await pendingOf(early.botId)).not.toBeNull();
      expect(await pendingOf(failedThenStopped.botId)).not.toBeNull();
      // Made ready (working after the return), then turned off before the sweep came: stopping changes neither moment
      await returnOf(readyThenStopped.botId, returnedAt, { machine: 'stopped', lastWorkedAt: new Date(NOW.getTime() - 1000) });
      await markerFor(readyThenStopped.botId, returnedAt);
      expect(await settlePendingProofs()).toBe(1);
      expect(await coldReturnProven()).toBe(true);
      expect((await proofRow())!.value).toMatchObject({ botId: readyThenStopped.botId, returnedAt: returnedAt.toISOString() });
    });
  });
});

describe('which failures are about the way to a copy and which are about the copy', () => {
  it.each([['unreachable'], ['timeout'], ['dns'], ['http_401'], ['http_403'], ['http_429'], ['http_500'], ['http_503']])('%s is the way', (reason) => {
    expect(isWayFailure(reason)).toBe(true);
  });
  it.each([['http_404'], ['sha_mismatch'], ['checksum'], ['unreadable'], ['unpack'], ['compare'], ['differs_12'], ['download'], ['cut_short'], ['finish_outside_not_confirmed'], [''], [null], [undefined]])('%s is not', (reason) => {
    expect(isWayFailure(reason as string | null | undefined)).toBe(false);
  });
});
