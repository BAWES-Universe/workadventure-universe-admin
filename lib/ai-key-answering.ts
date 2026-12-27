import { probeChat, type ModelFactsById, type ProbeFailure } from '@/lib/ai-key-models';

/** How many of a key's listed models are asked for one tiny reply before giving up on finding one that answers. */
export const ANSWER_TRIES = 4;

type ChatResult = Awaited<ReturnType<typeof probeChat>>;
export type Answering =
  | { ok: true; model: string }
  /** `momentary`: one model's route was busy or failing just now, so nothing may be decided about the key from the others */
  /** `held`: all that was said is that an already marked model was busy or failing, so it says nothing either way */
  | { ok: false; message: string; reason: ProbeFailure; status?: number; momentary?: true; held?: true };

/**
 * The first of a key's listed models that answers one tiny reply, the provider's suggested model first (#575). A list can
 * hold a model that doesn't chat (an embedding model whose name says nothing), so a model is only picked once it answers.
 * One that refused only this tiny request (a 400, as a reasoning model that wants a bigger cap does) is picked only when
 * none of the others really replies, since a model that doesn't chat can answer the same way, never on a key that is
 * out of credit for another model (that model's refusal proves nothing then), and never when asked with a tool (the
 * refusal can be about the tool). A refused key, a busy provider or no answer at all would say the same for every model,
 * so the search stops there; a 403 or a server error can be one model's, so it goes on.
 *
 * Models the provider says call tools are asked ahead of the rest, the same as Add key: those are chat models, so a list
 * that starts with embedding or image models still finds one that replies. `asked` keeps the answers for one caller, so the
 * same model is never asked twice.
 */
export async function firstAnswering(
  target: { kind: string; address?: string; apiKey?: string; withTool?: boolean; maxTokens?: number },
  models: string[],
  suggested: string | undefined,
  asked: Map<string, Promise<ChatResult>> = new Map(),
  facts: ModelFactsById = {},
  /** How one model is asked, when it isn't the plain probe of `target`. */
  ask: (model: string) => Promise<ChatResult> = (model) => probeChat({ ...target, model }),
  /** Already marked Not working. */
  marked: (model: string) => boolean = () => false,
): Promise<Answering> {
  const first = suggested && models.includes(suggested) ? [suggested] : [];
  const rest = models.filter((id) => !first.includes(id));
  const ordered = [...first, ...rest.filter((id) => facts[id]?.tools === true), ...rest.filter((id) => facts[id]?.tools !== true)];
  let refusedRequest: string | null = null;
  let last: { message: string; reason: ProbeFailure } | null = null;
  let credit: { message: string; reason: ProbeFailure } | null = null;
  let perModel: { message: string; reason: ProbeFailure } | null = null;
  // A busy or failing Responses route of one model (the chat route had answered the redirect): that model is skipped, and if none answers the search ends on it, so nothing is decided about the key
  let momentary: { message: string; reason: ProbeFailure } | null = null;
  // The same from a marked model holds nothing up: it is the answer only when nothing else was said
  let held: { message: string; reason: ProbeFailure; status?: number } | null = null;
  for (const model of ordered.slice(0, ANSWER_TRIES)) {
    let answer = asked.get(model);
    if (!answer) {
      answer = ask(model);
      asked.set(model, answer);
    }
    const chat = await answer;
    if (chat.ok) return { ok: true, model };
    // Asked with a tool, as a bot asks: a refusal can be about the tool, so the model is never taken on its say
    if (chat.reason === 'request' && !target.withTool) {
      refusedRequest ??= model;
      continue;
    }
    if ((chat.reason === 'busy' || chat.reason === 'unreachable') && marked(model)) {
      held ??= chat;
      continue;
    }
    // A model that went says less than any other failure: "gone" is only the answer when every model asked said so
    if (!last || last.reason === 'gone' || chat.reason !== 'gone') last = chat;
    if (chat.viaResponses && (chat.reason === 'busy' || chat.reason === 'unreachable')) {
      momentary ??= chat;
      continue;
    }
    // A free model can still answer on a key out of credit, so the search goes on
    if (chat.reason === 'credit') credit ??= chat;
    // A 403 or a server error with a status is given per model (an organization not verified for it, one model's host
    // down), the same as Add key reads them: the next model is asked, and the key is judged on that refusal only if none answers
    if ((chat.reason === 'rejected' && chat.status === 403) || (chat.reason === 'unreachable' && chat.status !== undefined)) {
      perModel ??= chat;
      continue;
    }
    // The key or the provider failed, not this model: one that only refused the tiny request earlier proves nothing now
    if (chat.reason !== 'gone' && chat.reason !== 'other' && chat.reason !== 'credit' && chat.reason !== 'request') return { ok: false, message: chat.message, reason: chat.reason };
  }
  if (refusedRequest && !credit) return { ok: true, model: refusedRequest };
  const why = momentary ?? credit ?? perModel ?? last ?? held ?? { message: 'No model answered.', reason: 'other' as const };
  const status = 'status' in why ? (why as { status?: number }).status : undefined;
  return { ok: false, message: why.message, reason: why.reason, ...(status === undefined ? {} : { status }), ...(why === momentary ? { momentary: true as const } : {}), ...(why === held ? { held: true as const } : {}) };
}

