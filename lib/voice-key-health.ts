import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { startOfMonth } from '@/lib/ai-keys';
import { decryptApiKey } from '@/lib/encryption';
import { checkVoiceKeyWithCompany } from '@/lib/voice-key-check';
import { isOwnSpeechAdapter, loadOwnSpeechServer } from '@/lib/voice-own-server';
import { voiceKeyVersion } from '@/lib/voice-key-version';
import { RUN_STALE_MS, heldStamp, overdue, whileHeld } from '@/lib/key-recheck';
import { FAILED_REPLIES_TO_DOWN, RECHECK_MS, REFUSED_IN_A_ROW_TO_DOWN, judgeFailedReply, type DownReason, type ReplyVerdict } from '@/lib/ai-key-health';
import { reportFailure } from '@/lib/report-failure';

/**
 * Is a person's voice key working (#749), and what do its bots do while it isn't: they carry on in text until it is back (the
 * owner can move a bot to Universe AI's voice in its profile; nothing switches by itself). The same rules as a text key
 * (lib/ai-key-health.ts): a key the provider rejects, or that is out of credit or has lost its model, is Down at once; other
 * failed calls count and two in a row mark it Down. A Down key is tried again at most every 5 minutes, and only when a bot
 * needs it: the bot server's next spoken turn is the try (lib/bot-voice.ts hands out one at a time), and it switches back as
 * soon as a call works. A 402 or 403 can be about the words of that one call, so Orbit asks the company about the key first,
 * with the free call used when it was added: nothing is heard or spoken. That is the only call Orbit makes to a provider here.
 * The free call can't show everything, so several such refusals of one job in a row also mark the key Down.
 * Server providers are never touched: they have no owner and no health.
 */
export type { DownReason };

/** What the bot server saw when it used a key: it worked (with the bot it spoke for, when it says), or it failed with the HTTP status the provider answered (none: a dropped connection or a timeout). */
export type VoiceCallOutcome = ({ ok: true; botId?: string } | { ok: false; status?: number; rejected?: boolean }) & { keyVersion?: string };

export interface VoiceKeyHealth {
  status: 'working' | 'down';
  downSince: string | null;
  downReason: DownReason | null;
}

const asDownReason = (value: string | null): DownReason =>
  value === 'rejected' || value === 'errors' || value === 'credit' || value === 'model' ? value : 'stopped';

export const healthOf = (row: { downSince: Date | null; downReason: string | null }): VoiceKeyHealth => ({
  status: row.downSince ? 'down' : 'working',
  downSince: row.downSince ? row.downSince.toISOString() : null,
  downReason: row.downSince ? asDownReason(row.downReason) : null,
});

const personal = (id: string) => ({ id, ownerId: { not: null } });

/** The job a call was for: a key that does both is judged per job, so one job working does not hide the other failing. */
export type VoicePart = 'recognition' | 'speech';
const counter = (part: VoicePart) => (part === 'recognition' ? 'failedRecognition' : 'failedSpeech');
const refusals = (part: VoicePart) => (part === 'recognition' ? 'refusedRecognition' : 'refusedSpeech');
const refusedAt = (part: VoicePart) => (part === 'recognition' ? 'refusedRecognitionAt' : 'refusedSpeechAt');
const otherPart = (part: VoicePart): VoicePart => (part === 'recognition' ? 'speech' : 'recognition');
/** Whether a Down key is Down for this job. */
export const downFor = (row: { downSince: Date | null; downPart: string | null }, part: VoicePart) =>
  Boolean(row.downSince) && (!row.downPart || row.downPart === part);
/**
 * A Down key with no `downPart` is one of two: the provider turned the whole key away, or each job failed by itself
 * (`downEachSince` names that outage by when it began). After the second, a job that works leaves the key Down for the other
 * only. An older Orbit reads both as the whole key, which holds it back, and never writes `downEachSince`: an outage it starts
 * has another beginning.
 */
const eachByItself = (row: { downSince: Date | null; downPart: string | null; downEachSince: Date | null }) =>
  !row.downPart && !!row.downSince && row.downEachSince?.getTime() === row.downSince.getTime();
/** What a change to one job starts again from; the other job's runs stay as they are. */
const runsOf = (part: VoicePart) => ({ [counter(part)]: 0, [refusals(part)]: 0, checkClaim: null });

