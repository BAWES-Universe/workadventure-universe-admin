/**
 * Whether an app's own words say it did not accept who asked: a wrong, missing, expired or revoked key or token. Words about a
 * permission for one thing ("you can't delete this") are not that. Pure.
 */
const REFUSAL =
  /unauthori[sz]ed|unauthenticated|api[ _-]?keys? (are |is |was )?(not valid|not supported|not recogni[sz]ed|invalid|expired|missing|incorrect|wrong|revoked)|(invalid|incorrect|wrong|expired|missing|revoked|unknown|bad)[ _-]+(api[ _-]?key|access[ _-]?token|bearer[ _-]?token|auth(entication)?[ _-]?token|credentials?)|invalid[_-](token|api[_-]?key|grant)|missing required authentication|authentication (required|failed|credentials?)/i;

export const readsAsRefusal = (text: string): boolean => REFUSAL.test(text);
