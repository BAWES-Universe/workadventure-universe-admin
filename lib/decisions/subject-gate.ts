import type { DecisionSlotId, DecisionSubject, Verdict } from '@/lib/decisions/types';

/**
 * The ONLY way content reaches the engine. Whoever lists things on Discover (the listing core, a later piece) implements
 * this: `load` answers for one version only if it is publicly On Discover, and refuses everything else with a reason. A team
 * Library copy, a Just-you or link-only item, a held one a person is reviewing and anything the gate was not told about
 * never become a DecisionSubject, so there is no path for them into a provider.
 */
export type GateRefusal = 'not_on_discover' | 'team_library' | 'private' | 'gone' | 'not_authorized';

export type GateLoad = { ok: true; subject: DecisionSubject } | { ok: false; reason: GateRefusal };

/** `shadow` is a Candidate watching: real submissions are loaded for it only where the same data authorization allows. */
export type GatePurpose = 'live' | 'shadow';

export interface GateCurrent {
  /** Still publicly On Discover right now (the permission check before anything is committed). */
  eligible: boolean;
  /** The version as it is now: a different one than the check began with makes the answer stale. */
  fingerprint: string;
  held: boolean;
}

export interface CommittedVerdict {
  jobId: string;
  slot: DecisionSlotId;
  subjectRef: string;
  fingerprint: string;
  verdict: Verdict;
}

export interface SubjectGate {
  load(subjectRef: string, purpose: GatePurpose): Promise<GateLoad>;
  recheck(subjectRef: string): Promise<GateCurrent>;
  /** Hands a live verdict (eligible or not_listed) to whoever lists things. It must be safe to call twice with the same job. */
  commit?(committed: CommittedVerdict): Promise<void>;
}

/** What runs until the listing core wires the real gate: nothing is On Discover as far as the engine can tell, so nothing is read. */
export const denyAllGate: SubjectGate = {
  async load() {
    return { ok: false, reason: 'not_on_discover' };
  },
  async recheck(subjectRef) {
    void subjectRef;
    return { eligible: false, fingerprint: '', held: false };
  },
};