/** Why each job failed, kept while the key is Down for both by themselves: the one that comes back last keeps its own words. */
const reasonOf = (part: VoicePart) => (part === 'recognition' ? 'downReasonRecognition' : 'downReasonSpeech');

/** Down for the other job, and now this one has failed too: each by itself, so each comes back by itself. */
async function downForBoth(tx: Pick<Prisma.TransactionClient, 'voiceProvider'>, where: Prisma.VoiceProviderWhereInput, part: VoicePart, reason: DownReason, now: Date) {
  const other = { AND: [where, { downSince: { not: null }, downPart: otherPart(part) }] };
  const row = await tx.voiceProvider.findFirst({ where: other, select: { downSince: true, downReason: true } });
  if (!row) return;
  await tx.voiceProvider.updateMany({ where: { AND: [other, { downSince: row.downSince }] }, data: { downPart: null, downEachSince: row.downSince, downReason: reason, [reasonOf(part)]: reason, [reasonOf(otherPart(part))]: row.downReason, ...NO_RUNS, healthCheckedAt: now } });
}
/** Every run of a key, over: what a change of its state starts again from. */
const NO_RUNS = { failedRecognition: 0, failedSpeech: 0, refusedRecognition: 0, refusedSpeech: 0, checkClaim: null };

/**
 * One voice reply a key paid for this month (UTC, the month a text key's usage uses), for the bot that spoke. A bot that is gone
 * is not counted, and counting never fails the report that carries it.
 */
async function countVoiceReply(providerId: string, botId: string, now: Date) {
  try {
    await prisma.voiceKeyUsage.upsert({
      where: { providerId_botId_month: { providerId, botId, month: startOfMonth(now) } },
      create: { providerId, botId, month: startOfMonth(now), replies: 1 },
      update: { replies: { increment: 1 } },
    });
  } catch (error) {
    // A bot that doesn't exist (P2003) was never this key's to count
    if ((error as { code?: unknown })?.code !== 'P2003') { console.error('[VoiceKeys] Could not count the voice reply:', error instanceof Error ? error.message : 'unknown'); reportFailure('lib/voice-key-health', '[VoiceKeys] Could not count the voice reply', error); }
  }
}

type SavedKey = { adapter: string; apiKeyEncrypted: string | null; endpoint: string | null; region: string | null };

/**
 * Marks a Working key Down, once. `part` is the job whose calls failed, null when the provider turned the whole key away.
 * `asRead` limits it to the key as it was asked about: one replaced meanwhile is not marked for the old one.
 */
async function markDown(id: string, reason: DownReason, part: VoicePart | null, now: Date, only: Prisma.VoiceProviderWhereInput = {}, db: Pick<Prisma.TransactionClient, 'voiceProvider'> = prisma): Promise<boolean> {
  const flipped = await db.voiceProvider.updateMany({
    where: { ...personal(id), ...only, downSince: null },
    data: { downSince: now, downReason: reason, downPart: part, downEachSince: null, ...(part ? runsOf(part) : NO_RUNS), healthCheckedAt: now },
  });
  return flipped.count > 0;
}

/** Whether the company (or the person's own speech server) turns the saved key away. No answer, or any other answer, is not a no. */
async function turnedAway(row: SavedKey): Promise<boolean> {
  let apiKey = '';
  try {
    if (row.apiKeyEncrypted) apiKey = decryptApiKey(row.apiKeyEncrypted);
  } catch {
    return false;
  }
  const checked = isOwnSpeechAdapter(row.adapter)
    ? await loadOwnSpeechServer(row.endpoint, apiKey)
    : await checkVoiceKeyWithCompany(row.adapter, apiKey, row.region ?? undefined, row.endpoint ?? undefined);
  return !checked.ok && checked.reason === 'refused';
}

/** Counts one refusal of this job on the key `where` finds. A run whose last one is a day old is over, whatever the other job does. */
async function countRefusal(tx: Pick<Prisma.TransactionClient, 'voiceProvider'>, where: Prisma.VoiceProviderWhereInput, part: VoicePart, now: Date): Promise<number> {
  await tx.voiceProvider.updateMany({ where: { AND: [where, { [refusedAt(part)]: { lt: new Date(now.getTime() - RUN_STALE_MS) } }] }, data: { [refusals(part)]: 0 } });
  return (await tx.voiceProvider.updateMany({ where, data: { [refusals(part)]: { increment: 1 }, [refusedAt(part)]: now } })).count;
}

