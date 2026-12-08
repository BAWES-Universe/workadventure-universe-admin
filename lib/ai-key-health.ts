import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { RECHECK_MS } from '@/lib/key-recheck';
import { decryptApiKey } from '@/lib/encryption';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId, probeChat, probeModels, type ModelFacts, type ProbeFailure } from '@/lib/ai-key-models';
import { addNotice, clearNotices } from '@/lib/notices';
import { moveBotOffGoneModel } from '@/lib/ai-key-model-gone';
import { firstAnswering } from '@/lib/ai-key-answering';
import { cleanFacts, forgetKeyModels } from '@/lib/ai-key-model-list';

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
 */
export type ReplyVerdict = { counts: false } | { counts: true; down?: DownReason };

export function judgeFailedReply(status: number | undefined, rejected = false): ReplyVerdict {
  if (rejected || status === 401 || status === 403) return { counts: true, down: 'rejected' };
  if (status === 402) return { counts: true, down: 'credit' };
  if (status === 404) return { counts: true, down: 'model' };
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return { counts: false };
  return { counts: true };
}

/** Replies in a row the provider must turn down before the key says "Refusing requests" and its owner is told (once). */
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
const REFUSING_NOTICE = 'ai-key-refusing';
const refusingPrefix = (providerId: string) => `refusing:${providerId}:`;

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
      ? 'Bots on it are resting until it’s back.'
      : own
        ? 'Bots on it reply on Universe AI until it’s back, so their conversations leave your computer meanwhile.'
        : 'Bots on it reply on Universe AI until it’s back.';
  try {
    await addNotice({
      userId: key.ownerId,
      kind: KIND_NOTICE,
      dedupeKey: `${noticePrefix(key.providerId)}${since.toISOString()}`,
      title: `${key.name} is down`,
      badge: 'Down',
      body: `${what} ${meanwhile} Universe checks again, at most every 5 minutes, whenever a bot needs it, and switches back as soon as the key answers.`,
      href: '/admin/you/ai-keys',
    });
  } catch (error) {
    console.error('[AiKeys] Could not tell the key owner:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Marks a Working key Down, once: only the call that flips it writes the notice. Returns true if it flipped. */
export async function markDown(key: KeyRow, reason: DownReason, now = new Date()): Promise<boolean> {
  const flipped = await prisma.botsAiProvider.updateMany({
    where: { providerId: key.providerId, ownerId: { not: null }, downSince: null },
    data: { downSince: now, downReason: reason, failedReplies: 0, healthCheckedAt: now },
  });
  if (flipped.count === 0) return false;
  await tellOwner(key, now, reason);
  return true;
}

/** Dismisses the "is down" and "refusing" notices of a key that is being removed, so they don't point at a key that no longer exists. */
export async function clearDownNotice(ownerId: string, providerId: string): Promise<void> {
  await clearNotices(ownerId, KIND_NOTICE, noticePrefix(providerId));
  await clearNotices(ownerId, REFUSING_NOTICE, refusingPrefix(providerId));
}

/**
 * Tells the owner once per run that the key's model refuses their Bricks' replies. Nothing moves: both ways out are buttons the
 * owner presses (on the key's card, or in the chat the same words reach). Never throws: a notice that could not be written must
 * not lose the report.
 */
async function tellOwnerRefusing(key: Pick<KeyRow, 'providerId' | 'ownerId' | 'settings' | 'model'>, count: number, refusedSince: Date, botId: string): Promise<void> {
  if (!key.ownerId) return;
  try {
    const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
    const label = info?.label ?? 'The provider';
    const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { aiModel: true } });
    const model = bot?.aiModel ?? key.model ?? null;
    await addNotice({
      userId: key.ownerId,
      kind: REFUSING_NOTICE,
      dedupeKey: `${refusingPrefix(key.providerId)}${refusedSince.toISOString()}`,
      title: `Your ${label} key's model refused ${count} replies`,
      badge: 'Refusing',
      body: `Your Brick tried to answer${model ? ` on ${model}` : ''} and ${label} turned each one down. Pick another model, or let this Brick use Universe AI. Nothing moves unless you press.`,
      href: '/admin/you/ai-keys',
    });
  } catch (error) {
    console.error('[AiKeys] Could not tell the key owner about refusals:', error instanceof Error ? error.message : 'unknown');
  }
}

