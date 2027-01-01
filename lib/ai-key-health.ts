import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { RECHECK_MS, RUN_STALE_MS, heldStamp, overdue, whileHeld } from '@/lib/key-recheck';
import { keyReplyLimits } from '@/lib/bot-limits';
import { limitsForBot } from '@/lib/bot-limit-values';
import { decryptApiKey } from '@/lib/encryption';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId, probeChat, probeModels, refusedTinyRequest, NORMAL_REPLY_TOKENS, type ModelFacts, type ProbeFailure } from '@/lib/ai-key-models';
import { addNotice, clearNotices } from '@/lib/notices';
import { moveBotOffGoneModel } from '@/lib/ai-key-model-gone';
import { ANSWER_TRIES, answeringBeforeDown, oneModels } from '@/lib/ai-key-answering';
import { botModels } from '@/lib/ai-key-bot-models';
import { cleanFacts, forgetKeyModels, isRefusedModel, modelFactsOf, refusedModels, lendModels, servedModel, wantedModel } from '@/lib/ai-key-model-list';
import { answers, askModelNow, askSentModelIfDue, claimAsk, forgetTripped, markModels, modelNoticePrefix, timesTripped } from '@/lib/ai-key-model-marks';

/**
 * Is a personal key working, and what do its bots do while it isn't (#374). A key is Down after two replies in a row
 * fail, or one failed check, and a key the provider rejects counts at once. A Down key is checked again at most every
 * 5 minutes, and only when one of its bots needs it (there is no timer); it switches back once it answers. The key's owner
 * gets one notice per outage. Server providers are never touched: they have no owner and no health.
 */
export { RECHECK_MS };
/** How long a bot's request waits for a check of its Down key (Stop replying) before it rests; the check carries on. */
export const CHECK_WAIT_MS = 8_000;
export const FAILED_REPLIES_TO_DOWN = 2;

export type IfDown = 'universe-ai' | 'stop';
export const IF_DOWN_VALUES: readonly IfDown[] = ['universe-ai', 'stop'];
export const isIfDown = (value: unknown): value is IfDown => IF_DOWN_VALUES.includes(value as IfDown);

/**
 * Why a key is Down: nobody answered, the provider rejected the key, its replies kept failing, it is out of credit (402),
 * or the provider no longer has the model the key was added with (404).
 */
export type DownReason = 'stopped' | 'rejected' | 'errors' | 'credit' | 'model';

/**
 * What a failed reply says about the key, from the HTTP status the provider answered with (none: a dropped connection or
 * a timeout). One place decides this, so the bot server only reports what happened:
 *   - 401/403: the key is rejected, Down at once;
 *   - 402: out of credit, Down at once;
 *   - 404: the model is gone, Down at once;
 *   - 400, 413, 422 and other client errors: this one message was the problem (a conversation too long, a bad tool
 *     schema), not the key, so nothing is counted;
 *   - everything else (5xx, 408, 429, no answer): counts, and two in a row mark the key Down.
 * A 402 or 403 can be about the one message that was sent, so neither a text reply nor a voice call takes a key Down for
 * it on its own: the key is checked first (`recordReply`, lib/voice-key-health.ts), and goes Down when the check agrees, or
 * after `REFUSED_IN_A_ROW_TO_DOWN` that pass it.
 */
export type ReplyVerdict = { counts: false } | { counts: true; down?: DownReason };

/**
 * A call can pass the key check and still be refused because of the key: a 402 on a key too low on credit for a real reply, or a
 * voice job the key may not do while the company's free call takes it. This many in a row, with no working call between, mark the
 * key Down (Envoy's default for consecutive errors). Counted on the key's row, so every copy of Orbit adds to the same run.
 */
export const REFUSED_IN_A_ROW_TO_DOWN = 5;
/** ...and this many take it Down for credit even when no other model could say whether it is the key or the one model. */
export const REFUSED_IN_A_ROW_EVEN_IF_UNSURE = 3 * REFUSED_IN_A_ROW_TO_DOWN;
/**
 * Where this check starts among the Bricks' models, when there are more than one check can ask. Kept on the key, so a restart or
 * another copy of Orbit carries on from where the last check stopped.
 */
async function inTurn(key: KeyRow, models: string[]): Promise<string[]> {
  const tries = ANSWER_TRIES - 1;
  if (models.length <= tries) return models;
  const saved = (key.settings as { askedFrom?: unknown } | null)?.askedFrom;
  const start = (typeof saved === 'number' && saved >= 0 ? Math.floor(saved) : 0) % models.length;
  try {
    await prisma.$executeRaw`UPDATE "bots_ai_providers" SET "settings" = jsonb_set(COALESCE("settings", '{}')::jsonb, '{askedFrom}', to_jsonb(${(start + tries) % models.length}::int)) WHERE "provider_id" = ${key.providerId}`;
  } catch (error) {
    console.error('[AiKeys] Could not note which models were asked:', error instanceof Error ? error.message : 'unknown');
  }
  return [...models.slice(start), ...models.slice(0, start)];
}

export function judgeFailedReply(status: number | undefined, rejected = false): ReplyVerdict {
  if (rejected || status === 401 || status === 403) return { counts: true, down: 'rejected' };
  if (status === 402) return { counts: true, down: 'credit' };
  if (status === 404) return { counts: true, down: 'model' };
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return { counts: false };
  return { counts: true };
}

/** Replies in a row the provider must turn down before the key says "Refusing requests" (its owner is told once, in the chat, by the bot server). */
export const REFUSED_REPLIES_TO_SHOW = 3;

/**
 * Did the provider turn this one request down as something it will not take (a 400, a 422...)? That says nothing about the
 * key, so it never counts toward Down (`judgeFailedReply`), but a run of them is what "the model refused" means. Left out: the
 * statuses that already have a meaning of their own (401/403 rejected, 402 credit, 404 model gone, 408 and 429 busy) and 413,
 * which is one conversation too long for the model, not a model that cannot run a Brick.
 */
export function isModelRefusal(status: number | undefined): boolean {
  if (status === undefined || status < 400 || status >= 500) return false;
  return ![401, 402, 403, 404, 408, 413, 429].includes(status);
}

/** The one line visitors see from a bot that is resting because its key is down and its owner chose Stop replying. */
export const RESTING_LINE = 'I’m resting right now. Try me again later.';

const KIND_NOTICE = 'ai-key-down';
const noticePrefix = (providerId: string) => `down:${providerId}:`;

export interface KeyRow {
  providerId: string;
  name: string;
  ownerId: string | null;
  endpoint: string | null;
  apiKeyEncrypted: string | null;
  settings: unknown;
  downSince: Date | null;
  ifDown: string;
  healthCheckedAt: Date | null;
  /** The model it was added with, and why it is Down: a key that went Down on failed replies is only trusted again once a chat call works. */
  model?: string | null;
  downReason?: string | null;
}

/** Writes the notice for the person who owns the key; the own-computer wording says conversations leave the computer. */
async function tellOwner(key: KeyRow, since: Date, reason: DownReason) {
  if (!key.ownerId) return;
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  const own = info?.group === 'own-computer';
  const label = info?.label ?? 'The provider';
  const what =
    reason === 'rejected'
      ? `${label} stopped accepting this key.`
      : reason === 'credit'
        ? `${label} says this key is out of credit.`
        : reason === 'model'
          ? `${label} no longer has the model this key uses.`
          : `${info?.label ?? 'It'} stopped answering.`;
  const meanwhile =
    key.ifDown === 'stop'
      ? 'Bricks on it are resting until it’s back.'
      : own
        ? 'Bricks on it reply on Universe AI until it’s back, so their conversations leave your computer meanwhile.'
        : 'Bricks on it reply on Universe AI until it’s back.';
  try {
    await addNotice({
      userId: key.ownerId,
      kind: KIND_NOTICE,
      dedupeKey: `${noticePrefix(key.providerId)}${since.toISOString()}`,
      title: `${key.name} is down`,
      badge: 'Down',
      body: `${what} ${meanwhile} Universe checks again, at most every 5 minutes, whenever a Brick needs it, and switches back as soon as the key answers.`,
      href: '/admin/you/ai-keys',
    });
  } catch (error) {
    console.error('[AiKeys] Could not tell the key owner:', error instanceof Error ? error.message : 'unknown');
  }
}

/**
 * Marks a Working key Down, once: only the call that flips it writes the notice. Returns true if it flipped. `only` holds it to what
 * the decision stood on, decided in the same statement: the check time a reply's check was claimed with (a key that went Down and came
 * back, or was checked again, since then is left alone), or a run of refusals that is still long enough.
 */
