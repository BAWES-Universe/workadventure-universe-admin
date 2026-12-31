import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId, probeChat, refusedTinyRequest, NORMAL_REPLY_TOKENS } from '@/lib/ai-key-models';
import { RECHECK_MS } from '@/lib/key-recheck';
import { isRefusedModel, lendModels, listedFine, noModelWorks, refusedModels, standInOf } from '@/lib/ai-key-model-list';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { keyConfigWhere } from '@/lib/ai-key-refusals';
import { noteAnswered } from '@/lib/ai-key-answered';
import { addNotice, clearNotices } from '@/lib/notices';
import { reportFailure } from '@/lib/report-failure';

/** Writing which of a key's models work, and asking a refused one again (lib/ai-key-model-list.ts says what is kept). */

type MarkedKey = { providerId: string; endpoint: string | null; apiKeyEncrypted: string | null; settings: unknown; name?: string; ownerId?: string | null };

const NOTICE_KIND = 'ai-key-down';
/**
 * Every notice about single models of one key starts with this (with a model: that model's). The model is kept as a digest: no
 * model's prefix is the start of another's ("org/model" and "org/model:free"), and a long id still fits the notice's key.
 */
export const modelNoticePrefix = (providerId: string, model?: string) => `model:${providerId}:${model ? `${createHash('sha256').update(model).digest('hex').slice(0, 32)}:` : ''}`;

/**
 * Changes the refused models of the key as it was read (one edited since is left alone), with its row held, so changes landing
 * together keep each other's. `change` returns null to write nothing. True when written.
 */
async function changeMarks(key: MarkedKey, change: (marks: Record<string, string>, settings: Record<string, unknown>) => Record<string, string> | null, only: Prisma.BotsAiProviderWhereInput = {}): Promise<boolean> {
  const where = { providerId: key.providerId, ownerId: { not: null }, ...keyConfigWhere(key), ...only };
  return await prisma.$transaction(async (tx) => {
    // A write that changes nothing takes the key's row until the transaction ends
    const held = await tx.botsAiProvider.updateMany({ where, data: { refusedInARow: { increment: 0 } } });
    if (held.count === 0) return false;
    const row = await tx.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
    const settings: Record<string, unknown> = { ...((row?.settings as Record<string, unknown> | null) ?? {}) };
    const next = change(refusedModels(settings), settings);
    if (!next) return false;
    if (Object.keys(next).length > 0) settings.refusedModels = next;
    else delete settings.refusedModels;
    await tx.botsAiProvider.updateMany({ where, data: { settings: settings as Prisma.InputJsonValue } });
    return true;
  });
}

/**
 * Records models their provider refused, and takes out ones that answered. The owner is told once when a model stops working,
 * unless `quiet`: the caller tells them itself (a Brick it moved off the model).
 */
export async function markModels(
  key: MarkedKey,
  { refused = [], answered = [], unpaid = [], standIn }: { refused?: string[]; answered?: string[]; unpaid?: string[]; /** A model that answered while the refused one did not. */ standIn?: string },
  /** `seen`: the marks as they were when the models were asked. An answer takes off only the mark that was there then, never a later one. */
  /** `only`: what the key's row must still say for anything to be written, looked at with the row held. */
  /** `stuck`: no model the Bricks may use is answering, so on a "Stop replying" key they are quiet now. */
  { quiet = false, onReplies = false, seen, only, stuck = false }: { quiet?: boolean; onReplies?: boolean; seen?: Record<string, string>; only?: Prisma.BotsAiProviderWhereInput; stuck?: boolean } = {},
): Promise<boolean> {
  if (refused.length === 0 && answered.length === 0) return false;
  // Kept under the id the provider is asked with, whichever name the caller holds
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  const ids = (models: string[]) => (kind ? models.map((model) => cleanModelId(model, kind)) : models);
  [refused, answered, unpaid] = [ids(refused), ids(answered), ids(unpaid)];
  const now = new Date().toISOString();
  let added: string[] = [];
  let back: string[] = [];
  let cleared: string[] = [];
  const written = await changeMarks(key, (marks, settings) => {
    added = refused.filter((model) => !marks[model]);
    back = answered.filter((model) => marks[model] && (seen === undefined || marks[model] === seen[model]));
    if (refused.length === 0 && back.length === 0) return null;
    const tripped = trippedModels(settings);
    if (onReplies) {
      for (const model of added) tripped[model] = (tripped[model] ?? 0) + 1;
      settings.tripped = tripped;
    }
    // One that failed real replies is told of once, and its notice stays until a real reply works: the tiny test it passes says little
    added = added.filter((model) => !onReplies || tripped[model] === 1);
    cleared = back.filter((model) => !tripped[model]);
    const next = { ...marks };
    for (const model of back) delete next[model];
    for (const model of refused) next[model] = now;
    // What Bricks with no lend reply with while the check model is marked (`standInOf`): not one another check has marked meanwhile
    const [other] = standIn && refused.length > 0 ? ids([standIn]) : [];
    if (other && !next[other]) settings.standIn = other;
    return next;
  }, only);
  if (written && key.ownerId) await tellOwner(key.ownerId, key, quiet ? [] : added, cleared, now, unpaid, stuck);
  return written;
}