/** How many of the owner's Bricks one run remembers: enough for a real key, a bound for a bad one. */
const REFUSED_BOTS_MAX = 20;

/**
 * One more reply the provider turned down as a request it will not take. Only the key owner's own Bricks count (a room bot in a
 * universe the key is lent to, or any other bot on it, would make the owner's notice and buttons point at a Brick that never
 * failed). The run starts at the first (its time is the notice's once-per-run key, set in the same statement as the count, so
 * replies landing together cannot lose it), and from the third the key shows "Refusing requests" and the owner is told. A key
 * being revoked meanwhile leaves nothing to count.
 */
async function noteRefusal(key: KeyRow, botId?: string): Promise<void> {
  if (!botId || !key.ownerId) return;
  const brick = await prisma.bot.findFirst({ where: { id: botId, ownerId: key.ownerId, roomId: null, deletedAt: null }, select: { id: true } });
  if (!brick) return;
  const rows = await prisma.$queryRaw<{ refused_replies: number; refused_since: Date }[]>`
    UPDATE "bots_ai_providers"
    SET "refused_replies" = "refused_replies" + 1,
        "refused_since" = COALESCE("refused_since", now()),
        "refused_bot_ids" = CASE
          WHEN ${botId} = ANY("refused_bot_ids") OR cardinality("refused_bot_ids") >= ${REFUSED_BOTS_MAX} THEN "refused_bot_ids"
          ELSE array_append("refused_bot_ids", ${botId})
        END
    WHERE "provider_id" = ${key.providerId} AND "owner_id" IS NOT NULL
    RETURNING "refused_replies", "refused_since"`;
  const bumped = rows[0];
  if (!bumped) return;
  if (bumped.refused_replies === REFUSED_REPLIES_TO_SHOW) await tellOwnerRefusing(key, bumped.refused_replies, bumped.refused_since, botId);
}