/** A transaction that has to know first whether the named bot uses the key for this job: it is asked outside, and run again. */
const NEEDS_PROOF = 'needs-proof';

/**
 * Runs `work` with what is known of the named bot using this key for this job, asking only when the key's state turns out to need it.
 * A bot that can't be looked up is not proven to use it.
 */
async function withProof<T>(servesJob: () => Promise<boolean>, known: boolean, work: (proven: boolean | null) => Promise<T | typeof NEEDS_PROOF>): Promise<T> {
  const ask = () => servesJob().catch((error: unknown) => {
    console.error('[VoiceKeys] Could not look up the Brick a report named:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/voice-key-health', '[VoiceKeys] Could not look up the Brick a report named', error);
    return false;
  });
  const done = await work(known ? await ask() : null);
  if (done !== NEEDS_PROOF) return done;
  return (await work(await ask())) as T;
}

/**
 * A call answered 402 or 403, which may be about the words that were to be spoken or heard. The refusal counts toward a run for
 * this job, against the key's state as the counting transaction holds it, and a long enough run takes the job Down. On a Working
 * key the key is also asked about, at most once in RECHECK_MS, and goes Down if it is turned away. While the key is Down for the
 * other job, only a bot that uses it for this one adds to the run: that count would stop the job still being served.
 */
async function refusedCall(id: string, part: VoicePart, row: SavedKey & { downSince: Date | null; downPart: string | null }, status: number, now: Date, servesJob: () => Promise<boolean>) {
  const asRead = { adapter: row.adapter, apiKeyEncrypted: row.apiKeyEncrypted, endpoint: row.endpoint, region: row.region };
  const where = { ...personal(id), ...asRead };
  const working = { ...where, downSince: null };
  const run = refusals(part);
  const reason: DownReason = status === 402 ? 'credit' : 'errors';
  // Counted before the company is waited for, so a call that works meanwhile clears this one with the rest. On the key as it was read:
  // a report about a key edited since adds nothing to the new one's run.
  // The key's row is held, so the job is counted, and taken Down by a long enough run, against the state it really has. In the same
  // transaction the refusals since a call last worked are named (a call that works clears the name): the name read is the one this
  // refusal joined. A check is claimed, and counts, only while the key still carries it
  const counted = await withProof(servesJob, !!row.downSince && row.downPart === otherPart(part), (proven) => prisma.$transaction(async (tx) => {
    if ((await tx.voiceProvider.updateMany({ where, data: { [counter(part)]: { increment: 0 } } })).count === 0) return null;
    const is = await tx.voiceProvider.findFirst({ where, select: { downSince: true, downPart: true } });
    if (!is) return null;
    if (is.downSince) {
      if (is.downPart !== otherPart(part)) return { state: 'down' as const };
      if (proven === null) return NEEDS_PROOF;
      if (!proven) return null;
      const other = { ...where, downSince: { not: null }, downPart: is.downPart };
      await countRefusal(tx, other, part, now);
      if (await tx.voiceProvider.findFirst({ where: { AND: [other, { [run]: { gte: REFUSED_IN_A_ROW_TO_DOWN } }] }, select: { id: true } })) await downForBoth(tx, where, part, reason, now);
      return null;
    }
    // Every refusal claims a check or finds one claimed minutes ago, so a check time this old means nothing was refused since
    await tx.voiceProvider.updateMany({ where: { ...working, healthCheckedAt: { lt: new Date(now.getTime() - RUN_STALE_MS) } }, data: { refusedRecognition: 0, refusedSpeech: 0, checkClaim: null, healthCheckedAt: overdue(now) } });
    await countRefusal(tx, working, part, now);
    if (await markDown(id, reason, part, now, { ...asRead, [run]: { gte: REFUSED_IN_A_ROW_TO_DOWN } }, tx)) return null;
    await tx.voiceProvider.updateMany({ where: { ...working, checkClaim: null }, data: { checkClaim: randomUUID() } });
    const claim = (await tx.voiceProvider.findFirst({ where: working, select: { checkClaim: true } }))?.checkClaim;
    return claim ? { state: 'working' as const, claim } : null;
  }));
  if (!counted) return;
  if (counted.state === 'down') {
    // A Down key's try that got one starts its wait again, and a 402 says why it is Down now. It does not take the whole key
    // Down: the other job working would then mark it Working, though the job it is Down for still fails.
    // On the key and the outage as this report read them: a key edited since, or an outage that began since, is not its to change
    if (!row.downSince) return;
    const data = { healthCheckedAt: now, ...(status === 402 ? { downReason: 'credit', [reasonOf(part)]: 'credit' } : {}) };
    await prisma.voiceProvider.updateMany({ where: { ...where, downSince: row.downSince, OR: [{ downPart: null }, { downPart: part }] }, data });
    return;
  }
  const { claim } = counted;
  // The refusal is counted. A failure from here on is only logged: answering the report with an error would invite it to be
  // sent again, and the same call counted twice
  try {
    if (!(await servesJob())) {
      // No check times this run, so the refusal itself says when the last one was: a check stays due
      await prisma.voiceProvider.updateMany({ where: { ...working, OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: overdue(now) } }] }, data: { healthCheckedAt: overdue(now) } });
      return;
    }
    const held = { at: heldStamp(now) };
    const claimed = await prisma.voiceProvider.updateMany({
      where: { ...working, checkClaim: claim, OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }] },
      data: { healthCheckedAt: held.at },
    });
    if (claimed.count === 0) return;
    const move = async (from: Date, to: Date) => (await prisma.voiceProvider.updateMany({ where: { id, healthCheckedAt: from }, data: { healthCheckedAt: to } })).count > 0;
    try {
      // Only while this claim still stands: after a call that worked, or a key that went Down and came back, the answer no longer counts
      if (await whileHeld(held, move, () => turnedAway(row))) await markDown(id, 'rejected', null, now, { ...asRead, healthCheckedAt: held.at, checkClaim: claim });
    } finally {
      await move(held.at, now);
    }
  } catch (error) {
    console.error('[VoiceKeys] The check after a refused call failed:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/voice-key-health', '[VoiceKeys] The check after a refused call failed', error);
  }
}