/** How often each model was marked for failing real replies, with none working since: { model: times }. */
function trippedModels(settings: unknown): Record<string, number> {
  const saved = (settings as { tripped?: unknown } | null)?.tripped;
  return saved && typeof saved === 'object' ? { ...(saved as Record<string, number>) } : {};
}

export function timesTripped(settings: unknown, model: string): number {
  const kind = kindInfo((settings as { kind?: unknown } | null)?.kind)?.kind;
  return trippedModels(settings)[kind ? cleanModelId(model, kind) : model] ?? 0;
}

/** A real reply worked on it: what was remembered of its failures goes, with the notice. */
export async function forgetTripped(key: MarkedKey, model: string): Promise<void> {
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  const id = kind ? cleanModelId(model, kind) : model;
  const written = await changeMarks(key, (marks, settings) => {
    const tripped = trippedModels(settings);
    if (marks[id] || !tripped[id]) return null;
    delete tripped[id];
    settings.tripped = tripped;
    return marks;
  });
  if (written && key.ownerId) await tellOwner(key.ownerId, key, [], [id], new Date().toISOString());
}

/**
 * A mark that stands with no notice open gets one: one made quietly for a move that then did not happen, or one whose notice
 * was cleared by a change that did not take the mark off.
 */
export async function tellStillMarked(key: MarkedKey, model: string, { stuck = false }: { stuck?: boolean } = {}): Promise<void> {
  const id = askedId(key, model);
  const stamp = await markedSince(key, id);
  if (stamp === null || !key.ownerId) return;
  try {
    const open = await prisma.userNotice.findFirst({ where: { userId: key.ownerId, kind: NOTICE_KIND, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, id) }, dismissedAt: null }, select: { id: true } });
    // Under a key of its own: a notice for this mark may have been written and cleared already
    if (!open) await tellOwner(key.ownerId, key, [id], [], `${stamp}:again`, [], stuck);
  } catch (error) {
    console.error('[AiKeys] Could not update the model notice:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-model-marks', '[AiKeys] Could not update the model notice (still marked)', error);
  }
}

/** Kept on a notice that has said Bricks stopped, whatever it says since: the ones `refreshStoppedNotices` looks after. */
const STOPPED_DATA = { stopped: true };

/**
 * The Bricks on a "Stop replying" key that have stopped, with nothing they may use working, when this model is part of the
 * reason for one of them. Null when none is. `lentOnly`: every one of them may use only some of the key's models.
 * `canPick`: the key lists a model that isn't marked, so there is another one to pick or allow.
 */
async function stoppedBricks(providerId: string, model: string): Promise<{ count: number; lentOnly: boolean; canPick: boolean; universeAi: boolean } | null> {
  const [key, bricks, lends] = await Promise.all([
    prisma.botsAiProvider.findUnique({ where: { providerId }, select: { model: true, settings: true } }),
    prisma.bot.findMany({ where: { aiProviderRef: providerId, deletedAt: null }, select: { aiModel: true, room: { select: { world: { select: { universeId: true } } } } } }),
    prisma.aiKeyLend.findMany({ where: { providerId }, select: { universeId: true, models: true } }),
  ]);
  if (!key) return null;
  let thisOne = false;
  const stopped = bricks.flatMap((brick) => {
    // A Brick in a room replies under that universe's lend. An owner's Brick replies to them on the whole key, and to other people under each lend
    const under = brick.room
      ? [lendModels(lends.find((one) => one.universeId === brick.room!.world.universeId)?.models)]
      : [null, ...lends.map((one) => lendModels(one.models))];
    const quiet = under.filter((lend) => noModelWorks(brick, key, lend));
    if (quiet.length === 0) return [];
    if (quiet.some((lend) => !lend || lend.includes(model) || brick.aiModel === model)) thisOne = true;
    return [quiet.includes(null) ? null : quiet[0]];
  });
  if (!thisOne) return null;
  // From the list as last read: none is asked for from here
  const canPick = (listedFine(key.settings) ?? 0) > 0;
  return { count: stopped.length, lentOnly: stopped.every((lend) => lend !== null), canPick, universeAi: !!(await resolveUniverseAiProvider()) };
}