/** Marks a Down key Working and clears its notice. Returns true if it flipped. */
export async function markWorking(key: Pick<KeyRow, 'providerId' | 'ownerId'>, now = new Date()): Promise<boolean> {
  const flipped = await prisma.botsAiProvider.updateMany({
    where: { providerId: key.providerId, ownerId: { not: null }, downSince: { not: null } },
    data: { downSince: null, downReason: null, failedReplies: 0, healthCheckedAt: now },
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

export type KeyCheck =
  | { ok: true; checkModel?: string; facts?: ModelFacts }
  | { ok: false; reason: DownReason; message: string }
  | { ok: false; busy: true; message: string };

/**
 * Asks the key's provider for its model list with the saved key: the same check Add key runs. Then the saved model must
 * really answer: a Down key must get one tiny chat reply from it before it is trusted again, and a key whose model is
 * not on the list is asked too (a list can miss an alias that chat accepts, so the chat reply decides, not the list).
 * A model list can answer while chat does not (the model was removed, the credit ran out).
 *
 * Since #575 the saved model is only the key's check model: bots pick their own. When the provider no longer has it but
 * lists others, one of those (its suggested model, else the first) becomes the check model and is asked instead, so a key
 * is never marked Down for one model it dropped (`checkModel` says which, for `checkAndRecord` to save).
 */
export async function checkKey(key: KeyRow): Promise<KeyCheck> {
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return { ok: false, reason: 'stopped', message: 'This key’s type is not known.' };
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return { ok: false, reason: 'rejected', message: 'The saved key can’t be read. Add it again.' };
  }
  const address = key.endpoint ?? undefined;
  const models = await probeModels({ kind: info.kind, address, apiKey });
  if (!models.ok && !models.noList) return failed(models);
  // A provider with no model list (typed model) is asked for a chat reply every time: nothing else proves the key
  // A kind whose model list is public proves nothing about the key, so only a chat reply does
  if (key.model && (!models.ok || info.keyCheck.type === 'chat' || key.downSince || !models.models.includes(cleanModelId(key.model, info.kind)))) {
    const chat = await probeChat({ kind: info.kind, address, apiKey, model: key.model, ...(models.ok ? {} : { noList: true }) });
    // The provider took the key and the model but refused this tiny request (a reasoning model that wants a bigger cap, say):
    // that is the request's problem, not the key's, and a real reply's 400 is not counted against a key either
    // A 404 is about that one model, listed or not: the first of the others that really answers becomes the check model
    const asked = cleanModelId(key.model, info.kind);
    // Bots with no model of their own reply with the check model and always offer tools, so one the provider says calls none
    // never becomes it, and the others are asked with a tool, as a bot asks
    const others = models.ok ? models.models.filter((model) => model !== asked && models.facts?.[model]?.tools !== false) : [];
    if (!chat.ok && chat.reason === 'gone' && others.length > 0) {
      const found = await firstAnswering({ kind: info.kind, address, apiKey, withTool: true }, others, info.suggestedModel, undefined, models.ok ? models.facts : {});
      // None answering says why; a refused call with a tool in it says less than the check model being gone
      if (!found.ok) return failed(found.reason === 'request' ? chat : found);
      return { ok: true, checkModel: found.model, facts: (models.ok ? models.facts[found.model] : undefined) ?? {} };
    }
    if (!chat.ok && chat.reason !== 'request') return failed(chat);
  }
  return { ok: true };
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

/** Checks the key now and updates its state: Working if it answers, Down if not. Used by Check now and the 5-minute recheck. */
export async function checkAndRecord(key: KeyRow): Promise<KeyCheck> {
  const result = await checkKey(key);
  if ('busy' in result) {
    // Neither Working nor Down is proven: keep the state, and look again at the next due check
    await prisma.botsAiProvider.updateMany({ where: { providerId: key.providerId }, data: { healthCheckedAt: new Date() } });
    return result;
  }
  if (result.ok) {
    // The new check model is saved first: a save that fails leaves a Down key Down, so the next due check tries again
    if (result.checkModel) await saveCheckModel(key, result.checkModel, result.facts ?? {});
    await markWorking(key);
    await prisma.botsAiProvider.updateMany({ where: { providerId: key.providerId }, data: { healthCheckedAt: new Date() } });
  } else if (!(await markDown(key, result.reason))) {
    // Already Down: a plainer "stopped" never replaces a better explanation, but a rejection, no credit or a missing model does.
    await prisma.botsAiProvider.updateMany({
      where: { providerId: key.providerId },
      data: result.reason === 'stopped' || result.reason === 'errors' ? { healthCheckedAt: new Date() } : { healthCheckedAt: new Date(), downReason: result.reason },
    });
  }
  return result;
}

/** The key's check model went and another one answered: it is saved with what the provider says about it (#575). */
async function saveCheckModel(key: KeyRow, model: string, facts: ModelFacts): Promise<void> {
  const caps = cleanFacts(facts);
  // The check took a while: settings saved meanwhile (a new label, say) are kept
  const saved = await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
  const settings: Record<string, unknown> = { ...(((saved ? saved.settings : key.settings) as Record<string, unknown> | null) ?? {}) };
  if (Object.keys(caps).length > 0) settings.caps = caps;
  else delete settings.caps;
  const { count } = await prisma.botsAiProvider.updateMany({
    where: { providerId: key.providerId, ownerId: { not: null }, model: key.model ?? null },
    data: { model, settings: settings as Prisma.InputJsonValue, supportsVision: caps.vision ?? null },
  });
  // Someone changed the model meanwhile: theirs stands
  if (count === 0) return;
  forgetKeyModels(key.providerId);
}

/**
 * A reply on a personal key worked or failed (the bot server tells us, by bot id, only for replies it really sent
 * through the key). A success clears a run of failures; two failures in a row, or a rejection, mark the key Down. A Down
 * key is not on the replies' path, so only a check brings it back. A missing model (404) is about that bot's model only
 * (#575): the bot moves to another model its lend allows and the key stays Working, when the provider's list says so.
 */
export async function recordReply(
  providerId: string,
  outcome: { ok: true } | { ok: false; rejected?: boolean; status?: number },
  botId?: string,
): Promise<void> {
  const key = await prisma.botsAiProvider.findFirst({ where: { providerId, ownerId: { not: null } }, select: { ...KEY_SELECT, failedReplies: true, refusedReplies: true, refusedBotIds: true } });
  if (!key) return;
  // Already Down: replies are not going through this key now, so a report says nothing new
  if (key.downSince) return;
  if (outcome.ok) {
    if (key.failedReplies > 0) await prisma.botsAiProvider.updateMany({ where: { providerId }, data: { failedReplies: 0 } });
    // One reply that works is the proof the model takes that Brick's requests. The run is the refusing Bricks' together: a Brick that
    // works leaves it, and when the last one has left "Refusing requests" goes and the notice with it. A reply of a Brick that was never
    // refused changes nothing. A passing check does not do this (the tiny request it sends is the one that passed all along).
    if (key.refusedReplies > 0) {
      const refused = key.refusedBotIds;
      const someoneElse = !!botId && refused.length > 0 && !refused.includes(botId);
      const left = botId ? refused.filter((id) => id !== botId) : [];
      if (someoneElse) return;
      if (left.length > 0) {
        await prisma.botsAiProvider.updateMany({ where: { providerId }, data: { refusedBotIds: left } });
        return;
      }
      await prisma.botsAiProvider.updateMany({ where: { providerId }, data: { refusedReplies: 0, refusedSince: null, refusedBotIds: [] } });
      if (key.ownerId) {
        try {
          await clearNotices(key.ownerId, REFUSING_NOTICE, refusingPrefix(providerId));
        } catch (error) {
          console.error('[AiKeys] Could not clear the refusing notice:', error instanceof Error ? error.message : 'unknown');
        }
      }
    }
    return;
  }
  const verdict = judgeFailedReply(outcome.status, outcome.rejected === true);
  if (!verdict.counts) {
    // Counted for nothing toward Down (the key is not the problem), but a run of them is what the owner is told about
    if (!outcome.rejected && isModelRefusal(outcome.status)) await noteRefusal(key, botId);
    return;
  }
  if (verdict.down) {
    const decided = verdict.down === 'model' && botId ? await moveBotOffGoneModel(key, botId) : false;
    if (decided === true) return;
    // Asking again can show the key itself was refused or ran out of credit: it is Down for that, not for a model. A
    // model that answers when asked again counts the failure as any other, below.
    if (decided !== 'count') {
      await markDown(key, decided || verdict.down);
      return;
    }
  }
  // The key can be revoked between the read above and this count: then there is nothing left to count and the report is done
  const bumped = await prisma.botsAiProvider
    .update({ where: { providerId }, data: { failedReplies: { increment: 1 } }, select: { failedReplies: true } })
    .catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null;
      throw error;
    });
  if (bumped && bumped.failedReplies >= FAILED_REPLIES_TO_DOWN) await markDown(key, 'errors');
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
    const claimed = await prisma.botsAiProvider.updateMany({
      where: {
        providerId: key.providerId,
        downSince: { not: null },
        OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lt: new Date(now.getTime() - RECHECK_MS) } }],
      },
      data: { healthCheckedAt: now },
    });
    if (claimed.count === 0) return key;
    const running = checkAndRecord(key).catch((error) => {
      console.error('[AiKeys] Recheck failed:', error instanceof Error ? error.message : 'unknown');
    });
    if (key.ifDown !== 'stop') {
      void running;
      return key;
    }
    // A provider that hangs must not hold the bot's request for the whole probe time: past the wait the key stays as it is
    // (so the bot rests) and the check goes on in the background and records its result.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      running.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CHECK_WAIT_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!finished) return key;
    return (await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: KEY_SELECT })) ?? key;
  } catch (error) {
    console.error('[AiKeys] Recheck failed:', error instanceof Error ? error.message : 'unknown');
    return key;
  }
}