export async function markDown(key: KeyRow, reason: DownReason, now = new Date(), only: Prisma.BotsAiProviderWhereInput = {}): Promise<boolean> {
  const flipped = await prisma.botsAiProvider.updateMany({
    // Only the key as it was read (its address, secret and kind): a check or a reply about an address that was edited since says nothing about the new one
    where: { providerId: key.providerId, ownerId: { not: null }, downSince: null, ...keyConfigWhere(key), ...only },
    data: { downSince: now, downReason: reason, failedReplies: 0, refusedInARow: 0, checkClaim: null, healthCheckedAt: now },
  });
  if (flipped.count === 0) return false;
  await tellOwner(key, now, reason);
  return true;
}

/** Dismisses the "is down" and "refusing" notices of a key that is being removed, so they don't point at a key that no longer exists. */
export async function clearDownNotice(ownerId: string, providerId: string): Promise<void> {
  await clearNotices(ownerId, KIND_NOTICE, noticePrefix(providerId));
  await clearNotices(ownerId, KIND_NOTICE, modelNoticePrefix(providerId));
}

import { checkKeyForBot } from '@/lib/ai-key-pay';
import { keyConfigOf, clearBricksRefusals, keyConfigStillCurrent, keyConfigWhere, keyVersionOf, replaceCheckModelOfKey, runNameOf } from '@/lib/ai-key-refusals';
import { noteAnswered } from '@/lib/ai-key-answered';
export { clearBrickRefusals, clearBricksRefusals } from '@/lib/ai-key-refusals';

/** What a key remembers of the replies refused for each of its owner's Bricks: { brick id: count }. Anything else saved there is nothing. */
export function readRefusedBricks(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const counts: Record<string, number> = {};
  for (const [id, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) counts[id] = Math.floor(count);
  }
  return counts;
}

/**
 * One more reply the provider turned down as a request it will not take. Only the key owner's own Bricks count (a room bot in a
 * universe the key is lent to, or any other bot on it, would make the key card's buttons point at a Brick that never failed), and
 * each Brick has its own count: one refused once is never shown with another's run. From a Brick's third the key shows "Refusing
 * requests" for it. The owner is told once in the chat the Brick answers in (by the bot server, which sends the card), so nothing
 * is written here besides the count, in ONE statement so replies landing together cannot lose each other. A key being revoked
 * meanwhile leaves nothing to count. There is no fixed limit on Bricks: only the owner's own live Bricks can be in the list, and a
 * Brick that is deleted takes its entry out (`clearBrickRefusals`), so it never holds more than the owner has.
 */
async function noteRefusal(key: KeyRow, botId?: string, model?: string, assignment?: number, { later = false }: { later?: boolean } = {}): Promise<string | null> {
  // A report that does not say which model the reply went out on cannot be placed on the Brick's current choice, so it never changes the run
  if (!botId || !key.ownerId || model === undefined) return null;
  const ownerId = key.ownerId;
  return await prisma.$transaction(async (tx) => {
    const held = await stillOnThisChoice(tx, key.providerId, ownerId, botId, model, assignment);
    if (!held) return null;
    // The run it joins, or the name of the one it starts (the key's row is held, so no other report or clean-up changes it meanwhile)
    const runs = (held.refused_bricks ?? {}) as Record<string, unknown>;
    const current = runs[botId] !== undefined ? runs[runNameOf(botId)] : undefined;
    const run = typeof current === 'string' ? current : randomUUID();
    // Only while the key is still Working, decided in this statement: a key marked Down between the read that began this report and now hides
    // its runs until it recovers, so nothing is written to them meanwhile
    const written = await tx.$executeRaw`
      UPDATE "bots_ai_providers"
      SET "refused_bricks" = jsonb_set("refused_bricks" || jsonb_build_object(${runNameOf(botId)}::text, ${run}::text), ARRAY[${botId}]::text[], to_jsonb(COALESCE(("refused_bricks" ->> ${botId})::int, 0) + ${later ? 0 : 1}::int))
      WHERE "provider_id" = ${key.providerId} AND "owner_id" IS NOT NULL AND "down_since" IS NULL`;
    return written > 0 ? run : null;
  });
}

/**
 * Counts the refusal a run was opened for (`noteRefusal`, later), once its check found nothing else to blame. Only into that run:
 * a reply that worked meanwhile, or a change of the Brick's choice, ended it.
 */
