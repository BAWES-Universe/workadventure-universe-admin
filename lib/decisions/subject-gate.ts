import { prisma } from '@/lib/db';
import { inspectSubject, readSubject } from './content';
import { StaleHandover } from './outcome';
import { commitReceipt, seenClaim } from './receipt';
import { decisionStoreFor } from './store-prisma';
import type { DecisionStore } from './store';
import type { DecisionSlotId, DecisionSubject, Verdict } from '@/lib/decisions/types';

/**
 * The ONLY way content reaches the engine. Whoever lists things on Discover (the listing core, a later piece) implements
 * this: `load` answers for one version only if it is publicly On Discover, and refuses everything else with a reason. A team
 * Library copy, a Just-you or link-only item, a held one a person is reviewing and anything the gate was not told about
 * never become a DecisionSubject, so there is no path for them into a provider.
 */
export type GateRefusal = 'not_on_discover' | 'team_library' | 'private' | 'gone' | 'not_authorized';

export type GateLoad = { ok: true; subject: DecisionSubject } | { ok: false; reason: GateRefusal };

/**
 * `shadow` is a Candidate watching: real On-Discover content is sent to a route that is not live yet. That must be on the consent and data record
 * before the gate is wired (docs/decisions/README.md), and the gate loads it only where that authorization allows.
 */
export type GatePurpose = 'live' | 'shadow';

export interface GateCurrent {
  /** Still permitted for this purpose right now (the permission check before anything is committed): for a live job, still waiting for its answer; for a watching one, still On Discover. */
  eligible: boolean;
  /** The version as it is now: a different one than the check began with makes the answer stale. */
  fingerprint: string;
  held: boolean;
}

export interface CommittedVerdict {
  jobId: string;
  /** The claim the worker handing this over took (it only goes up, and it goes up again whenever the job is moved by anyone but that worker). */
  claim: number;
  /** The route (revision) the verdict came from: the job must still be pinned to it when the verdict is written. */
  revisionId: string;
  slot: DecisionSlotId;
  subjectRef: string;
  fingerprint: string;
  verdict: Verdict;
}

export interface SubjectGate {
  load(subjectRef: string, purpose: GatePurpose): Promise<GateLoad>;
  /**
   * Asked with the same purpose as `load`: a Candidate's watching job may be given an answer for a version that is already listed (it only reads
   * it and logs), where a live job on that same version is not eligible any more (it was already answered).
   */
  recheck(subjectRef: string, purpose: GatePurpose): Promise<GateCurrent>;
  /**
   * Hands a live verdict (eligible or not_listed) to whoever lists things. Required: a gate that cannot take a verdict must not be given
   * versions to check, because a job would otherwise end as done with nothing delivered.
   *
   * The hand-over is AT LEAST ONCE: a worker that dies after this succeeds, or whose call outlasts its deadline, is followed by another
   * that hands the same job over again. So this must be idempotent on (jobId, claim); and a job decided again under a newer route is handed over
   * again with a HIGHER claim, which replaces the older verdict for that job. (The job record ends with the same verdict only when the new decision
   * commits; if the version left Discover or the new route keeps failing, the listing keeps the earlier verdict and the job ends stale or failed.)
   *
   * It must also be FENCED at the point of writing: inside the same transaction that writes the verdict, call `engine.verifyHandOver(committed,
   * decisionStoreFor(tx))` and write nothing (throw) when it says no. That check requires the route to still be the slot's live one and takes a share lock on the job row and the slot row, so a promote, a roll
   * back or a re-claim cannot slip in between the check and the write. A check made earlier, or by the engine alone, cannot close that window.
   */
  commit(committed: CommittedVerdict): Promise<void>;
}

/** Refusing fixture for isolated engine tests. Production uses createDiscoverGate below. */
export const denyAllGate: SubjectGate = {
  async load() {
    return { ok: false, reason: 'not_on_discover' };
  },
  async recheck(subjectRef) {
    void subjectRef;
    return { eligible: false, fingerprint: '', held: false };
  },
  async commit() {
    // Nothing is ever loaded through this gate, so there is nothing to hand on
    throw new Error('deny_all_gate');
  },
};

export function createDiscoverGate(verifyHandOver: (answer: CommittedVerdict, store: DecisionStore) => Promise<boolean>): SubjectGate {
  return {
    load: (ref, purpose) => readSubject(prisma, ref, purpose),
    recheck: (ref, purpose) => inspectSubject(prisma, ref, purpose),
    async commit(committed) {
      // An acknowledged duplicate must still succeed after the item leaves Discover. This fast path
      // never writes. Re-read the receipt under lock for every possible change.
      if (await seenClaim(prisma, committed)) return;
      // No object reads, HTTP or provider calls while a promotion is blocked. The immutable
      // evidence supplies the required formats. Prove the fingerprint again inside the fence.
      const fresh = await readSubject(prisma, committed.subjectRef, 'live');
      // The first delivery of this same answer may have committed while this one was reading: the owner may then have withdrawn the version, so
      // this read (or the fence) finds it gone. Look for the receipt again before saying no. With no matching receipt, the answer is still refused.
      if (!fresh.ok || fresh.subject.fingerprint !== committed.fingerprint) {
        if (await seenClaim(prisma, committed)) return;
        throw new StaleHandover();
      }
      try {
        await prisma.$transaction(async tx => {
          const store = decisionStoreFor(tx);
          if (!(await verifyHandOver(committed, store))) throw new Error('lost_decision_claim');
          await commitReceipt(tx, committed, fresh.subject.contains, fresh.subject.unread);
        });
      } catch (error) {
        if (await seenClaim(prisma, committed)) return;
        throw error;
      }
    },
  };
}