/** What an owner whose Bricks have stopped is told: how many, and only what they can really do about it. */
function stoppedBody({ count, lentOnly, canPick, universeAi }: NonNullable<Awaited<ReturnType<typeof stoppedBricks>>>): string {
  const [stopped, them] = count === 1 ? ['1 Brick on this key has stopped replying.', 'it'] : [`${count} Bricks on this key have stopped replying.`, 'them'];
  const pick = `${lentOnly ? 'Allow' : 'Pick'} another model on this key`;
  const choose = '“Use Universe AI”, where each person uses their own replies';
  const ours = `We won’t switch ${them} without your choice.`;
  if (universeAi) return `${stopped} ${canPick ? `${pick}, or choose` : 'Choose'} ${choose}. ${ours}`;
  return `${stopped} ${canPick ? `${pick}.` : `${count === 1 ? 'It' : 'They'} can reply on this key again once a model works.`}`;
}

/** What the owner is told about one model that isn't working: first whether there is anything for them to do. */
function noticeBody(label: string, unpaid: boolean, stops: boolean, stuck: boolean, stopped: Awaited<ReturnType<typeof stoppedBricks>>): string {
  if (!unpaid && stopped) return stoppedBody(stopped);
  const ifNone = stops ? 'they stop replying until one works again' : 'they use Universe AI';
  const meanwhile = 'Bricks that use it reply with another model on this key';
  const after = 'Universe keeps trying, and Bricks set to it go back once it answers.';
  if (unpaid) return `Add credit or raise your limit at ${label} to fix this: it says there isn’t enough for this model on your key. Until then, ${meanwhile}. If none can, ${ifNone}. ${after}`;
  // Never said to someone whose Bricks are quiet: they may well have something to do
  return `${stops && stuck ? '' : 'You don’t have to do anything. '}${label} isn’t answering with this model on your key, so ${meanwhile} for now. If none can, ${ifNone}. ${after}`;
}

/** A notice that can't be written or cleared changes nothing about what is served. */
async function tellOwner(ownerId: string, key: MarkedKey, added: string[], back: string[], at: string, unpaid: string[] = [], stuck = false): Promise<void> {
  const label = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.label ?? 'The provider';
  try {
    for (const model of back) await clearNotices(ownerId, NOTICE_KIND, modelNoticePrefix(key.providerId, model));
    if (back.length > 0) await refreshStoppedNotices(ownerId);
    // What the Bricks do when no model on the key can, as the owner has it set now
    const stops = added.length > 0 && (await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { ifDown: true } }))?.ifDown === 'stop';
    const tell = async (model: string, stamp: string) => {
      const stopped = stops && !unpaid.includes(model) ? await stoppedBricks(key.providerId, model) : null;
      return addNotice({
        userId: ownerId,
        kind: NOTICE_KIND,
        dedupeKey: `${modelNoticePrefix(key.providerId, model)}${stamp}`,
        title: `${model} isn’t working on ${key.name ?? 'your key'}`.slice(0, 200),
        badge: 'Not working',
        body: noticeBody(label, unpaid.includes(model), stops, stuck, stopped),
        href: `/admin/you/ai-keys#key-${key.providerId}`,
        ...(stopped ? { data: STOPPED_DATA } : {}),
      });
    };
    for (const model of added) await tell(model, at);
    // The notices are written after the marks, so a change that landed in between is put right from the marks as they are now
    for (const model of added) {
      if ((await markedSince(key, model)) === null) await clearNotices(ownerId, NOTICE_KIND, modelNoticePrefix(key.providerId, model));
    }
    for (const model of back) {
      const stamp = await markedSince(key, model);
      if (stamp === null) continue;
      const open = await prisma.userNotice.findFirst({ where: { userId: ownerId, kind: NOTICE_KIND, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, model) }, dismissedAt: null }, select: { id: true } });
      if (!open) await tell(model, `${stamp}:again`);
    }
  } catch (error) {
    console.error('[AiKeys] Could not update the model notice:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-model-marks', '[AiKeys] Could not update the model notice', error);
  }
}

