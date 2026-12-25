/**
 * Whether an app's own words say it did not accept who asked: a wrong, missing, expired or revoked key or token. Words about a
 * permission for one thing ("you can't delete this") are not that. Pure.
 */
const REFUSAL =
  /unauthori[sz]ed|unauthenticated|api[ _-]?keys? (are |is |was )?(not valid|not supported|not recogni[sz]ed|invalid|expired|missing|incorrect|wrong|revoked)|(invalid|incorrect|wrong|expired|missing|revoked|unknown|bad)[ _-]+(api[ _-]?key|access[ _-]?token|bearer[ _-]?token|auth(entication)?[ _-]?token|credentials?)|invalid[_-](token|api[_-]?key|grant)|missing required authentication|authentication (required|failed|credentials?)/i;

// Words that name the key or token itself. "Invalid key" or "invalid token" with nothing that says which kind counts only when the
// sentence ends there: "Invalid key: limit" or "Invalid token < in JSON" are about something else
const KEY_NAMED =
  /api[ _-]?keys? (are |is |was )?(not valid|not supported|not recogni[sz]ed|not found|invalid|expired|missing|incorrect|wrong|revoked)|(invalid|incorrect|wrong|expired|revoked)[ _-]+(api|access|bearer|auth(entication)?)[ _-]?(key|token)\b|(invalid|incorrect|wrong|expired|revoked)[ _-]+(key|token)(?=$|\s*$|[.!,;)}\]"']|\s+(provided|supplied|given|specified)\b|\s*:\s*(expired|revoked))|invalid[_-]grant|\btoken (is |has )?(invalid|expired|revoked|not valid)/i;

export const readsAsRefusal = (text: string): boolean => REFUSAL.test(text) || KEY_NAMED.test(text);

// Said at the door (before anything can be asked for) these mean the key; on one call they can be a permission for one thing
const AT_THE_DOOR = /not authori[sz]ed|access (is )?denied/i;

/**
 * Whether a failed request's words say the key was not accepted. A server fault (5xx) speaks of its own database or service
 * too, so there only words that name the key or token count.
 */
export function refusedOnFailure(text: string, status: number | null | undefined): boolean {
  return (status ?? 0) >= 500 ? KEY_NAMED.test(text) : readsAsRefusal(text);
}

/** The same for a failed opening or list, where nothing narrower than the key can have been refused. */
export function refusedAtTheDoor(text: string, status: number | null | undefined): boolean {
  return refusedOnFailure(text, status) || ((status ?? 0) < 500 && AT_THE_DOOR.test(text));
}

/**
 * Whether words turn the caller away at all, more widely than the two above. For a gateway or "too busy" code, where the
 * question is only whether a key just given may be kept unchecked.
 */
export const turnsCallerAway = (text: string): boolean => readsAsRefusal(text) || AT_THE_DOOR.test(text) || /\bforbidden\b/i.test(text);

