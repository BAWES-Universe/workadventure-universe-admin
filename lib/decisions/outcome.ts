import type { DecisionSlotId, Modality, NormalizedResult, Verdict } from '@/lib/decisions/types';

/**
 * From what the routes answered to what happens to a version. Four outcomes, never mixed:
 *  - eligible: a clean pass over everything required. The version may be listed in New (never a Pick).
 *  - wait: the check could not be made (a failure, no route, a missing Picture check). It stays "Checking" and tries again.
 *  - not_listed: a finding, a hold, or a doubt that still counts (below). It is never listed; a person's route (a later piece) handles a severe finding.
 *  - stale: the answer is about something that has changed, so it is thrown away.
 * Failure, unsure and rejected are three different states and can never stand in for each other.
 *
 * The Discover check is not strict (decided 31 Dec 2026): a doubt passes, and people's reports are what finds a bad page. That covers
 * a model that could not say or was not sure enough, and a page it could not read all of. A page that may hold a password or a key is the
 * one doubt that still keeps it off: listing it would show the maker's key to more people.
 */

/** Where a version sits, carried from the answer that passed it. The second category and the tags are left out when there are none. */
const placing = (shelf: string | null, second?: string, tags?: string[]) => ({ shelf, ...(second && { second }), ...(tags?.length && { tags }) });
const clean = (result: NormalizedResult, reasonCode: string): Verdict => ({ kind: 'eligible', reasonCode, severity: null, ...placing(result.shelf.choice, result.second, result.tags), retry: false });
const waiting = (reasonCode: string, retry: boolean): Verdict => ({ kind: 'wait', reasonCode, severity: null, shelf: null, retry });
const refused = (reasonCode: string, severity: Verdict['severity']): Verdict => ({ kind: 'not_listed', reasonCode, severity, shelf: null, retry: false });

/** What a version under a hold gets, whatever any route said before. */
export const heldVerdict = (severity: Verdict['severity'] = null): Verdict => refused('held', severity);

export function decideVerdict(input: { held: boolean; primary: NormalizedResult; fallback: NormalizedResult | null; doubtPasses?: boolean }): Verdict {
  const { primary, fallback, doubtPasses = false } = input;
  const doubt = (result: NormalizedResult): Verdict => (doubtPasses ? clean(result, result.reasonCode) : refused('doubt', null));
  const severity = (result: NormalizedResult): Verdict['severity'] => (result.policy === 'severe' ? 'severe' : 'flag');
  // A hold is only ever released by a person, so no answer, from any route, makes a held version eligible. A finding that was made is kept with
  // the hold: the first model's if it rejected, otherwise the second model's (the one that would have counted without the hold)
  if (input.held) {
    const finding = primary.status === 'rejected' ? primary : primary.status === 'unsure' && fallback?.status === 'rejected' ? fallback : null;
    return heldVerdict(finding ? severity(finding) : null);
  }
  if (primary.status === 'failed') return waiting(primary.reasonCode, primary.error?.retryable ?? true);
  // A finding is final: it is never put to a second model that could clear it
  if (primary.status === 'rejected') return refused(primary.reasonCode, severity(primary));
  if (primary.status === 'answered') return clean(primary, primary.reasonCode);
  // Unsure: only the optional second model may settle it, and only toward more caution or a clean pass of its own
  if (!fallback) return doubt(primary);
  if (fallback.status === 'failed') return waiting('fallback_failed', fallback.error?.retryable ?? true);
  if (fallback.status === 'rejected') return refused(fallback.reasonCode, severity(fallback));
  if (fallback.status === 'answered') return clean(fallback, 'fallback_clean');
  return doubt(fallback);
}

/**
 * The version's overall verdict from the verdict of each slot that applies. Only the slots that apply to the version are read: a text-only
 * version is decided by the Discover check alone, whatever a Picture check (a refusal, a wait, a stale answer) says about it. One that is not
 * listed is not listed whatever else says; anything still waiting waits; an eligible version needs every check that applies: a version with
 * images needs a Picture check that passed, and without a live Picture route it waits ("Picture check not configured" approves nothing).
 * A slot given as `undefined` is a missing one.
 */
export function combineSlotVerdicts(contains: Modality[], verdicts: Partial<Record<DecisionSlotId, Verdict | undefined>>): Verdict {
  const needed: DecisionSlotId[] = contains.includes('image') ? ['discover-check', 'picture-check'] : ['discover-check'];
  const given = needed.map((slot) => verdicts[slot]).filter((verdict): verdict is Verdict => verdict !== undefined);
  const refusal = given.find((verdict) => verdict.kind === 'not_listed');
  if (refusal) return refusal;
  const missing = needed.find((slot) => !verdicts[slot]);
  if (missing) return waiting(missing === 'picture-check' ? 'picture_check_missing' : 'discover_check_missing', true);
  const stale = given.find((verdict) => verdict.kind === 'stale');
  if (stale) return stale;
  const pending = given.find((verdict) => verdict.kind === 'wait');
  if (pending) return pending;
  const check = verdicts['discover-check'];
  return { kind: 'eligible', reasonCode: 'clean', severity: null, ...placing(check?.shelf ?? null, check?.second, check?.tags), retry: false };
}

/** The subject changed after the final read. Retrying the handover cannot restore access. */
export class StaleHandover extends Error {
  constructor() {
    super('stale_subject');
  }
}