/**
 * Puts the open notices that say Bricks have stopped right: how many have now, or, once none has (a model answered, the owner
 * chose Universe AI, a Brick was given another model), what is true of the model instead. Run when a model answers and before
 * the person reads their notices. Never throws.
 */
export async function refreshStoppedNotices(ownerId: string): Promise<void> {
  try {
    const open = await prisma.userNotice.findMany({ where: { userId: ownerId, kind: NOTICE_KIND, dismissedAt: null, data: { path: ['stopped'], equals: true } }, select: { id: true, dedupeKey: true, body: true } });
    for (const notice of open) {
      const providerId = notice.dedupeKey?.split(':')[1];
      if (!providerId) continue;
      const row = await prisma.botsAiProvider.findFirst({ where: { providerId, ownerId }, select: { settings: true, ifDown: true } });
      // A model that isn't marked any more has had its notice cleared
      const model = Object.keys(refusedModels(row?.settings)).find((marked) => notice.dedupeKey!.startsWith(modelNoticePrefix(providerId, marked)));
      if (!row || !model) continue;
      const stops = row.ifDown === 'stop';
      const label = kindInfo((row.settings as { kind?: unknown } | null)?.kind)?.label ?? 'The provider';
      const body = noticeBody(label, false, stops, true, stops ? await stoppedBricks(providerId, model) : null);
      if (body !== notice.body) await prisma.userNotice.updateMany({ where: { id: notice.id, userId: ownerId }, data: { body } });
    }
  } catch (error) {
    console.error('[AiKeys] Could not update the model notice:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-model-marks', '[AiKeys] Could not update the model notice (stopped notices)', error);
  }
}

/** What the provider says to one tiny reply of this model now (or one of `maxTokens`); null when the key can't be used to ask. */
async function ask(key: MarkedKey, model: string, until?: number, maxTokens?: number) {
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return null;
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return null;
  }
  const clock = until === undefined ? {} : { timeoutMs: until - Date.now(), startedAt: Date.now() };
  return await probeChat({ kind: info.kind, address: key.endpoint ?? undefined, apiKey, model, withTool: true, ...(maxTokens ? { maxTokens } : {}), ...clock });
}

/**
 * Asks whether a model replies. A refused tiny request is no reply (a reasoning model can want a bigger cap), so it is asked once
 * more at a normal size: only a real reply shows a marked model works again.
 */
async function askForReply(key: MarkedKey, model: string, until?: number) {
  let chat = await ask(key, model, until);
  if (chat && !chat.ok && refusedTinyRequest(chat) && (until === undefined || Date.now() < until)) chat = await ask(key, model, until, NORMAL_REPLY_TOKENS);
  if (chat?.ok) await noteAnswered(key, model);
  return chat;
}

export async function answers(key: MarkedKey, model: string, until?: number): Promise<boolean> {
  return !!(await askForReply(key, model, until))?.ok;
}

/** A marked model that may work again: its mark comes off only if it answers now. */
export async function askModelNow(key: MarkedKey, model: string, until?: number): Promise<void> {
  const since = await markedSince(key, model);
  if (await answers(key, model, until)) await markModels(key, { answered: [model] }, { seen: since === null ? {} : { [askedId(key, model)]: since } });
}

/** When the model was marked, as the key's row says now; null with no mark. */
async function markedSince(key: MarkedKey, model: string): Promise<string | null> {
  const row = await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
  return refusedModels(row?.settings)[askedId(key, model)] ?? null;
}

/** The id marks are kept under: the one the provider is asked with. */
function askedId(key: MarkedKey, model: string): string {
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  return kind ? cleanModelId(model, kind) : model;
}

/** When each model was last asked on a report's word, so one model is asked at most once in RECHECK_MS. */
const askedOnReport = new Map<string, number>();

/** True at most once in RECHECK_MS for one question, so reports landing together or one after another make one call. */
export function claimAsk(question: string, now = new Date()): boolean {
  if (now.getTime() - (askedOnReport.get(question) ?? 0) < RECHECK_MS) return false;
  askedOnReport.set(question, now.getTime());
  return true;
}

