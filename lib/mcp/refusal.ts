/**
 * Whether an app's own words say it did not accept who asked: a wrong, missing, expired or revoked key or token. Words about a
 * permission for one thing ("you can't delete this") are not that. Pure.
 */
const REFUSAL =
  /unauthori[sz]ed|unauthenticated|api[ _-]?keys? (are |is |was )?(not valid|not supported|not recogni[sz]ed|invalid|expired|missing|incorrect|wrong|revoked)|(invalid|incorrect|wrong|expired|missing|revoked|unknown|bad)[ _-]+(api[ _-]?key|access[ _-]?token|bearer[ _-]?token|auth(entication)?[ _-]?token|credentials?)|invalid[_-](token|api[_-]?key|grant)|missing required authentication|authentication (required|failed|credentials?)/i;

// Words that name the key or token itself
const KEY_NAMED =
  /api[ _-]?keys? (are |is |was )?(not valid|not supported|not recogni[sz]ed|not found|invalid|expired|missing|incorrect|wrong|revoked)|(invalid|incorrect|wrong|expired|revoked)[ _-]+((api|access|bearer|auth(entication)?)[ _-]?)?(key|token)\b|invalid[_-]grant|\btoken (is |has )?(invalid|expired|revoked)/i;

export const readsAsRefusal = (text: string): boolean => REFUSAL.test(text) || KEY_NAMED.test(text);

// Said at the door (before anything can be asked for) these mean the key; on one call they can be a permission for one thing
const AT_THE_DOOR = /not authori[sz]ed|access (is )?denied/i;

/**
 * Whether a failed opening or list says the key was not accepted. A server fault (5xx) speaks of its own database or
 * service too, so there only words that name the key or token count.
 */
export function refusedAtTheDoor(text: string, status: number | null | undefined): boolean {
  if ((status ?? 0) >= 500) return KEY_NAMED.test(text);
  return readsAsRefusal(text) || AT_THE_DOOR.test(text);
}