type OutageRead = { downSince: Date | null; downPart: string | null; downEachSince: Date | null; recoveredRecognition: number; recoveredSpeech: number };

/**
 * How often this job has come back while the other kept the key Down. `downSince` is one for the whole key, so it does not
 * tell this job's outage from one that began after such a return.
 */
const recovered = (part: VoicePart) => (part === 'recognition' ? 'recoveredRecognition' : 'recoveredSpeech');

/**
 * A call that worked: this job's runs are over, and the outage this report read ends for it. The other job can change the key
 * while the report is on its way, so what the key is Down for is read with its row held.
 */
async function recordWorkingCall(key: OutageRead & { id: string }, part: VoicePart, asRead: Prisma.VoiceProviderWhereInput, now: Date) {
  const where = { AND: [personal(key.id), asRead] };
  const counted = [{ [counter(part)]: { gt: 0 } }, { [refusals(part)]: { gt: 0 } }];
  // A check still out, for either job, was asked about a key that has worked since, so its claim goes in the same write
  const over = (db: Pick<Prisma.TransactionClient, 'voiceProvider'>) =>
    db.voiceProvider.updateMany({ where: { AND: [where, { downSince: null, OR: [...counted, { checkClaim: { not: null } }] }] }, data: { [counter(part)]: 0, [refusals(part)]: 0, checkClaim: null } });
  if (!key.downSince) {
    if ((await over(prisma)).count > 0) return;
    // Nothing to clear, or the other job took the key Down meanwhile and this one's runs still stand
    if (!(await prisma.voiceProvider.findFirst({ where: { AND: [where, { downSince: { not: null } }] }, select: { id: true } }))) return;
  }
  await prisma.$transaction(async (tx) => {
    // Both jobs can report at once, so the row is held and they are taken one after the other
    if ((await tx.voiceProvider.updateMany({ where, data: { failedSpeech: { increment: 0 } } })).count === 0) return;
    const is = await tx.voiceProvider.findFirst({ where, select: { downSince: true, downPart: true, downEachSince: true, downReasonRecognition: true, downReasonSpeech: true, recoveredRecognition: true, recoveredSpeech: true } });
    if (!is) return;
    if (!is.downSince) {
      await over(tx);
      return;
    }
    if (!downFor(is, part)) {
      // The key stays Down for the other job; this one's failures and refusals in a row are over
      await tx.voiceProvider.updateMany({ where: { AND: [where, { OR: counted }] }, data: { [counter(part)]: 0, [refusals(part)]: 0 } });
      return;
    }
    // Only an outage of this job that the report read is its to end: one that began while it was on its way is newer word
    if (!downFor(key, part) || is.downSince.getTime() !== key.downSince!.getTime() || is[recovered(part)] !== key[recovered(part)]) return;
    const turnedWhole = (row: OutageRead) => !row.downPart && !eachByItself(row);
    // ...nor is a refusal of the whole key that arrived since
    if (turnedWhole(is) && !turnedWhole(key)) return;
    const outage = { AND: [where, { downSince: is.downSince }] };
    if (eachByItself(is)) {
      // This job works again; the key stays Down for the other one
      const stillWhy = is[reasonOf(otherPart(part))];
      await tx.voiceProvider.updateMany({ where: outage, data: { downPart: otherPart(part), downEachSince: null, ...(stillWhy ? { downReason: stillWhy } : {}), ...runsOf(part), [recovered(part)]: { increment: 1 } } });
    } else {
      // A Down key is Working again when the job that failed works; a key the provider turned away whole, when any job does
      await tx.voiceProvider.updateMany({ where: outage, data: { downSince: null, downReason: null, downPart: null, downEachSince: null, ...(is.downPart ? runsOf(part) : NO_RUNS), healthCheckedAt: now } });
    }
  });
}