/** A refused reply on a model while the key's one check is already taken: that model is asked by itself, and marked if refused. */
export async function askSentModelIfDue(key: MarkedKey & { model?: string | null }, model: string, now = new Date()): Promise<boolean> {
  // The check model is left to the key's check, which saves a tested model in its place when it marks it
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  if (kind && key.model && cleanModelId(model, kind) === cleanModelId(key.model, kind)) return false;
  if (!claimAsk(`${key.providerId}|${model}`, now)) return false;
  const chat = await ask(key, model);
  if (chat?.ok) await noteAnswered(key, model);
  if (!chat || chat.ok || !(chat.reason === 'gone' || (chat.reason === 'rejected' && chat.status === 403))) return false;
  // With the check model marked too, nothing here shows that the Bricks can still reply
  await markModels(key, { refused: [model] }, { stuck: !!key.model && isRefusedModel(key.settings, key.model) });
  return true;
}

function isCheckModel(key: MarkedKey & { model?: string | null }, model: string): boolean {
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  return !!key.model && (kind ? cleanModelId(key.model, kind) : key.model) === model;
}

/** The models a live Brick on the key, or a lend of it, could be served: the check model, their picks, what lends name and the ones that see. */
async function neededModels(key: MarkedKey & { model?: string | null }): Promise<Set<string>> {
  const [bricks, lends, seeing] = await Promise.all([
    prisma.bot.findMany({ where: { aiProviderRef: key.providerId, deletedAt: null }, select: { aiModel: true } }),
    prisma.aiKeyLend.findMany({ where: { providerId: key.providerId }, select: { models: true } }),
    // Bricks on any key that picked a model of this one to look at pictures
    prisma.bot.findMany({ where: { deletedAt: null, behaviorConfig: { path: ['vision', 'keyId'], equals: key.providerId } }, select: { behaviorConfig: true } }),
  ]);
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  const kind = info?.kind;
  const picked = seeing.map((brick) => (brick.behaviorConfig as { vision?: { model?: unknown } } | null)?.vision?.model);
  const documented = Object.entries(info?.knownFacts ?? {}).flatMap(([model, fact]) => (fact.vision === true ? [model] : []));
  const named = [key.model, standInOf(key.settings), ...bricks.map((brick) => brick.aiModel), ...lends.flatMap((lend) => (Array.isArray(lend.models) ? lend.models : [])), ...picked, ...documented];
  return new Set(named.filter((model): model is string => typeof model === 'string').map((model) => (kind ? cleanModelId(model, kind) : model)));
}

/**
 * Asks the key's refused models again while a Brick needs the key, each at most once in RECHECK_MS (claimed with the row held, so
 * many requests make one call), the same rhythm a Down key is checked at. Only a model some Brick or lend names is asked. A
 * model comes back only by answering itself. Never throws: the Brick is served meanwhile whatever happens here.
 */
export async function askRefusedModelsIfDue(key: MarkedKey & { model?: string | null }, now = new Date(), findReplacement?: () => Promise<unknown>): Promise<void> {
  // One marked again and again for failing real replies waits longer each time, up to an hour (the way Envoy ejects a failing host)
  const due = Object.entries(refusedModels(key.settings)).filter(([model, last]) => now.getTime() - Date.parse(last) >= RECHECK_MS * Math.min(12, Math.max(1, timesTripped(key.settings, model))));
  if (due.length === 0) return;
  try {
    const needed = await neededModels(key);
    for (const [model, last] of due) {
      if (!needed.has(model)) continue;
      const claimed = await changeMarks(key, (marks) => (marks[model] === last ? { ...marks, [model]: now.toISOString() } : null));
      if (!claimed) continue;
      const chat = await askForReply(key, model);
      if (chat?.ok) await markModels(key, { answered: [model] }, { seen: { [model]: now.toISOString() } });
      // The check model is still gone or refused: a check looks for one that replies to take its place
      else if (chat && !chat.ok && (chat.reason === 'gone' || (chat.reason === 'rejected' && chat.status === 403)) && isCheckModel(key, model)) await findReplacement?.();
    }
  } catch (error) {
    console.error('[AiKeys] Could not ask a refused model again:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-model-marks', '[AiKeys] Could not ask a refused model again', error);
  }
}

/** "Check now" asks every refused model again, not only the check model. */
export async function askRefusedModelsNow(key: MarkedKey, until = Infinity): Promise<void> {
  for (const model of Object.keys(refusedModels(key.settings))) {
    // A person is waiting: the ones left are asked by the next check
    if (Date.now() >= until) return;
    await askModelNow(key, model, Number.isFinite(until) ? until : undefined);
  }
}