/** A failure that is one model's, so the next may still answer. A rejected key, a busy provider or no answer says the same for all. */
export const oneModels = (answer: { reason: ProbeFailure; status?: number }) =>
  answer.reason === 'credit' || answer.reason === 'gone' || answer.reason === 'other' || answer.reason === 'request' ||
  (answer.reason === 'rejected' && answer.status === 403) || (answer.reason === 'unreachable' && answer.status !== undefined);

/**
 * `firstAnswering`, then every model a bot uses that it did not get to: a key is judged only once each of those has been
 * asked, so one that works is never missed for being further down. A busy or failing answer, early or late, leaves the key
 * undecided: the earlier refusals are not the last word then.
 */
export async function answeringBeforeDown(
  target: { kind: string; address?: string; apiKey?: string; withTool?: boolean; maxTokens?: number },
  candidates: string[],
  inUse: string[],
  suggested: string | undefined,
  facts: ModelFactsById = {},
  ask?: (model: string) => Promise<ChatResult>,
  /** Already marked Not working: a busy or failing answer from it holds nothing up. */
  marked: (model: string) => boolean = () => false,
  /** A model was already refused before this search (the check model, or the one a reply was sent on). */
  alreadyRefused = false,
): Promise<Answering> {
  const asked = new Map<string, Promise<ChatResult>>();
  let first: Answering | null = null;
  let unsure: Answering | null = null;
  // Only marked models busy or failing: it neither ends the search nor takes the place of what the others said
  let aside: Answering | null = null;
  // Refusals are not the last word while a model that may well work only gave a server error, was busy or did not answer
  const settled = async (verdict: Answering): Promise<Answering> => {
    if (verdict.ok) return verdict;
    let unanswered: string | null = null;
    let refused = alreadyRefused;
    for (const [model, answer] of asked) {
      const chat = await answer;
      if (chat.ok) continue;
      if (chat.reason !== 'busy' && chat.reason !== 'unreachable') refused = true;
      else if (!marked(model)) unanswered ??= chat.message;
    }
    return refused && unanswered !== null ? { ok: false, message: unanswered, reason: 'busy', momentary: true } : verdict;
  };
  let hint = candidates.length > 0 ? suggested : undefined;
  let round = candidates.length > 0 ? candidates : inUse.slice(0, ANSWER_TRIES);
  while (round.length > 0) {
    const next = await firstAnswering(target, round, hint, asked, facts, ask, marked);
    if (next.ok) return next;
    if (next.momentary) unsure ??= next;
    else if (next.held) aside ??= next;
    // A refused key speaks for itself; busy or no answer ends the search without undoing what is unsure
    else if (!oneModels(next)) return next.reason === 'rejected' ? next : settled(next);
    else first ??= next;
    hint = undefined;
    round = inUse.filter((model) => !asked.has(model)).slice(0, ANSWER_TRIES);
  }
  return settled(unsure ?? first ?? aside ?? { ok: false, message: 'No model answered.', reason: 'other' });
}
