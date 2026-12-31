import { Prisma } from '@prisma/client';
import { acceptCheckResult, type CheckOutcome } from '@/lib/discover';
import { isNeedsChangesReason } from '@/lib/discover-reasons';
import { acceptShowcaseWords, isShowcaseWords } from '@/lib/showcase-words';
import { acceptCollection } from './collections';
import { inspectSubject, hasVerdict } from './content';
import { combineSlotVerdicts, StaleHandover } from './outcome';
import type { CommittedVerdict } from './subject-gate';
import type { DecisionSlotId, Modality, Verdict } from './types';

type Tx = Prisma.TransactionClient;
type Question = Pick<CommittedVerdict, 'subjectRef' | 'fingerprint'>;

export async function seenClaim(tx: Tx, answer: CommittedVerdict) {
  const row = await tx.decisionReceipt.findUnique({ where: { jobId: answer.jobId } });
  if (!row) return false;
  if (row.slot !== answer.slot || row.fingerprint !== answer.fingerprint || row.subjectRef !== answer.subjectRef) throw new StaleHandover();
  return row.claim >= answer.claim;
}

// Claim locks in the engine protect one job. This transaction lock also orders the two slots
// of the same version, even when neither has a receipt yet. It is never taken by slot changes.
async function lockQuestion(tx: Tx, question: Question) {
  const { subjectRef, fingerprint } = question;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('decision_subject'), hashtext(${subjectRef}))`;
  const current = await inspectSubject(tx, subjectRef, 'live');
  return current.eligible && !current.held && current.fingerprint === fingerprint;
}

const epochOf = (fingerprint: string) => Number(fingerprint.split('.')[0]);

/** Called only for a locked, exhausted live job without a verdict. Failure is never a veto
 * and cannot undo a previous answer after a route change or an interrupted acknowledgement. */
export async function failSubject(tx: Tx, subjectRef: string, fingerprint: string, reason: 'check_unavailable' | 'coverage_missing' = 'check_unavailable') {
  if (!(await lockQuestion(tx, { subjectRef, fingerprint })) || await hasVerdict(tx, subjectRef, fingerprint)) return false;
  const id = subjectRef.slice(2);
  const epoch = epochOf(fingerprint);
  if (subjectRef.startsWith('c:')) return acceptCollection(tx, id, epoch, 'cant_verify', false);
  if (isShowcaseWords(subjectRef)) return acceptShowcaseWords(tx, subjectRef, epoch, 'cant_verify', false);
  const result = await acceptCheckResult({ listingId: id, epoch, outcome: { kind: 'cant_verify', reason } }, undefined, { tx });
  return result.accepted;
}

function sameDecision(a: Verdict, b: Verdict) {
  return a.kind === b.kind && a.reasonCode === b.reasonCode && a.shelf === b.shelf && a.severity === b.severity;
}

function outcomeOf(verdict: Verdict): CheckOutcome {
  // A doubt is no finding (the page was only partly read, or the model could not say): the maker is never told it broke a rule
  if (verdict.kind === 'not_listed' && verdict.reasonCode === 'doubt') return { kind: 'cant_verify', reason: 'coverage_missing' };
  if (verdict.kind === 'not_listed') {
    return { kind: 'needs_changes', reason: isNeedsChangesReason(verdict.reasonCode) ? verdict.reasonCode : 'policy' };
  }
  return { kind: 'pass', shelfId: verdict.shelf };
}

/** The caller has fenced this job and Live revision inside tx. Match the stored answer as well
 * as the token, so a watching job, different subject or substituted payload has no write path. */
export async function commitReceipt(tx: Tx, answer: CommittedVerdict, contains: Modality[]) {
  const { jobId, slot, claim, subjectRef, fingerprint, verdict } = answer;
  const question = { subjectRef, fingerprint };
  const job = await tx.decisionJob.findUnique({ where: { id: jobId } });
  if (!job || job.mode !== 'live' || job.slot !== slot || job.subjectRef !== subjectRef || job.fingerprint !== fingerprint ||
      !job.verdict || !sameDecision(job.verdict as unknown as Verdict, verdict) ||
      (verdict.kind !== 'eligible' && verdict.kind !== 'not_listed') ||
      (slot === 'picture-check' && !contains.includes('image'))) throw new StaleHandover();

  if (!(await lockQuestion(tx, question))) throw new StaleHandover();
  const previous = await tx.decisionReceipt.findMany({ where: question });
  const old = previous.find(row => row.slot === slot);
  if (old && old.jobId !== jobId) throw new StaleHandover();
  if (old && old.claim >= claim) return;

  // Another slot's receipt counts only while its job still holds that very verdict. A requeue (promote, roll back) clears the verdict from the
  // job and asks the new route; the old answer must not decide in the meantime. The job rows are share-locked, so that clearing cannot slip in
  // between this read and the write below (it waits for this transaction).
  const others = previous.filter(row => row.slot !== slot);
  const held = others.length
    ? await tx.$queryRaw<{ id: string; mode: string; verdict: unknown }[]>`
        SELECT id, mode, verdict FROM decision_jobs WHERE id IN (${Prisma.join(others.map(row => row.jobId))}) ORDER BY id FOR SHARE`
    : [];
  const stands = (row: (typeof previous)[number]) => {
    const job = held.find(j => j.id === row.jobId);
    return !!job && job.mode === 'live' && !!job.verdict && sameDecision(job.verdict as Verdict, row.verdict as unknown as Verdict);
  };
  const slots: Partial<Record<DecisionSlotId, Verdict>> = {};
  const settled: Partial<Record<DecisionSlotId, Verdict>> = {};
  for (const row of previous) {
    settled[row.slot as DecisionSlotId] = row.verdict as unknown as Verdict;
    if (row.slot === slot || stands(row)) slots[row.slot as DecisionSlotId] = row.verdict as unknown as Verdict;
  }
  const applied = previous.some(row => row.applied);
  // What the listing shows now is what every stored receipt said; what is decided next counts only the answers that still stand
  const before = combineSlotVerdicts(contains, settled);
  slots[slot] = verdict;
  const next = combineSlotVerdicts(contains, slots);
  const waiting = next.kind === 'wait';
  if (!waiting && next.kind !== 'eligible' && next.kind !== 'not_listed') throw new StaleHandover();
  if ((applied && !sameDecision(before, next) && !(before.kind === 'not_listed' && next.kind === 'not_listed' && !old)) || (!applied && !waiting)) {
    if (applied && !old?.applied) throw new StaleHandover();
    const id = subjectRef.slice(2);
    const epoch = epochOf(fingerprint);
    const state = next.kind === 'eligible' ? 'public' : 'needs_changes';
    if (subjectRef.startsWith('c:')) {
      if (waiting || !(await acceptCollection(tx, id, epoch, state, applied))) throw new StaleHandover();
    } else if (isShowcaseWords(subjectRef)) {
      // A doubt is no finding: organisers are not told their words broke a rule, and they are asked about again
      const answer = next.kind === 'not_listed' && next.reasonCode === 'doubt' ? 'cant_verify' : state;
      if (waiting || !(await acceptShowcaseWords(tx, subjectRef, epoch, answer, applied))) throw new StaleHandover();
    } else {
      const result = await acceptCheckResult({ listingId: id, epoch, outcome: outcomeOf(next) }, undefined, {
        tx, ...(applied ? { replace: { jobId, claim, fingerprint, waitForPicture: waiting } } : {}),
      });
      if (!result.accepted) throw new StaleHandover();
    }
  }

  // An equal verdict on a higher claim advances only the high-water mark. No duplicate
  // publication time, shelf write or listing log row. No submitted content in the receipt.
  if (applied === waiting && previous.length) {
    await tx.decisionReceipt.updateMany({ where: question, data: { applied: !waiting } });
  }
  const data = { claim, verdict: { ...verdict }, applied: !waiting };
  await tx.decisionReceipt.upsert({ where: { jobId }, create: { ...question, jobId, slot, ...data }, update: data });
}