/**
 * What the bot server reports after using a key for one job: a call that worked, or one that failed. Returns the key's health
 * now, or null when it is not a person's key.
 */
export async function reportVoiceKeyCall(
  id: string,
  part: VoicePart,
  outcome: VoiceCallOutcome,
  now = new Date(),
  /**
   * Whether the bot the report names uses this key for this job. Only then is the company asked about the key (a check spends a call
   * on it), and only then does a report count against the job still served while the key is Down for the other.
   */
  servesJob: () => Promise<boolean> = async () => true,
): Promise<VoiceKeyHealth | null> {
  const key = await prisma.voiceProvider.findFirst({ where: personal(id), select: { id: true, downSince: true, downReason: true, downPart: true, downEachSince: true, recoveredRecognition: true, recoveredSpeech: true, adapter: true, apiKeyEncrypted: true, endpoint: true, region: true } });
  if (!key) return null;
  if (outcome.ok && part === 'speech' && outcome.botId) await countVoiceReply(id, outcome.botId, now);
  // A call made before the key or its address was edited says nothing about the key as it is now
  if (outcome.keyVersion !== undefined && outcome.keyVersion !== voiceKeyVersion(key)) return healthOf(key);
  if (outcome.ok) {
    // What follows is written on the key as it was read: one edited since keeps its own state and runs
    const asRead = { adapter: key.adapter, apiKeyEncrypted: key.apiKeyEncrypted, endpoint: key.endpoint, region: key.region };
    await recordWorkingCall(key, part, asRead, now);
  } else if (outcome.status === 402 || outcome.status === 403) {
    await refusedCall(id, part, key, outcome.status, now, servesJob);
  } else {
    // A speech call's 404 is the voice that bot named (the voice is chosen per bot), not the key: it never takes the key Down
    const verdict: ReplyVerdict = part === 'speech' && outcome.status === 404 && !outcome.rejected ? { counts: false } : judgeFailedReply(outcome.status, outcome.rejected);
    // Written on the key as it was read, so an edit that lands meanwhile is never marked for what the old one did
    const asRead = { adapter: key.adapter, apiKeyEncrypted: key.apiKeyEncrypted, endpoint: key.endpoint, region: key.region };
    if (verdict.counts && verdict.down) {
      // A missing model is that job's alone (each job has its own model): the other job goes on
      const only = verdict.down === 'model' ? part : null;
      await markDown(id, verdict.down, only, now, asRead);
      // Already Down: a failed try starts the wait again, and a clearer reason replaces a vaguer one
      await prisma.voiceProvider.updateMany({ where: { ...personal(id), ...asRead, downSince: { not: null }, ...(only ? { downPart: only } : {}) }, data: { downReason: verdict.down, downPart: only, downEachSince: null, healthCheckedAt: now } });
      // Down for the other job and now this job's model is missing too: neither works, so the whole key is Down
      if (only) {
        // ...and a try of a key already Down for both, or whole, starts the wait again
        await prisma.voiceProvider.updateMany({ where: { ...personal(id), ...asRead, downSince: { not: null }, downPart: null }, data: { healthCheckedAt: now, [reasonOf(only)]: verdict.down } });
        // Only a bot that uses the key for this job can take it down beside the other one, as with a refusal or a failed reply
        await withProof(servesJob, !!key.downSince && key.downPart === otherPart(only), (proven) => prisma.$transaction(async (tx) => {
          const where = { ...personal(id), ...asRead };
          if ((await tx.voiceProvider.updateMany({ where, data: { [counter(only)]: { increment: 0 } } })).count === 0) return;
          const is = await tx.voiceProvider.findFirst({ where, select: { downSince: true, downPart: true } });
          if (!is?.downSince || is.downPart !== otherPart(only)) return;
          if (proven === null) return NEEDS_PROOF;
          if (proven) await downForBoth(tx, where, only, verdict.down!, now);
        }));
      }
    } else if (verdict.counts) {
      // A failed try restarts the wait only for the job the key is Down for (or a key turned away whole): the other job
      // failing now and then does not push that job's next try back
      await prisma.voiceProvider.updateMany({
        where: { ...personal(id), ...asRead, downSince: { not: null }, OR: [{ downPart: null }, { downPart: part }] },
        data: { healthCheckedAt: now },
      });
      // Counted once, on whichever the key is now, with its row held: a recovery can't land between choosing and counting
      await withProof(servesJob, !!key.downSince && key.downPart === otherPart(part), (proven) => prisma.$transaction(async (tx) => {
        const where = { ...personal(id), ...asRead };
        if ((await tx.voiceProvider.updateMany({ where, data: { [counter(part)]: { increment: 0 } } })).count === 0) return;
        const is = await tx.voiceProvider.findFirst({ where, select: { downSince: true, downPart: true } });
        // Down for this job already, or whole: there is nothing left to count
        if (!is || (is.downSince && is.downPart !== otherPart(part))) return;
        // Down for the other job: only a bot that uses the key for this one can add to what would stop it too
        if (is.downSince && proven === null) return NEEDS_PROOF;
        if (is.downSince && !proven) return;
        await tx.voiceProvider.updateMany({ where, data: { [counter(part)]: { increment: 1 } } });
        const long = { AND: [where, { [counter(part)]: { gte: FAILED_REPLIES_TO_DOWN } }] };
        if (!(await tx.voiceProvider.findFirst({ where: long, select: { id: true } }))) return;
        // Down for the other job while this one is still served: two in a row take it Down as well
        if (is.downSince) await downForBoth(tx, where, part, 'errors', now);
        else await tx.voiceProvider.updateMany({ where: { AND: [where, { downSince: null }] }, data: { downSince: now, downReason: 'errors', downPart: part, downEachSince: null, ...runsOf(part), healthCheckedAt: now } });
      }));
    }
  }
  try {
    const row = await prisma.voiceProvider.findUnique({ where: { id }, select: { downSince: true, downReason: true } });
    return row ? healthOf(row) : null;
  } catch (error) {
    // A refused call is already counted: an error answer would invite the report to be sent again and counted twice, so the
    // health as it was read is answered instead
    if (outcome.ok || (outcome.status !== 402 && outcome.status !== 403)) throw error;
    console.error('[VoiceKeys] Could not read the key after a refused call:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/voice-key-health', '[VoiceKeys] Could not read the key after a refused call', error);
    return healthOf(key);
  }
}

/** Whether a Down key may be tried now: its wait is over, or its owner asked for a try. */
export const tryIsDue = (row: { downSince: Date | null; healthCheckedAt: Date | null }, now = new Date()) =>
  Boolean(row.downSince) && (!row.healthCheckedAt || row.healthCheckedAt.getTime() < now.getTime() - RECHECK_MS);

/**
 * Hands out the one try a Down key gets every 5 minutes: true for the caller that may use it, false for everyone else until
 * the wait is over. A key that isn't Down needs no try.
 */
export async function claimVoiceKeyTry(id: string, now = new Date()): Promise<boolean> {
  const claimed = await prisma.voiceProvider.updateMany({
    where: { ...personal(id), downSince: { not: null }, OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }] },
    data: { healthCheckedAt: now },
  });
  return claimed.count > 0;
}

/** The owner asks for a try now: the next bot that needs the key is allowed one, without waiting out the 5 minutes. */
export async function askForVoiceKeyTry(ownerId: string, id: string): Promise<boolean> {
  const asked = await prisma.voiceProvider.updateMany({ where: { id, ownerId, downSince: { not: null } }, data: { healthCheckedAt: null } });
  return asked.count > 0;
}
