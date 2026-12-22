/**
 * Why a reply failed, as the bot server says it on the usage report, so the cause can be read in Orbit and not only in a server log.
 * A word from this list and the model's name, never the provider's own words (they can quote what was said). Kept on failed rows only.
 */
export const AI_FAILURE_REASONS = [
  'key_turned_down',
  'out_of_credit',
  'model_not_found',
  'model_refused',
  'model_no_tools',
  'too_long',
  'busy',
  'cut_off',
  'other',
] as const;
export type AiFailureReason = (typeof AI_FAILURE_REASONS)[number];

/** A model's name and nothing else: an address typed where a model goes can carry a password, so anything like one is dropped. */
const MODEL_NAME = /^[\w.\-:/@+ ]{1,100}$/;

function modelName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return MODEL_NAME.test(name) && !name.includes('://') ? name : null;
}

/**
 * The columns a usage row keeps about a failure. A call that worked keeps neither. A bot server from before this sends neither, and its
 * failed rows read as "no cause saved"; a word this Orbit does not know reads as `other`, so a newer bot server never loses the fact.
 */
export function readFailureFacts(body: { error?: unknown; errorReason?: unknown; model?: unknown }): {
  errorReason: AiFailureReason | null;
  model: string | null;
} {
  if (body.error !== true) return { errorReason: null, model: null };
  const said = body.errorReason;
  const errorReason = typeof said !== 'string' || !said ? null : (AI_FAILURE_REASONS as readonly string[]).includes(said) ? (said as AiFailureReason) : 'other';
  return { errorReason, model: modelName(body.model) };
}