async function countRefusal(providerId: string, botId: string, run: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "bots_ai_providers"
    SET "refused_bricks" = jsonb_set("refused_bricks", ARRAY[${botId}]::text[], to_jsonb(COALESCE(("refused_bricks" ->> ${botId})::int, 0) + 1))
    WHERE "provider_id" = ${providerId} AND "down_since" IS NULL AND "refused_bricks" ->> ${runNameOf(botId)} = ${run}`;
}

/**
 * True when the Brick is, at this moment, its owner's live Brick on this key and on the model the reply went out on.
 * The key's row is taken first, the order a key edit and a Brick save take it in, and the Brick is read AFTER that, held FOR SHARE: a move or a model
 * change saving meanwhile holds this row until it is committed (and has already cleared the old run), and a delete in progress is waited for, so a
 * report is either counted before such a change and cleared by it, or reads what it saved and finds a report that belongs to the old choice (dropped).
 * What counts or clears for the old choice never lands on the new one. The caller holds the key's row until its transaction ends.
 */
async function stillOnThisChoice(tx: Pick<typeof prisma, '$queryRaw'>, providerId: string, ownerId: string, botId: string, model: string, assignment?: number) {
  const key = await tx.$queryRaw<{ model: string | null; refused_bricks?: unknown }[]>`SELECT "model", "refused_bricks" FROM "bots_ai_providers" WHERE "provider_id" = ${providerId} AND "owner_id" IS NOT NULL FOR UPDATE`;
  if (key.length === 0) return null;
  const brick = await tx.$queryRaw<{ ai_provider_ref: string | null; ai_model: string | null; ai_assignment_rev: number }[]>`SELECT "ai_provider_ref", "ai_model", "ai_assignment_rev" FROM "bots" WHERE "id" = ${botId} AND "owner_id" = ${ownerId} AND "room_id" IS NULL AND "deleted_at" IS NULL FOR SHARE`;
  if (brick.length === 0 || brick[0].ai_provider_ref !== providerId) return null;
  // A report that names the number of the choice it went out on counts only for that choice: a reply that began before the Brick moved away and
  // back (same key, same model, a newer choice) is not this one's. One that names none (an older bot server) is placed by the model alone
  if (assignment !== undefined && brick[0].ai_assignment_rev !== assignment) return null;
  return (brick[0].ai_model ?? key[0].model) === model ? key[0] : null;
}

/** Marks a Down key Working and clears its notice. Returns true if it flipped. */
export async function markWorking(key: Pick<KeyRow, 'providerId' | 'ownerId'> & Partial<Pick<KeyRow, 'endpoint' | 'apiKeyEncrypted' | 'settings' | 'downSince'>>, now = new Date(), only: Prisma.BotsAiProviderWhereInput = {}): Promise<boolean> {
  const flipped = await prisma.botsAiProvider.updateMany({
    // A key that carries the configuration it was checked with is marked Working only while it still has it (Edit key, which has just saved the new one, carries none)
    // One that carries the outage it was read in ends only that one
    where: { providerId: key.providerId, ownerId: { not: null }, downSince: key.downSince ?? { not: null }, ...(key.endpoint !== undefined && key.apiKeyEncrypted !== undefined ? keyConfigWhere({ endpoint: key.endpoint, apiKeyEncrypted: key.apiKeyEncrypted, settings: key.settings }) : {}), ...only },
    data: { downSince: null, downReason: null, failedReplies: 0, refusedInARow: 0, checkClaim: null, healthCheckedAt: now },
  });
  if (flipped.count === 0) return false;
  if (key.ownerId) {
    try {
      await clearNotices(key.ownerId, KIND_NOTICE, noticePrefix(key.providerId));
    } catch (error) {
      console.error('[AiKeys] Could not clear the notice:', error instanceof Error ? error.message : 'unknown');
    }
  }
  return true;
}

export type KeyCheck = (
  | { ok: true; checkModel?: string; facts?: ModelFacts }
  | { ok: false; reason: DownReason; message: string }
  | { ok: false; busy: true; message: string }
) & {
  /** Models the check found their provider refuses, and ones it saw answer: kept for each model, apart from the key's health. */
  refused?: string[];
  answered?: string[];
  /** Those of `refused` there is no credit for, so their owner is told that. */
  unpaid?: string[];
  /** A model that answered while the check model did not (`standInOf`). */
  standIn?: string;
};

/** A refusal of this one model: the provider has no such model for this key, or answers it 403. */
const refusesModel = (chat: { ok: false; reason: ProbeFailure; status?: number }): boolean => chat.reason === 'gone' || (chat.reason === 'rejected' && chat.status === 403);

/**
 * Asks the key's provider for its model list with the saved key: the same check Add key runs. Then the saved model must
 * really answer: a Down key must get one tiny chat reply from it before it is trusted again, and a key whose model is
 * not on the list is asked too (a list can miss an alias that chat accepts, so the chat reply decides, not the list).
 * A model list can answer while chat does not (the model was removed, the credit ran out).
 *
 * A Down key saved with no check model is asked on its owner's Bricks' models and the ones its provider lists, and comes back
 * only when one replies.
 *
 * Since #575 the saved model is only the key's check model: bots pick their own. When the provider no longer has it but
 * lists others, one of those (its suggested model, else the first) becomes the check model and is asked instead, so a key
 * is never marked Down for one model it dropped (`checkModel` says which, for `checkAndRecord` to save).
 */
/** `until`: a person is waiting, so no model is asked after this time and the key is left undecided. */
export async function checkKey(key: KeyRow, options: { askChat?: boolean; sent?: string; until?: number } = {}): Promise<KeyCheck> {
  const seen: { refused?: string; unpaid?: boolean } = {};
  const result = await checkKeyAndModel(key, options, seen);
  // An account with no credit for the check model either is out of credit: that is the key's, not the first model's
  const account = !result.ok && !('busy' in result) && result.reason === 'credit';
  // ...and while that is still open (busy, no answer), "no credit" is not yet said of the one model either
  const undecided = !result.ok && 'busy' in result && !!seen.unpaid;
  if (!seen.refused || account || undecided) return result;
  return { ...result, refused: [...(result.refused ?? []), seen.refused], ...(seen.unpaid ? { unpaid: [...(result.unpaid ?? []), seen.refused] } : {}) };
}

async function checkKeyAndModel(key: KeyRow, { askChat = false, sent, until }: { askChat?: boolean; sent?: string; until?: number }, seen: { refused?: string; unpaid?: boolean }): Promise<KeyCheck> {
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return { ok: false, reason: 'stopped', message: 'This key’s type is not known.' };
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return { ok: false, reason: 'rejected', message: 'The saved key can’t be read. Add it again.' };
  }
  const address = key.endpoint ?? undefined;
  // With a person waiting, the list (several pages for some providers) gets only the time that is left, like the models after it
  const models = await inTime(probeModels({ kind: info.kind, address, apiKey }), until);
  if (!models) return { ok: false, busy: true, message: `${info.label} didn’t answer. Try again in a moment.` };
  // An empty list leaves a key with no saved model one thing to ask: the models its owner's Bricks are on
  const askBricks = !key.model && (askChat || !!key.downSince);
  if (!models.ok && !models.noList && !(models.empty && askBricks)) return failed(models);
  // A Down key comes back only on a reply of the size a Brick asks for: a model that refuses the tiny request can still give that one
  const size = key.downSince ? { maxTokens: NORMAL_REPLY_TOKENS } : {};
  // ...and one Down for credit, a reply as long as its Bricks ask for: a provider holds that much credit back before it answers
  const full = key.downSince && key.downReason === 'credit' ? await replySizeOnKey(key) : NORMAL_REPLY_TOKENS;
  const ask = async (model: string, how: { withTool?: boolean; noList?: boolean }) => {
    // With a person waiting, every request gets only the time that is left, and running out of it says nothing about the key
    const spent = () => until !== undefined && Date.now() >= until;
    const clock = () => (until === undefined ? {} : { timeoutMs: until - Date.now(), startedAt: Date.now() });
    const undecided = { ok: false as const, reason: 'busy' as const, message: `${info.label} didn’t answer. Try again in a moment.` };
    if (spent()) return undecided;
    const input = { kind: info.kind, address, apiKey, model, ...how };
    const output = modelFactsOf({ settings: key.settings, model: key.model ?? null }, model).output ?? (models.ok ? models.facts?.[model]?.output : undefined);
    // ...no longer than the model can give, and no longer than the Bricks ask for: credit for a short reply is enough for a Brick that asks for one
    const wanted = Math.min(full, output ?? full);
    let chat = await probeChat({ ...input, ...(key.downSince ? { maxTokens: wanted } : {}), ...clock() });
    // A length the model won't take says nothing about the credit: the usual length is asked instead
    if (!chat.ok && refusedTinyRequest(chat) && key.downSince && wanted > NORMAL_REPLY_TOKENS && !spent()) chat = await probeChat({ ...input, maxTokens: NORMAL_REPLY_TOKENS, ...clock() });
    if (chat.ok) await noteAnswered(key, model);
    return !chat.ok && spent() ? undecided : chat;
  };
  // Among the others, a model is asked the way a bot asks: with a tool
  const firstOf = (next: { candidates: string[]; suggested: string | undefined; facts: ModelFacts | Record<string, ModelFacts> | undefined }, inUse: string[], alreadyRefused = !!seen.refused) =>
    answeringBeforeDown({ kind: info.kind, address, apiKey, withTool: true, ...size }, next.candidates, inUse, next.suggested, next.facts as Record<string, ModelFacts> | undefined, (model) => ask(model, { withTool: true }), (model) => isRefusedModel(key.settings, model), alreadyRefused);
  // A reply on a Working key was refused: the model it was sent on is asked itself first, as another model's answer says nothing about it
  const model = sent && !key.downSince ? cleanModelId(sent, info.kind) : null;
  if (model && model !== (key.model ? cleanModelId(key.model, info.kind) : null)) {
    const chat = await probeChat({ kind: info.kind, address, apiKey, model, withTool: true, ...(models.ok ? {} : { noList: true }) });
    if (chat.ok) await noteAnswered(key, model);
    // It answers: the refused reply was about that message
    if (chat.ok || chat.reason === 'request') return working(model);
    // The key itself refused, or no credit, speaks for every model; no clear answer changes nothing
    // No credit can be this model's alone too (a free model still answers on an empty account), so the check model decides that as well
    if (!refusesModel(chat) && chat.reason !== 'credit') return failed(chat);
    // Refused: the rest says whether the key itself works, by its check model
    seen.refused = model;
    seen.unpaid = chat.reason === 'credit';
  }
  // A provider with no model list (typed model) is asked for a chat reply every time: nothing else proves the key
  // A kind whose model list is public proves nothing about the key, so only a chat reply does
  // A key saved with no check model, when a reply has to be seen: the models its provider lists are asked, as a bot would ask
  let recovered: string | null = null;
  if (askBricks) {
    // With nothing to ask (an empty list, or none at all), a Down key stays Down
    const known = models.ok ? models.facts : {};
    const listed = models.ok ? models.models.filter((model) => known?.[model]?.tools !== false) : [];
    // ...whatever the list says about their tools: a real reply decides
    const used = await botModels(key, info.kind);
    const next = await ownFirst(key, info, used, listed, known);
    // An empty list and no Brick that names a model: the list's own word is all there is to say
    if (!models.ok && !models.noList && next.candidates.length === 0) return failed(models);
    const found = await firstOf(next, used);
    if (!found.ok && found.reason !== 'request') return failed(found);
    // A refused request is no reply, so a Down key is left as it is
    if (!found.ok && key.downSince) return { ok: false, busy: true, message: found.message };
    if (found.ok) recovered = found.model;
  }
  if (key.model && (askChat || !models.ok || info.keyCheck.type === 'chat' || key.downSince || isRefusedModel(key.settings, key.model) || !models.models.includes(cleanModelId(key.model, info.kind)))) {
    const chat = await ask(key.model, models.ok ? {} : { noList: true });
    // The provider took the key and the model but refused this tiny request (a reasoning model that wants a bigger cap, say):
    // that is the request's problem, not the key's, and a real reply's 400 is not counted against a key either
    // A 404 is about that one model, listed or not: the first of the others that really answers becomes the check model
    const asked = cleanModelId(key.model, info.kind);
    // Bots with no model of their own reply with the check model and always offer tools, so one the provider says calls none
    // never becomes it, and the others are asked with a tool, as a bot asks
    const others = models.ok ? models.models.filter((model) => model !== asked && models.facts?.[model]?.tools !== false) : [];
    // This model gives no reply now, though nothing says it is gone or refused: it turns the test down at a normal size, or there
    // is no credit for it. Another that really replies shows the key itself works, so it stays Working with this model marked Not
    // working. The owner's choice of model is never changed for this: it is asked again like any marked one
    const unable = !chat.ok && (chat.reason === 'credit' || (!!key.downSince && refusedTinyRequest(chat)));
    if (!chat.ok && unable) {
      const used = (await botModels(key, info.kind)).filter((model) => model !== asked && model !== seen.refused);
      const rest = await ownFirst(key, info, used, others, models.ok ? models.facts : {}, (model) => model !== asked && !isRefusedModel(key.settings, model));
      const found = rest.candidates.length > 0 || used.length > 0 ? await firstOf(rest, used, true) : null;
      // Not every model could say: busy or no answer is no word on the account, so the key stays as it is
      if (found && !found.ok && (found.momentary || !oneModels(found)) && found.reason !== 'rejected') return { ok: false, busy: true, message: found.message };
      if (found?.ok) return { ok: true, refused: [asked], standIn: found.model, ...(chat.reason === 'credit' ? { unpaid: [asked] } : {}), ...(isRefusedModel(key.settings, found.model) ? { answered: [found.model] } : {}) };
      // ...and with none, no credit is the account's, and a refused request is no reply: a Down key is left as it is
      return chat.reason === 'credit' ? failed(chat) : { ok: false, busy: true, message: chat.message };
    }
    // A 403 is one model's too (an organization not verified for it): the key is judged on the others
    // The models its owner's Bricks are on are asked first, listed or not
    if (!chat.ok && refusesModel(chat)) {
      // Ones already known to be refused are asked only when nothing else is left
      const known = models.ok ? models.facts : {};
      const used = (await botModels(key, info.kind)).filter((model) => model !== asked && model !== seen.refused);
      let next = await ownFirst(key, info, used, others, known, (model) => model !== asked && model !== seen.refused && !isRefusedModel(key.settings, model));
      if (next.candidates.length === 0) next = await ownFirst(key, info, used, others, known, (model) => model !== asked);
      if (next.candidates.length > 0 || used.length > 0) {
        const found = await firstOf(next, used, true);
        // The check model is marked whichever way it was refused: a lend may not include the one taking its place, and must not fall back to it
        const dropped = { refused: [asked] };
        // None answering says why; a refused call with a tool in it says less than the check model being gone
        if (!found.ok) return { ...failed(found.reason === 'request' ? chat : found), ...dropped };
        return { ok: true, checkModel: found.model, facts: (models.ok ? models.facts[found.model] : undefined) ?? {}, ...dropped, ...(isRefusedModel(key.settings, found.model) ? { answered: [found.model] } : {}) };
      }
    }
    // The model a reply was sent on was refused and the check model didn't answer: that is no verdict on the key
    if (!chat.ok && chat.reason === 'unreachable' && seen.refused) return { ok: false, busy: true, message: chat.message };
    if (!chat.ok && chat.reason !== 'request') return failed(chat);
    if (chat.ok) return working(asked);
  }
  return recovered ? working(recovered) : { ok: true };

  /** A pass, saying the model answered when it was kept as refused. */
  function working(model: string): KeyCheck {
    return isRefusedModel(key.settings, model) ? { ok: true, answered: [model] } : { ok: true };
  }
}

/** What `work` came to, or null when `until` passed first (what it does after that is dropped). */
async function inTime<T>(work: Promise<T>, until: number | undefined): Promise<T | null> {
  if (until === undefined) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, until - Date.now()));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The shortest reply a live Brick on this key is told to ask for (the key's limit, or the Brick's own lower one): what the key must afford to answer someone. */
async function replySizeOnKey(key: KeyRow): Promise<number> {
  const [row, bricks] = await Promise.all([
    prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { replyLimits: true } }),
    prisma.bot.findMany({ where: { aiProviderRef: key.providerId, deletedAt: null }, select: { maxReplyTokens: true } }),
  ]);
  const limits = keyReplyLimits(row ?? {});
  return bricks.length > 0 ? Math.min(...bricks.map((brick) => limitsForBot(limits, brick).reply)) : limits.reply;
}

/**
 * What to ask, and in which order, when the check model can't say whether the key works: the models bots on the key are on
 * first, then the provider's suggested one, then the rest it lists. Bots' models never take all of the first tries: one is left
 * for the list. With more of them than that, each check starts where the last one stopped.
 */
async function ownFirst(key: KeyRow, info: NonNullable<ReturnType<typeof kindInfo>>, used: string[], listed: string[], known: ModelFacts | Record<string, ModelFacts> | undefined, keep: (model: string) => boolean = () => true) {
  const own = used.filter(keep);
  const first = (await inTurn(key, own)).slice(0, ANSWER_TRIES - 1);
  const rest = listed.filter(keep);
  const spare = info.suggestedModel && rest.includes(info.suggestedModel) ? [info.suggestedModel] : [];
  const facts: Record<string, ModelFacts> = { ...(known as Record<string, ModelFacts> | undefined) };
  for (const model of first.length > 0 ? [...first, ...spare] : []) facts[model] = { ...facts[model], tools: true };
  return { candidates: [...new Set([...first, ...spare, ...rest, ...own])], suggested: first[0] ?? info.suggestedModel, facts };
}

function failed(result: { message: string; reason: ProbeFailure }): KeyCheck {
  // The provider answered that it is busy: that says nothing about the key, so it is left as it is
  if (result.reason === 'busy') return { ok: false, busy: true, message: result.message };
  const reason: DownReason =
    result.reason === 'rejected' ? 'rejected' : result.reason === 'credit' ? 'credit' : result.reason === 'gone' ? 'model' : 'stopped';
  return { ok: false, reason, message: result.message };
}

const KEY_SELECT = {
  providerId: true,
  name: true,
  ownerId: true,
  endpoint: true,
  apiKeyEncrypted: true,
  settings: true,
  downSince: true,
  ifDown: true,
  healthCheckedAt: true,
  model: true,
  downReason: true,
} as const;

/**
 * Checks the key now and updates its state: Working if it answers, Down if not. Used by Check now and the 5-minute recheck.
 * `afterReply`: a reply asked for the check, so a reply is asked for, and the key goes Down only when the provider says it is
 * rejected, out of credit or without its model. One unanswered check is not enough, as one unanswered reply is not.
 * Only a key that was Down when it was read is brought back: one that went Down while the check ran stays Down for the next due check.
 * `claimedAt` (a reply's check): see `markDown`.
 */
export async function checkAndRecord(key: KeyRow, { afterReply = false, replaceOnly = false, claim, held = claim, sent, until }: { afterReply?: boolean; replaceOnly?: boolean; claim?: { at: Date; run: string }; held?: { at: Date }; sent?: string; until?: number } = {}): Promise<KeyCheck> {
  // A reply worked while a reply's check was out: what it found refused is asked once more before it is written anywhere
  let rechecked = false;
  const lostClaim = async (found: KeyCheck) => !rechecked && !!claim && !!found.refused?.length && !(await claimStands(key, claim));
  const recheck = async (found: KeyCheck) => {
    rechecked = true;
    return await askedAgain(key, found);
  };
  const asking = async () => {
    const found = await checkKey(key, { askChat: afterReply || replaceOnly, sent, until });
    return (await lostClaim(found)) ? await recheck(found) : found;
  };
  let result = held ? await whileHeld(held, (from, to) => moveCheckTime(key.providerId, from, to), asking) : await asking();
  // Every write below is on the key as it was checked (its address, secret and kind): an edit that lands meanwhile is never marked Down or Working for what the OLD address said
  const asChecked = { providerId: key.providerId, ...keyConfigWhere(key) };
  // A check claimed for a reply writes only while its claim stands: a reply that works, or newer state, ends it
  const claimed = claim ? { healthCheckedAt: claim.at, checkClaim: claim.run } : {};
  // A recheck writes only while the time it holds is still the key's: once another check has taken over (this one's sign of life
  // was lost for too long), what this one found is old
  const ours: Prisma.BotsAiProviderWhereInput = held && !claim ? { healthCheckedAt: held.at } : {};
  // Refusals are written only while the claim stands, in the same statement: a reply can end it after it was looked at. What a
  // reply ended is still evidence about each model, so those are asked again and then written without it
  const standing = () => (rechecked || !result.refused?.length ? ours : { ...claimed, ...ours });
  // After a check that found nothing answering, what is told about a model can't say there is nothing to do
  const stuck = () => !result.ok && !('busy' in result);
  if (!(await markModels(key, result, { seen: refusedModels(key.settings), only: standing(), stuck: stuck() })) && (await lostClaim(result))) {
    result = await recheck(result);
    await markModels(key, result, { seen: refusedModels(key.settings), only: ours, stuck: stuck() });
  }
  // A look for a model to take a gone check model's place saves one that answered, and decides nothing else about the key: a
  // timer finding none says nothing about the models its Bricks reply on. A reply that fails still takes a dead key Down
  if (replaceOnly) {
    if (result.ok && result.checkModel) await saveCheckModel(key, result.checkModel, result.facts ?? {}, {});
    return result;
  }
  if ('busy' in result || (afterReply && !result.ok && result.reason === 'stopped')) {
    // Neither Working nor Down is proven: keep the state, and look again at the next due check
    await prisma.botsAiProvider.updateMany({ where: { ...asChecked, ...claimed, ...ours }, data: { healthCheckedAt: new Date() } });
    // A reply that worked meanwhile ended the claim: the check is over all the same
    if (held) await moveCheckTime(key.providerId, held.at, new Date());
    return result;
  }
  // The key's address, secret or kind changed while it was checked (or the key was removed): what the provider said about the old one is no word on the new one, so nothing is recorded and the person checks again
  if (!(await keyConfigStillCurrent(key))) {
    if (held) await moveCheckTime(key.providerId, held.at, new Date());
    return { ok: false, busy: true, message: KEY_CHANGED_WHILE_CHECKED };
  }
  if (result.ok) {
    // The new check model is saved first: a save that fails leaves a Down key Down, so the next due check tries again
    let found = result;
    let saved = !found.checkModel || (await saveCheckModel(key, found.checkModel, found.facts ?? {}, rechecked ? ours : { ...claimed, ...ours }));
    // The claim ended between the marks and this save: the check model is asked again, and replaced only if it is still refused
    if (!saved && (await lostClaim(found))) {
      result = await recheck(found);
      await markModels(key, result, { seen: refusedModels(key.settings), only: ours });
      found = result as typeof found;
      saved = !found.checkModel || (await saveCheckModel(key, found.checkModel, found.facts ?? {}, ours));
    }
    if (!saved) return { ok: false, busy: true, message: KEY_CHANGED_WHILE_CHECKED };
    if (key.downSince) await markWorking(key, new Date(), ours);
    await prisma.botsAiProvider.updateMany({ where: { ...asChecked, ...claimed, ...ours }, data: { healthCheckedAt: new Date() } });
    if (held) await moveCheckTime(key.providerId, held.at, new Date());
  } else if (!(await markDown(key, result.reason, new Date(), { ...claimed, ...ours }))) {
    // A check claimed for a reply that marks nothing was overtaken by newer state, which is left as it is: its answer is no word on
    // the key as it is now, so nothing is done with it
    if (claim) {
      // Over all the same: the next check waits its turn
      await moveCheckTime(key.providerId, claim.at, new Date());
      return { ok: false, busy: true, message: result.message };
    }
    // Already Down: a plainer "stopped" never replaces a better explanation, but a rejection, no credit or a missing model does.
    await prisma.botsAiProvider.updateMany({
      where: { ...asChecked, ...ours },
      data: result.reason === 'stopped' || result.reason === 'errors' ? { healthCheckedAt: new Date() } : { healthCheckedAt: new Date(), downReason: result.reason },
    });
  }
  return result;
}

/** Moves a key's check time from one stamp to another, only while it is still the one given. */
async function moveCheckTime(providerId: string, from: Date, to: Date): Promise<boolean> {
  return (await prisma.botsAiProvider.updateMany({ where: { providerId, healthCheckedAt: from }, data: { healthCheckedAt: to } })).count > 0;
}

async function claimStands(key: KeyRow, claim: { at: Date; run: string }): Promise<boolean> {
  return !!(await prisma.botsAiProvider.findFirst({ where: { providerId: key.providerId, healthCheckedAt: claim.at, checkClaim: claim.run }, select: { providerId: true } }));
}

/**
 * A reply worked while this check was out, maybe on a model the check found refused: each is asked once more, so one that has just
 * worked is not marked on older word. A check model that answers now stays; one still refused gives way to the one tested.
 */
async function askedAgain(key: KeyRow, result: KeyCheck): Promise<KeyCheck> {
  const back: string[] = [];
  for (const model of result.refused ?? []) if (await answers(key, model)) back.push(model);
  if (back.length === 0) return result;
  const next: KeyCheck = { ...result, refused: result.refused?.filter((model) => !back.includes(model)), answered: [...(result.answered ?? []), ...back] };
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  if (next.ok && key.model && kind && back.includes(cleanModelId(key.model, kind))) delete next.checkModel;
  return next;
}

/** Said (the key is left as it is) when it was edited while it was being checked. */
export const KEY_CHANGED_WHILE_CHECKED = 'The key was changed while it was being checked. Check it again.';

/**
 * The key's check model went and another one answered: it is saved with what the provider says about it (#575). False when the key's address,
 * secret or kind changed while it was checked: the answer was about the old ones, nothing was saved, and the check must not be recorded.
 */
async function saveCheckModel(key: KeyRow, model: string, facts: ModelFacts, only: Prisma.BotsAiProviderWhereInput): Promise<boolean> {
  const caps = cleanFacts(facts);
  // The check took a while: settings saved meanwhile (a new label, say) are kept
  const saved = await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
  const settings: Record<string, unknown> = { ...(((saved ? saved.settings : key.settings) as Record<string, unknown> | null) ?? {}) };
  if (Object.keys(caps).length > 0) settings.caps = caps;
  else delete settings.caps;
  // The key's row and the Bricks that follow its check model change together (lib/ai-key-refusals.ts): the refusals they had on the old model are not the
  // new one's, and are taken out in the same step. Bricks on a model of their own keep theirs, and so does a check that leaves the model as it was
  const count = await replaceCheckModelOfKey(key, model, { settings: settings as Prisma.InputJsonValue, supportsVision: caps.vision ?? null }, only);
  // Nothing saved: the key's configuration changed meanwhile (the check says nothing about the new one), or someone changed the model (theirs stands)
  if (count === 0) return await keyConfigStillCurrent(key);
  forgetKeyModels(key.providerId);
  return true;
}

/**
 * Names the refusals a key has had since a reply last worked on it (a reply that works clears the name). Read when a refusal is
 * reported, before anything is waited for: a check for it is claimed, and counts, only while the key still carries that name.
 */
async function nameRefusalRun(key: KeyRow): Promise<string | null> {
  const asRead = { providerId: key.providerId, ownerId: { not: null }, downSince: null, ...keyConfigWhere(key) };
  return await prisma.$transaction(async (tx) => {
    // A write that changes nothing takes the key's row until the transaction ends, so no reply that works lands between naming
    // the run and reading the name
    const held = await tx.botsAiProvider.updateMany({ where: asRead, data: { refusedInARow: { increment: 0 } } });
    if (held.count === 0) return null;
    // Every refusal claims a check or finds one claimed minutes ago, so a check time this old means nothing was refused since
    await tx.botsAiProvider.updateMany({ where: { ...asRead, healthCheckedAt: { lt: new Date(Date.now() - RUN_STALE_MS) } }, data: { refusedInARow: 0, checkClaim: null, healthCheckedAt: overdue() } });
    await tx.botsAiProvider.updateMany({ where: { ...asRead, checkClaim: null }, data: { checkClaim: randomUUID() } });
    return (await tx.botsAiProvider.findUnique({ where: asRead, select: { checkClaim: true } }))?.checkClaim ?? null;
  });
}

/**
 * Marks a key tested by a real reply. The reply names the Brick's choice number and model, and both must still be the Brick's: a change of
 * the key's address or of the model gives the number anew, so a late reply about what the key was before marks nothing. The key's row is
 * held first, as an edit holds it, so the Brick is read after any edit that was saving.
 */
async function markTested(providerId: string, botId: string, model: string, assignment: number): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const key = await tx.$queryRaw<{ model: string | null }[]>`SELECT "model" FROM "bots_ai_providers" WHERE "provider_id" = ${providerId} AND "tested" = false AND "down_since" IS NULL FOR UPDATE`;
    if (key.length === 0) return;
    const bot = await tx.bot.findFirst({ where: { id: botId, aiProviderRef: providerId, aiAssignmentRev: assignment, deletedAt: null }, select: { aiModel: true } });
    if (!bot || (bot.aiModel ?? key[0].model) !== model) return;
    await tx.botsAiProvider.updateMany({ where: { providerId, tested: false }, data: { tested: true, testedAt: new Date() } });
  });
}

/**
 * A provider also answers 403 for one message it will not take (OpenRouter does for a message its moderation flags), and 402 for one
 * that costs more than the credit left. Whoever talks to the Brick writes that message, so either one on a reply only asks for a check,
 * with our own fixed words, and the check decides. At most one in RECHECK_MS for a key: the time is claimed in one statement, so many
 * such replies at once make one check.
 */
async function checkAfterReply(key: KeyRow, run: string, sent: string | undefined, now = new Date()): Promise<KeyCheck | null> {
  const stamp = heldStamp(now);
  const claimed = await prisma.botsAiProvider.updateMany({
    where: {
      providerId: key.providerId,
      ownerId: { not: null },
      downSince: null,
      // Only for the key as it was read: a late report about an edited key leaves the new one its check
      ...keyConfigWhere(key),
      // ...and only while no reply has worked since this one was reported
      checkClaim: run,
      OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }],
    },
    data: { healthCheckedAt: stamp },
  });
  return claimed.count > 0 ? await checkAndRecord(key, { afterReply: true, claim: { at: stamp, run }, sent }) : null;
}

/** One more 402 in this key's run, in one statement; the run's length now. A report about a key edited or Down since adds nothing. */
async function countRefusedReply(key: KeyRow, run: string | null): Promise<number> {
  if (!run) return 0;
  // Only into the run this refusal was named to: a reply that works meanwhile ended it, and the count is not started again by it
  const bumped = await prisma.botsAiProvider
    .update({ where: { providerId: key.providerId, ownerId: { not: null }, downSince: null, checkClaim: run, ...keyConfigWhere(key) }, data: { refusedInARow: { increment: 1 } }, select: { refusedInARow: true } })
    .catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null;
      throw error;
    });
  return bumped?.refusedInARow ?? 0;
}

/**
 * One more failed reply on this model in the key's run; how many of the run were on it now. A run mixes the key's models, and
 * only a model's own count speaks for it. `first`: the run has just started, so what the last one left is dropped.
 */
async function countOnModel(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, providerId: string, model: string, first: boolean): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number | null }[]>`
    UPDATE "bots_ai_providers"
    SET "settings" = jsonb_set(COALESCE("settings", '{}')::jsonb, '{failedOn}',
      (CASE WHEN ${first} THEN '{}'::jsonb ELSE COALESCE("settings"::jsonb -> 'failedOn', '{}'::jsonb) END)
      || jsonb_build_object(${model}::text, (CASE WHEN ${first} THEN 0 ELSE COALESCE(("settings"::jsonb -> 'failedOn' ->> ${model}::text)::int, 0) END) + 1))
    WHERE "provider_id" = ${providerId}
    RETURNING ("settings"::jsonb -> 'failedOn' ->> ${model}::text)::int AS "n"`;
  return rows?.[0]?.n ?? 0;
}

/** Whether this Brick may be served on this key now, by the rule its credentials go by. */
async function mayRunOn(key: Pick<KeyRow, 'providerId' | 'ownerId'>, botId: string): Promise<boolean> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true, aiProviderRef: true } });
  // Read here, not taken from the report: a Brick moved to another key meanwhile spends nothing on the one it left
  if (!bot || bot.deletedAt || bot.aiProviderRef !== key.providerId) return false;
  return (await checkKeyForBot({ keyId: key.providerId, keyOwnerId: key.ownerId, bot })).ok;
}

/**
 * Whether this Brick can be served this model on this key now: the one its pick leads to, or the one served instead, under the lend
 * that applies to it (its room's universe; for a Brick with no room, also each universe the key is lent to, where it answers others).
 */
async function canBeServed(key: Pick<KeyRow, 'providerId' | 'model' | 'settings'>, botId: string, sent: string): Promise<boolean> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { aiModel: true, roomId: true } });
  if (!bot) return false;
  let lends: (string[] | null)[];
  if (bot.roomId === null) {
    const others = await prisma.aiKeyLend.findMany({ where: { providerId: key.providerId }, select: { models: true } });
    lends = [null, ...others.map((lend) => lendModels(lend.models))];
  } else {
    const room = await prisma.room.findUnique({ where: { id: bot.roomId }, select: { world: { select: { universeId: true } } } });
    const lent = room ? await prisma.aiKeyLend.findUnique({ where: { providerId_universeId: { providerId: key.providerId, universeId: room.world.universeId } }, select: { models: true } }) : null;
    if (!lent) return false;
    lends = [lendModels(lent.models)];
  }
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  const clean = (model: string) => (kind ? cleanModelId(model, kind) : model);
  const own = { model: key.model ?? null, settings: key.settings };
  return lends.some((lend) => [wantedModel(bot, own, lend), servedModel(bot, own, lend)].some((model) => !!model && clean(model) === clean(sent)));
}

/**
 * A use of AI inside a page was refused in a way that may be about the key or only about that one request, so it is checked as a
 * refused reply is (`checkAfterReply`): the check decides, at most one in RECHECK_MS for a key, and a reply that works meanwhile
 * ends it, so a key that just answered is not marked Down. A key that is Down already is `recheckIfDue`'s.
 */
export async function checkAfterRefusal(providerId: string, now: Date, sent: string | undefined, keyVersion: string): Promise<void> {
  const key = await prisma.botsAiProvider.findFirst({ where: { providerId, ownerId: { not: null }, downSince: null }, select: KEY_SELECT });
  if (!key || keyVersion !== keyVersionOf(key)) return;
  const run = await nameRefusalRun(key);
  if (run) await checkAfterReply(key, run, sent, now);
}

/**
 * A reply on a personal key worked or failed (the bot server tells us, by bot id, only for replies it really sent
 * through the key). A success clears a run of failures; two failures in a row, or a rejection, mark the key Down (a 402 or 403 only
 * when a check of the key fails too: `checkAfterReply`). A Down
 * key is not on the replies' path, so only a check brings it back. A missing model (404) is about that bot's model only
 * (#575): the bot moves to another model its lend allows and the key stays Working, when the provider's list says so.
 */
export async function recordReply(
  providerId: string,
  outcome: { ok: true } | { ok: false; rejected?: boolean; status?: number },
  botId?: string,
  /**
   * The model the reply was sent on, as the bot server was told it: the Brick's run of refused replies is changed (counted or cleared) only while the
   * Brick is still on it. A report without one (a reply served to someone else on a model a lend narrowed, or from a bot server that does not send it
   * yet) still counts for the key's health, as before, and leaves every run alone.
   */
  model?: string,
  /** The number of the Brick's choice of key and model the reply went out on (`ai_assignment_rev`, served with its credentials), when the bot server sends it. */
  assignment?: number,
  /**
   * The model the reply was sent on, whoever it was served to (health is kept for each model, so this is the one a refusal is
   * about), and which address and secret of the key it went out on, as served with the credentials.
   */
  { sentModel, keyVersion }: { sentModel?: string; keyVersion?: string } = {},
): Promise<void> {
  const sent = sentModel ?? model;
  const key = await prisma.botsAiProvider.findFirst({ where: { providerId, ownerId: { not: null } }, select: { ...KEY_SELECT, failedReplies: true, refusedInARow: true, tested: true } });
  if (!key) return;
  // A reply that went out before the key's address or secret was edited says nothing about the key as it is now
  if (keyVersion !== undefined && keyVersion !== keyVersionOf(key)) return;
  // Already Down: replies are not going through this key now, so a report says nothing new
  if (key.downSince) return;
  if (outcome.ok) {
    // Only for a report that says which address and secret it went out on: one that doesn't may be from the ones before an edit
    if (sent && keyVersion !== undefined) await noteAnswered(key, sent);
    // A reply that works ends both runs, on the key as it was read (one edited since has runs of its own). Which run there is, is asked of the row:
    // a refusal counted since the read is ended too
    await prisma.botsAiProvider.updateMany({
      where: { providerId, downSince: null, ...keyConfigWhere(key), OR: [{ failedReplies: { gt: 0 } }, { refusedInARow: { gt: 0 } }, { checkClaim: { not: null } }] },
      data: { failedReplies: 0, refusedInARow: 0, checkClaim: null },
    });
    // A real reply is the test a key saved without one was waiting for, only when it went out on the key as it is now
    if (key.tested === false && botId && model !== undefined && assignment !== undefined) await markTested(providerId, botId, model, assignment);
    // A reply that works on a marked model may have begun before it broke: the model is asked again before the mark comes off. Asking spends a
    // call on the owner's key, so it takes a Brick that may be served that model, and one model is asked at most once in RECHECK_MS
    if (sent && isRefusedModel(key.settings, sent) && (!botId || ((await mayRunOn(key, botId)) && (await canBeServed(key, botId, sent)))) && claimAsk(`${providerId}|${sent}|worked`)) await askModelNow(key, sent);
    // ...and what was remembered of its failures goes once its mark is off (it stays while the model is still refused)
    if (sent && timesTripped(key.settings, sent) > 0) await forgetTripped(key, sent);
    // One reply that works is the proof the model takes that Brick's requests: it leaves the run, the others stay. A reply of a Brick that was
    // never refused changes nothing (the statement finds no entry). A passing check does not do this (the tiny request it sends is the one that passed all along).
    // ...and only that reply: a late one that went out on a model the Brick has left says nothing about the one it is on now (this key's row only,
    // which is the one this holds: a stale run on another key is cleared by the change that moved the Brick). Whether the Brick has a run is
    // decided under the key's row, never from the read above: a refusal that is not committed yet is not in it, and would be left standing
    if (botId && key.ownerId && model !== undefined) {
      const ownerId = key.ownerId;
      await prisma.$transaction(async (tx) => {
        if (await stillOnThisChoice(tx, providerId, ownerId, botId, model, assignment)) await clearBricksRefusals([botId], tx, { onlyKey: providerId });
      });
    }
    return;
  }
  // A 401, or a rejection that came with no status, is about the key, whatever model it came from
  const aboutTheKey = outcome.status === 401 || (outcome.status === undefined && outcome.rejected === true);
  // A model already known to be refused: its replies are served on another one by now, and this says nothing new (a timeout
  // that was still on its way included)
  if (!aboutTheKey && sent && isRefusedModel(key.settings, sent)) return;
  // These can end with this model asked on the owner's key and marked, so they take more than a report's word that the Brick uses it
  const mayAsk = outcome.status === 402 || outcome.status === 403 || judgeFailedReply(outcome.status, outcome.rejected === true).counts;
  if (mayAsk && !aboutTheKey && sent && botId && !(await canBeServed(key, botId, sent))) return;
  // Whatever the reporter made of it: a bot server calls every 403 a rejection
  if (outcome.status === 402 || outcome.status === 403) {
    // What this reply adds to a run is added before the check is waited for, so a reply that works meanwhile clears it with the rest
    const run = await nameRefusalRun(key);
    // A 403 is also that Brick's request turned down, but it may be the model or the key: its run is opened now, and counted
    // only when the check has not found either at fault
    let noted: string | null = null;
    let refused = 0;
    const count = async () => {
      if (noted && botId) await countRefusal(providerId, botId, noted);
    };
    if (outcome.status === 403) noted = await noteRefusal(key, botId, model, assignment, { later: true });
    // A key low on credit can pass the short check while its real replies keep getting a 402
    else if ((refused = await countRefusedReply(key, run)) >= REFUSED_IN_A_ROW_TO_DOWN) {
      // Asked every fifth, not on each one that follows
      if (refused % REFUSED_IN_A_ROW_TO_DOWN !== 0) return;
      // Unless the run is one model's: it has no credit when asked alone, and another of the key's models replies
      const whose = sent && (!botId || (await mayRunOn(key, botId))) ? await isItThisModel(key, sent, { credit: true, run: 'refusedInARow', name: run }) : 'key';
      if (whose === 'alone') return;
      // Another model could not say: it is asked again after as many more, a few times. After that, with not one reply working in
      // between, the refusals stand on their own
      if (whose === 'unsure' && refused < REFUSED_IN_A_ROW_EVEN_IF_UNSURE) return;
      // Only while the run that was asked about still stands: a reply that worked while the models were asked ended it
      await markDown(key, 'credit', new Date(), { refusedInARow: { gte: REFUSED_IN_A_ROW_TO_DOWN }, checkClaim: run });
      return;
    }
    // A check spends a call on the owner's key, so it is made only for a Brick that may be served on that key now
    if (!run || (botId && !(await mayRunOn(key, botId)))) {
      // No check times this run, so the refusal itself says when the last one was: a check stays due
      if (run) await prisma.botsAiProvider.updateMany({ where: { providerId, downSince: null, ...keyConfigWhere(key), OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: overdue() } }] }, data: { healthCheckedAt: overdue() } });
      return await count();
    }
    const check = await checkAfterReply(key, run, sent);
    // The key had its check for now, so a second model that is refused is asked on its own turn
    let asked = false;
    if (!check && sent) {
      // ...at most once in the same wait, however many 402s land between working replies
      if (outcome.status === 402) {
        if (claimAsk(`${providerId}|${sent}|credit`)) await isItThisModel(key, sent, { credit: true, run: 'refusedInARow', name: run });
      } else asked = await askSentModelIfDue(key, sent);
    }
    // Only a check that says the key itself is Down, or the model refused: one that could not tell leaves the Brick's run as it is
    const keyDown = check && !check.ok && !('busy' in check) && check.reason !== 'stopped';
    const modelRefused = !!sent && !!check?.refused?.includes(sent);
    // The run so far was on a model now marked: it is not carried over to the next one
    // ...only in the run this check was made for: refusals counted since a reply worked are a new one
    if (modelRefused && outcome.status === 402) await prisma.botsAiProvider.updateMany({ where: { providerId, downSince: null, checkClaim: run, ...keyConfigWhere(key) }, data: { refusedInARow: 0 } });
    if (!(keyDown || modelRefused || asked)) await count();
    return;
  }
  const verdict = judgeFailedReply(outcome.status, outcome.rejected === true);
  if (!verdict.counts) {
    // Counted for nothing toward Down (the key is not the problem), but a run of them is what the owner is told about
    if (!outcome.rejected && isModelRefusal(outcome.status)) await noteRefusal(key, botId, model, assignment);
    return;
  }
  if (verdict.down) {
    const decided = verdict.down === 'model' && botId ? await moveBotOffGoneModel(key, botId, assignment, sent) : false;
    if (decided === true) return;
    // The model that was missing now says no credit: that can be its own, when another of the key's models replies
    if (decided === 'credit' && sent) {
      const whose = await isItThisModel(key, sent, { credit: true, trustReplies: true });
      if (whose === 'alone') return;
      // Another model could not say: the key is left as it is, but not for ever
      if (whose === 'unsure' && (await countRefusedReply(key, await nameRefusalRun(key))) < REFUSED_IN_A_ROW_EVEN_IF_UNSURE) return;
    }
    // The model is gone and the key could not be moved off it (a provider with no model list): another model in use answering
    // shows the key works, so only that model is Not working
    if (!decided && verdict.down === 'model' && botId && (await otherModelAnswers(key, botId, sent))) return;
    // Asking again can show the key itself was refused or ran out of credit: it is Down for that, not for a model. A
    // model that answers when asked again counts the failure as any other, below.
    if (decided !== 'count') {
      await markDown(key, decided || verdict.down);
      return;
    }
  }
  // The key can be revoked between the read above and this count: then there is nothing left to count and the report is done
  // The key's count and the model's move together: the first write holds the row until the second is in
  const bumped = await prisma
    .$transaction(async (tx) => {
      // The run's name: a count that a reply emptied and later failures filled again is another run
      await tx.$executeRaw`UPDATE "bots_ai_providers" SET "failed_run" = ${randomUUID()} WHERE "provider_id" = ${providerId} AND ("failed_replies" = 0 OR "failed_run" IS NULL)`;
      const { failedReplies, failedRun } = await tx.botsAiProvider.update({ where: { providerId }, data: { failedReplies: { increment: 1 } }, select: { failedReplies: true, failedRun: true } });
      return { failedReplies, run: failedRun, onSent: sent ? await countOnModel(tx, providerId, sent, failedReplies === 1) : 0 };
    })
    .catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null;
      throw error;
    });
  if (!bumped) return;
  const { onSent } = bumped;
  if (bumped.failedReplies < FAILED_REPLIES_TO_DOWN) return;
  if (sent && (!botId || (await mayRunOn(key, botId)))) {
    // A model that answers when asked is not condemned on two failures (one may have been another model's): only on a long run
    const trustReplies = onSent >= REFUSED_IN_A_ROW_TO_DOWN;
    // Asking spends calls on the owner's key: one run asks about one model once in RECHECK_MS, and once more when its own
    // replies are proof enough. Failures that keep coming meanwhile are counted and ask nothing
    if (bumped.run && !claimAsk(`${providerId}|${sent}|failed|${trustReplies}|${bumped.run}`)) return;
    const verdict = await isItThisModel(key, sent, { trustReplies, run: 'failedReplies', name: bumped.run });
    if (verdict !== 'key') return;
  }
  // Only while the run this failure was counted in is still the one that is long enough: a reply that worked meanwhile ended it
  await markDown(key, 'errors', new Date(), { failedReplies: { gte: FAILED_REPLIES_TO_DOWN }, failedRun: bumped.run });
}

/** Whose the failures are: that model's alone (it is marked), nobody's yet (it answers when asked, or another could not say), or the whole key's. */
type ModelVerdict = 'alone' | 'answers' | 'unsure' | 'key';
type ModelQuestion = {
  /** The replies themselves are proof enough: the model is not asked alone first. */
  trustReplies?: boolean;
  /** Only "no credit" from the model itself counts against it. */
  credit?: boolean;
  /** The count the failures are kept in: a reply that works empties it, and then nothing is marked. */
  run?: 'failedReplies' | 'refusedInARow';
  /** The name of the run these failures were counted in: once another has that count, this question is about a run that ended. */
  name?: string | null;
};

/** Failures reported together share one question, so a burst of them makes one set of calls on the owner's key. */
const asking = new Map<string, Promise<ModelVerdict>>();

function isItThisModel(key: KeyRow, sent: string, question: ModelQuestion): Promise<ModelVerdict> {
  const id = `${key.providerId}|${keyConfigOf(key)}|${sent}|${JSON.stringify(question)}`;
  const running = asking.get(id);
  if (running) return running;
  const answer = askWhose(key, sent, question).finally(() => asking.delete(id));
  asking.set(id, answer);
  return answer;
}

/** Whether another model in use answers on this key (the failing one alone is then marked Not working), or could not say just now. */
async function otherModelAnswers(key: KeyRow, botId: string, sent: string | undefined): Promise<boolean> {
  const failing = sent ?? (await prisma.bot.findUnique({ where: { id: botId }, select: { aiModel: true } }))?.aiModel ?? key.model;
  return !!failing && (await isItThisModel(key, failing, { trustReplies: true })) !== 'key';
}

/**
 * Replies keep failing on one model (timeouts, busy, server errors, no credit). Another of the key's models is asked: when one
 * answers, the failure is that model's, so it alone is marked Not working and the key stays Working. Nothing else of the owner's
 * changes: these pass, so the check model stays the one they chose and is asked again like any marked model.
 */
async function askWhose(key: KeyRow, sent: string, { trustReplies = false, credit = false, run, name }: ModelQuestion): Promise<ModelVerdict> {
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return 'key';
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return 'key';
  }
  const address = key.endpoint ?? undefined;
  const failing = cleanModelId(sent, info.kind);
  const models = await probeModels({ kind: info.kind, address, apiKey });
  // Busy or a server error says nothing about the key. A run of failed replies is different: a provider that stopped answering is Down
  const noWord = (reason: ProbeFailure) => run !== 'failedReplies' && (reason === 'busy' || reason === 'unreachable');
  // A busy list is no word on the key, and one that can't be had is none on refusals for credit either
  if (!models.ok && !models.noList) return models.reason === 'busy' ? (run === 'failedReplies' ? 'key' : 'unsure') : credit && noWord(models.reason) ? 'unsure' : 'key';
  // The run these failures belong to, as it is before anything is waited for
  const seen = run ? await prisma.botsAiProvider.findFirst({ where: { providerId: key.providerId }, select: { failedReplies: true, refusedInARow: true, checkClaim: true, failedRun: true } }) : null;
  const runName = run === 'failedReplies' ? name ?? seen?.failedRun : name ?? seen?.checkClaim;
  const sameRun = run === 'failedReplies' ? seen?.failedRun === runName : seen?.checkClaim === runName;
  // A reply has worked since these failures were counted: there is no run left to judge
  if (run && seen && (seen[run] === 0 || (runName && !sameRun))) return 'answers';
  const listed = models.ok ? models.models.filter((model) => model !== failing && models.facts?.[model]?.tools !== false && !isRefusedModel(key.settings, model)) : [];
  // The models bots are on count too, listed or not, and marked ones before the key is judged
  const used = (await botModels(key, info.kind)).filter((model) => model !== failing);
  const others = [...new Set([...listed, ...used.filter((model) => !isRefusedModel(key.settings, model))])];
  if (others.length === 0 && used.length === 0) return 'key';
  if (!trustReplies) {
    const own = await probeChat({ kind: info.kind, address, apiKey, model: failing, withTool: true });
    if (own.ok) await noteAnswered(key, failing);
    if (own.ok || own.reason === 'request') return 'answers';
    if (credit && own.reason !== 'credit') return noWord(own.reason) ? 'unsure' : 'answers';
  }
  const check = key.model ? cleanModelId(key.model, info.kind) : null;
  const found = await answeringBeforeDown({ kind: info.kind, address, apiKey, withTool: true }, others, used, check && others.includes(check) ? check : info.suggestedModel, models.ok ? models.facts : {}, undefined, (model) => isRefusedModel(key.settings, model));
  if (!found.ok) return noWord(found.reason) ? 'unsure' : 'key';
  await noteAnswered(key, found.model);
  // Marked on the word of real replies, with the tiny test not asked: it is remembered, as that test may well pass
  // A reply worked while this was asked: nothing is marked on older word. Looked at in the same step as the mark is written, and
  // only for the run that was seen (a new one started since has not reached its count, or carries another name)
  const stillTheRun = run && seen ? { [run]: { gte: Math.max(1, seen[run]) }, ...(runName ? (run === 'failedReplies' ? { failedRun: runName } : { checkClaim: runName }) : {}) } : {};
  const marked = await markModels(key, { refused: [failing], standIn: found.model, ...(isRefusedModel(key.settings, found.model) ? { answered: [found.model] } : {}), ...(credit && !trustReplies ? { unpaid: [failing] } : {}) }, { onReplies: trustReplies && run === 'failedReplies', seen: refusedModels(key.settings), only: stillTheRun });
  if (!marked) return 'answers';
  // The run that was judged is over; one begun since the mark was written keeps its count, and so does the run of the other
  // kind of failure, which this did not judge
  await prisma.botsAiProvider.updateMany({ where: { providerId: key.providerId, downSince: null, ...keyConfigWhere(key), ...stillTheRun }, data: (run ?? (credit ? 'refusedInARow' : 'failedReplies')) === 'refusedInARow' ? { refusedInARow: 0 } : { failedReplies: 0 } });
  return 'alone';
}

/**
 * Waits for a check a bot's reply depends on, at most CHECK_WAIT_MS: a provider that hangs must not hold the request for the
 * whole probe time. Says whether the check finished; one that did not goes on in the background.
 */
export async function waitForCheck(running: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    running.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), CHECK_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return finished;
}

/**
 * If the key is Down and has not been checked for 5 minutes, checks it (one request claims the check, so a busy bot does
 * not make a pile of them). Returns the key as it is after. With Stop replying the answer waits for the check, so a key
 * that came back is used at once; with Universe AI answering meanwhile, it does not.
 */
export async function recheckIfDue(key: KeyRow, now = new Date()): Promise<KeyRow> {
  if (!key.downSince) return key;
  const due = !key.healthCheckedAt || now.getTime() - key.healthCheckedAt.getTime() >= RECHECK_MS;
  if (!due) return key;
  // A database error here must not fail the bot's request: the key stays as it is, so the owner's choice still applies
  try {
    const held = { at: heldStamp(now) };
    const claimed = await prisma.botsAiProvider.updateMany({
      where: {
        providerId: key.providerId,
        downSince: { not: null },
        OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }],
      },
      data: { healthCheckedAt: held.at },
    });
    if (claimed.count === 0) return key;
    const running = checkAndRecord(key, { held }).catch(async (error) => {
      console.error('[AiKeys] Recheck failed:', error instanceof Error ? error.message : 'unknown');
      // A check that broke waits its turn like any other
      await moveCheckTime(key.providerId, held.at, new Date()).catch(() => false);
    });
    if (key.ifDown !== 'stop') {
      void running;
      return key;
    }
    // Past the wait the key stays as it is (so the bot rests) and the check goes on in the background and records its result
    if (!(await waitForCheck(running))) return key;
    return (await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: KEY_SELECT })) ?? key;
  } catch (error) {
    console.error('[AiKeys] Recheck failed:', error instanceof Error ? error.message : 'unknown');
    return key;
  }
}
