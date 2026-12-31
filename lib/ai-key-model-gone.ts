import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { kindInfo, type AiKeyKindInfo } from '@/lib/ai-key-kinds';
import { decryptApiKey } from '@/lib/encryption';
import { ANSWER_TRIES, firstAnswering } from '@/lib/ai-key-answering';
import { cleanModelId, probeChat, type ModelFactsById, type ProbeFailure } from '@/lib/ai-key-models';
import { addNotice } from '@/lib/notices';
import { moveBotsOffKey } from '@/lib/ai-key-lend';
import { allowedModels, forgetKeyModels, isRefusedModel, keyModels, lendModels, modelFactsOf, servedModel, wantedModel, type KeyForModels, modelSees } from '@/lib/ai-key-model-list';
import { markModels, tellStillMarked } from '@/lib/ai-key-model-marks';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { clearBrickRefusals, keyConfigOf, keyConfigStillCurrent, lockKeysOfRun, replaceCheckModelFollowing, type FollowingBrick } from '@/lib/ai-key-refusals';
import { noteAnswered } from '@/lib/ai-key-answered';
import { reportFailure } from '@/lib/report-failure';

/**
 * A provider stopped offering the model one bot replies with (#575). That says nothing about the key's other models, so the
 * key is not marked Down: the bot moves to the first model its lend still allows that answers one tiny reply (the provider's
 * suggested one first), and the key's owner, who made the bot, is told. When the lend allows none that the provider still
 * lists, or none of them answers, the bots there move to Universe AI, the same as when a key is pulled. Not when the owner
 * chose "Stop replying" for the key: then nothing goes to another AI, and the bots stay on it and rest until a model on it
 * works. When the key's check
 * model is the one that went, the key gets a new check model, so the health check does not mark it Down for a model nobody uses.
 *
 * A model the provider still lists but that answers a bot with a 404 is treated the same for that bot (another listed model
 * may still answer), the key's check model too. Before anything moves, the bot's model is asked once more: one that answers
 * now (a reply sent before the bot moved to it, a passing hiccup), or no clear answer, moves nothing. One that answers is
 * returned as `'count'`: the reply's failure counts like any other, so a bot whose real replies keep failing while the
 * tiny one works still marks the key Down after a few, and its owner hears of it.
 *
 * A Brick (game #1992) stands in no universe, so no lend names its models: every model of its owner's key is allowed
 * (lib/ai-key-pay.ts). It moves the same way, and when no model is left it alone moves to Universe AI (or rests). The key's owner
 * owns the Brick and is the one told.
 *
 * Returns false when this can't be decided (the list can't be loaded, the provider has no list, or more models are allowed
 * than are asked): then the reply's failure counts against the key as before. When asking showed the key itself refused or
 * out of credit, that is returned instead, so the key is marked Down for what really went wrong.
 */
export function moveBotOffGoneModel(key: KeyForModels & { ownerId: string | null; name: string }, botId: string, assignment?: number, sent?: string): Promise<GoneVerdict> {
  // Replies in flight at once report the same 404: they share one answer, so the provider is asked once, not once each (a report of another choice of the Brick's is another decision)
  const id = `${sharedId(key)}|${botId}|${assignment ?? ''}|${sent ?? ''}`;
  const running = deciding.get(id);
  if (running) return running;
  // Other bots on the key deciding at the same time share what each model answered, so no model is asked twice for them
  const shared = sharedAnswers(sharedId(key));
  shared.users += 1;
  const decided = decide(key, botId, shared.asked, assignment, sent).finally(() => {
    deciding.delete(id);
    shared.users -= 1;
    if (shared.users === 0 && answers.get(sharedId(key)) === shared) answers.delete(sharedId(key));
  });
  deciding.set(id, decided);
  return decided;
}

/** The key itself failed when a model was asked: refused, or out of credit. */
export type KeyFailure = 'rejected' | 'credit';

/** Decided (true), left to the key's rules (false), the key itself failed, or the model answers: count the failure. */
export type GoneVerdict = boolean | KeyFailure | 'count';

const deciding = new Map<string, Promise<GoneVerdict>>();

type ChatAnswer = ReturnType<typeof probeChat>;
/** How long answers are shared while bots keep reporting: a run of reports that never ends still asks again after this. */
const SHARED_ANSWERS_MS = 60_000;
const answers = new Map<string, { at: number; users: number; asked: Map<string, ChatAnswer> }>();

/**
 * Moves a Brick to a new choice (another model on its key, or Universe AI) only while it still has the model the 404 was about, and takes its
 * run of refused replies out IN THE SAME transaction: the new choice never sits for a moment with the old one's count, a clean-up that fails
 * leaves the old choice standing (the next report decides again), and no clean-up that comes after the move can take out a refusal the new
 * choice recorded first. The keys that hold the Brick's run, and its own key even with no run on it yet, are taken before its row, the order a
 * key edit and a Brick save take them in. Its choice's number goes up, so a reply that began before it moved is not the new choice's. The move is made only while the
 * Brick is on the same NUMBER of choice the decision began on: an owner who saved it away and back during the asking (the same key and model again) has made a newer choice.
 */
async function moveBrick(key: KeyForModels & { ownerId: string }, bot: { id: string; aiModel: string | null; aiAssignmentRev?: number }, to: { aiProviderRef?: string; aiModel: string | null }, offGone?: string): Promise<boolean> {
  const moved = await prisma.$transaction(async (tx) => {
    await lockKeysOfRun(bot.id, tx, key.providerId, key.ownerId);
    // With the key's row held: "Stop replying" picked while the provider was asked keeps the Brick on its key
    if (to.aiProviderRef === UNIVERSE_AI_REF && (await stopsWhenDown(key.providerId, tx))) return false;
    // Every answer this decision stands on (the model is gone, the other models answered, none is left) was given to the address, secret and kind the key had when it was read. With the key's row held, it must still have them: an edit meanwhile (a new address, another secret) makes those answers say nothing about the key as it is, and the Brick stays where it is (the next report decides again)
    if (!(await keyConfigStillCurrent(key, tx))) return false;
    const done = await tx.bot.updateMany({
      where: { id: bot.id, aiProviderRef: key.providerId, aiModel: bot.aiModel, ...(bot.aiAssignmentRev !== undefined ? { aiAssignmentRev: bot.aiAssignmentRev } : {}) },
      data: { ...to, aiAssignmentRev: { increment: 1 } },
    });
    if (done.count > 0) await clearBrickRefusals(bot.id, tx);
    // Moved off a model that sees onto one that doesn't, by nobody's choice (`lostSight`)
    if (done.count > 0 && offGone && to.aiModel) {
      const row = await tx.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true, model: true, supportsVision: true } });
      if (row && modelSees(row, offGone) && !modelSees(row, to.aiModel)) await tx.botsAiProvider.updateMany({ where: { providerId: key.providerId }, data: { settings: { ...((row.settings as Record<string, unknown> | null) ?? {}), lostSight: true } } });
    }
    return done.count > 0;
  });
  return moved;
}

/** Whether the key's owner chose "Stop replying" over Universe AI, as it is saved now. */
async function stopsWhenDown(providerId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<boolean> {
  const key = await db.botsAiProvider.findUnique({ where: { providerId }, select: { ifDown: true } });
  return key?.ifDown === 'stop';
}

/** What the provider said to a key at one address is not what it says at another: a key edited meanwhile starts its own set of answers. */
const sharedId = (key: KeyForModels) => `${key.providerId}|${keyConfigOf(key)}`;

function sharedAnswers(id: string) {
  const held = answers.get(id);
  if (held && Date.now() - held.at < SHARED_ANSWERS_MS) return held;
  const fresh = { at: Date.now(), users: 0, asked: new Map<string, ChatAnswer>() };
  answers.set(id, fresh);
  return fresh;
}

async function decide(key: KeyForModels & { ownerId: string | null; name: string }, botId: string, asked: Map<string, ChatAnswer>, assignment?: number, sent?: string): Promise<GoneVerdict> {
  if (!key.ownerId) return false;
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { id: true, name: true, aiModel: true, aiProviderRef: true, aiAssignmentRev: true, room: { select: { world: { select: { universe: { select: { id: true, name: true } } } } } } },
  });
  if (!bot) return false;
  // The bot left this key while the reply was on its way: the report is about a key it isn't on, so it says nothing here
  if (bot.aiProviderRef !== key.providerId) return true;
  // The report is about an earlier choice of the Brick's (the owner saved it since): it says nothing about this one
  if (assignment !== undefined && bot.aiAssignmentRev !== undefined && bot.aiAssignmentRev !== assignment) return true;
  // A Brick (game #1992) stands in no universe: no lend names its models, so all of its owner's key are allowed. Its 404
  // is about its own model like any bot's, and is never the key's failure for the room bots that share the key.
  const universe = bot.room?.world.universe ?? null;
  const readLend = async () =>
    universe
      ? lendModels((await prisma.aiKeyLend.findUnique({ where: { providerId_universeId: { providerId: key.providerId, universeId: universe.id } }, select: { models: true } }))?.models)
      : null;
  const lend = await readLend();
  // A report that names no model is about the one the bot would be served now: its own, or the one its lend falls back to
  const own = sent ? wantedModel(bot, key, lend) : servedModel(bot, key, lend);
  // The report names the model the reply went out on. It is not the Brick's own when it was served another (a lend narrows
  // what a visitor gets, or the Brick's pick is marked and it replies on a fallback for now): that model is the one asked and
  // marked, and the Brick's choice stays
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  const clean = (model: string) => (kind ? cleanModelId(model, kind) : model);
  const elses = !!sent && (!own || clean(sent) !== clean(own));
  const gone = elses ? clean(sent as string) : own;
  if (!gone) return false;
  // One 404 is not the last word: the model is asked once more first. It answers now (a reply sent before the bot moved to
  // it, a passing hiccup): nothing moves and the failure counts as any other. No clear answer: nothing changes, and the
  // next report asks again. A refused key: the
  // key is marked Down for what it said. Only a provider that says, again, that it has no such model moves anything.
  // A bot's reply always offers tools (sending an image, a file), and OpenRouter answers a model with none that calls them
  // with a 404: every model here is asked with one tool, as a bot asks, so a model that chats but calls no tools is not
  // taken as answering. One the provider already says calls no tools is not asked: its 404 is real for bots.
  if (modelFactsOf(key, gone).tools !== false) {
    const again = await askAbout(key, gone, asked);
    if (again === 'rejected' || again === 'credit') return again;
    if (again === 'answers') return 'count';
    if (again !== 'gone') return true;
  }
  const list = await keyModels(key, { fresh: true });
  // It stays refused until it answers: nobody else is offered it, or served it, meanwhile. The Brick's own move tells its
  // owner, so the mark is made quietly where a move may follow; where none does after all, the owner is told of the mark
  const marked = modelFactsOf(key, gone).tools !== false || elses;
  const quiet = !elses && list.ok && list.listed;
  if (marked) await markModels(key, { refused: [gone] }, { quiet });
  let told = false;
  // Set once no model these Bricks may use is answering: the notice then can't say there is nothing to do
  let stuck = false;
  try {
    // Another's model is that model's failure whether or not the list says more: nothing is counted against the key
    if (!list.ok || !list.listed) return elses;
    // A model the provider still lists but that won't answer is that model's failure only, the key's check model too: the
    // bot moves off it the same as off a gone one, and the key gets another check model when one answers
    const listed = list.models.includes(gone);

    const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
    const label = info?.label ?? 'The provider';
    const pick = answeringPicker(key, info, list.facts, asked);
    // Bots with no model of their own reply with the check model, so it too is one that calls tools when the provider says
    const others = list.models.filter((model) => model !== gone && list.facts[model]?.tools !== false && !isRefusedModel(key.settings, model));
    if (gone === key.model && others.length > 0) {
      // Only a model that answered becomes the check model: else the next health check finds one, as it does for a gone one
      const check = await pick(others);
      if (check.answered) {
        const followers = await replaceCheckModel(key, check.model);
        // The new check model is what a Brick with no model of its own replies with: when this one was that Brick, and nobody changed its choice since the decision began, the replacement is its move, and its owner is told as for any other
        const mine = !universe && bot.aiModel === null ? followers.find((brick) => brick.id === bot.id && brick.was === bot.aiAssignmentRev) : undefined;
        // The follower bump and this notice are not one step: the Brick is read again, and only a Brick still on this key with no model of its own and the choice number that bump left (a revocation, a move and an edit all change one of the three) is told
        if (mine && (await stillFollowing(key.providerId, bot.id, mine.was + 1))) {
          told = true;
          await tellBrickMoved(key, bot, { label, listed, gone, next: check.model, universe });
          return true;
        }
      }
    }

    if (elses) return true;

    // A bot is never moved to a model the provider says calls no tools: its replies there would fail the same way
    const offered = allowedModels(list.models, lend).filter((model) => model !== gone && list.facts[model]?.tools !== false);
    const allowed = offered.filter((model) => !isRefusedModel(key.settings, model));
    const found = allowed.length > 0 ? await pick(allowed) : null;
    // Every other model allowed here was asked and the provider says it has none of them to answer with: as good as none left
    const noneAnswer = found !== null && !found.answered && found.why === 'gone' && allowed.length <= ANSWER_TRIES;
    // Others allowed here are only marked Not working, which passes: nothing leaves the key on that. The Brick keeps its
    // place, and the owner's choice for a model that isn't working applies until one answers
    stuck = !found || noneAnswer;
    if (stuck && offered.length > allowed.length) {
      // One the list says calls no tools was not marked above: without the mark it would still be the one served
      if (!marked) await markModels(key, { refused: [gone] }, { stuck });
      return true;
    }
    if (!found || noneAnswer) {
      // The owner changed the lend while the provider was asked: the lend change already moved these bots where it allows,
      // so nobody is pulled off the key on the old lend's say, and a later report is decided on the new one
      if (JSON.stringify(await readLend()) !== JSON.stringify(lend)) return true;
      // "Stop replying": the Brick or bots stay on the key and rest (lib/bot-ai-credentials.ts), for a model that is gone too
      if (await stopsWhenDown(key.providerId)) {
        // One the list says calls no tools was not marked above: without the mark it would still be the one served
        if (!marked) await markModels(key, { refused: [gone] }, { stuck });
        return true;
      }
      // A Brick is the only bot where it lives: it alone leaves the key, and its owner, whose key it is, is told
      if (!universe) {
        // Only while the Brick still has the model the 404 was about: one its owner picked in the meantime is a newer choice, not ours to undo
        const left = await moveBrick({ ...key, ownerId: key.ownerId }, bot, { aiProviderRef: UNIVERSE_AI_REF, aiModel: null });
        // "Stop replying" picked since the look above: the Brick stays, and the model it stays on is marked all the same
        if (!left && !marked && (await stopsWhenDown(key.providerId))) await markModels(key, { refused: [gone] }, { stuck });
        if (left) {
          told = true;
          try {
            await addNotice({
              userId: key.ownerId,
              kind: 'ai-key-moved',
              dedupeKey: `models-gone:${key.providerId}:brick:${bot.id}:${new Date().toISOString()}`,
              title: `${bot.name} moved to Universe AI`,
              body: `${label} no longer has a model ${bot.name} can reply with on ${key.name}, so ${bot.name} now replies on Universe AI.`,
              href: '/admin/you/ai-keys',
            });
          } catch (error) {
            console.error('[AiKeys] Could not tell the key owner:', error instanceof Error ? error.message : 'unknown');
            reportFailure('lib/ai-key-model-gone', '[AiKeys] Could not tell the key owner (a model is gone)', error);
          }
        }
        return true;
      }
      // Nothing allowed here is offered any more: the bots here can't run on this key, as if it were pulled
      const moved = await moveBotsOffKey(key.providerId, { universeId: universe.id, actor: { id: '', name: label }, why: 'models-gone', checked: key, lend });
      // None moved because "Stop replying" was picked just now: the model is marked all the same
      if (moved.count === 0 && !marked && (await stopsWhenDown(key.providerId))) await markModels(key, { refused: [gone] }, { stuck });
      // Where no move happened after all (that, or an edit of the key or the lend meanwhile), the owner still hears of the mark
      told = moved.count > 0;
      // That tells the universe's owner. The key's owner made these bots, so they hear it too when it is someone else's universe.
      const elsewhere = moved.universes.find((entry) => entry.ownerId !== key.ownerId);
      if (elsewhere) {
        const names = elsewhere.botNames;
        try {
          await addNotice({
            userId: key.ownerId,
            kind: 'ai-key-moved',
            dedupeKey: `models-gone:${key.providerId}:${elsewhere.id}:${names.length === 1 ? elsewhere.botIds[0] : 'many'}:${new Date().toISOString()}`,
            title: names.length === 1 ? `${names[0]} moved to Universe AI` : `${names.length} Bricks moved to Universe AI`,
            body: `${label} no longer has any of the models ${key.name} may use in ${elsewhere.name}, so ${
              names.length === 1 ? `${names[0]} now replies` : `the ${names.length} Bricks there now reply`
            } on Universe AI.`,
            href: '/admin/you/ai-keys',
          });
        } catch (error) {
          console.error('[AiKeys] Could not tell the key owner:', error instanceof Error ? error.message : 'unknown');
          reportFailure('lib/ai-key-model-gone', '[AiKeys] Could not tell the key owner (no allowed model left)', error);
        }
      }
      return true;
    }
    if (!found.answered) {
      // The bot is never moved to a model nobody checked. The provider busy or not answering just now: nothing is decided, and
      // the next report asks again. The key refused or out of credit: it is marked Down for that. Not every allowed model
      // could be asked: the key's own rules apply.
      if (found.why === 'rejected' || found.why === 'credit') return found.why;
      return found.why === 'busy' || found.why === 'unreachable';
    }
    const next = found.model;
    if (await moveBrick({ ...key, ownerId: key.ownerId }, bot, { aiModel: next }, gone)) {
      told = true;
      await tellBrickMoved(key, bot, { label, listed, gone, next, universe });
    }
    return true;
  } finally {
    if (marked && quiet && !told) await tellStillMarked(key, gone, { stuck });
  }
}

/** Whether the Brick is, right now, on this key with no model of its own and on this choice number (the one a replacement of the check model left it on). */
async function stillFollowing(providerId: string, botId: string, assignment: number): Promise<boolean> {
  const now = await prisma.bot.findUnique({ where: { id: botId }, select: { aiProviderRef: true, aiModel: true, aiAssignmentRev: true } });
  return !!now && now.aiProviderRef === providerId && now.aiModel === null && now.aiAssignmentRev === assignment;
}

/** Tells the key's owner that a Brick of theirs now replies with another model of the key (a failure to tell is logged, never thrown). */
async function tellBrickMoved(
  key: { providerId: string; ownerId: string | null; name: string },
  bot: { id: string; name: string },
  moved: { label: string; listed: boolean; gone: string; next: string; universe: { name: string } | null },
): Promise<void> {
  if (!key.ownerId) return;
  try {
    await addNotice({
      userId: key.ownerId,
      kind: 'ai-key-moved',
      dedupeKey: `model-gone:${key.providerId}:${bot.id}:${new Date().toISOString()}`,
      title: `${bot.name} now replies with ${moved.next}`,
      // A Brick is in no universe, and its own model picker comes with Bricks: neither is named for it
      body: `${moved.label} ${moved.listed ? 'doesn’t answer with' : 'no longer has'} ${moved.gone}, so ${bot.name}${moved.universe ? ` in ${moved.universe.name}` : ''} moved to ${moved.next} on ${key.name}.${
        moved.universe ? ' Pick another model for it on its Brick page if you like.' : ''
      }`,
      href: '/admin/you/ai-keys',
    });
  } catch (error) {
    console.error('[AiKeys] Could not tell the key owner:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-model-gone', '[AiKeys] Could not tell the key owner (a Brick was moved)', error);
  }
}

/**
 * What the provider says about this model to one tiny reply: it answers (a refused tiny request counts), it has no such model
 * to answer with, no clear answer (busy, not answering), or the key itself was refused or is out of credit.
 */
async function askAbout(key: KeyForModels, model: string, asked: Map<string, ChatAnswer>): Promise<'answers' | 'gone' | 'unsure' | KeyFailure> {
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return 'unsure';
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return 'rejected';
  }
  let answer = asked.get(model);
  if (!answer) {
    answer = probeChat({ kind: info.kind, address: key.endpoint ?? undefined, apiKey, model, withTool: true });
    asked.set(model, answer);
  }
  const reply = await answer;
  if (reply.ok) await noteAnswered(key, model);
  if (reply.ok || reply.reason === 'request') return 'answers';
  // A refusal on the Responses route (the chat route had answered with the refusal that sent the check there) is the same kind of answer as that chat refusal: the model took the key, and
  // the reply's failure counts like any other. It is no verdict on the key as a whole and does not prove the model gone, so nothing is marked Down and nothing moves.
  // ...but busy or not answering there is a moment, the same as on the chat route: nothing is decided, and the next report asks again
  if (reply.viaResponses && reply.reason !== 'busy' && reply.reason !== 'unreachable') return 'answers';
  // A 403 is this one model's refusal, not the key's, the same as Add key reads it
  if (reply.reason === 'gone' || (reply.reason === 'rejected' && reply.status === 403)) return 'gone';
  // Any other error (a timeout, a conflict) says nothing sure about the model
  return reply.reason === 'rejected' || reply.reason === 'credit' ? reply.reason : 'unsure';
}

/**
 * Picks the model to move to from a list: the first that answers one tiny reply, the same as Add key (the provider's
 * suggested model first). `answered` says whether one did; when none did, `why` says what the last one asked said.
 * Answers are shared by every report on the key being decided at once, so no model is asked twice for them.
 */
function answeringPicker(key: KeyForModels, info: AiKeyKindInfo | null, facts: ModelFactsById, asked: Map<string, ChatAnswer>) {
  let apiKey: string | undefined;
  let readable = true;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    readable = false;
  }
  return async (models: string[]): Promise<{ model: string; answered: true } | { answered: false; why: ProbeFailure }> => {
    const suggested = info?.suggestedModel;
    if (!info || !readable) return { answered: false, why: 'rejected' };
    const found = await firstAnswering({ kind: info.kind, address: key.endpoint ?? undefined, apiKey, withTool: true }, models, suggested, asked, facts);
    if (found.ok) {
      await noteAnswered(key, found.model);
      return { model: found.model, answered: true };
    }
    // None answering with a 403 is those models' refusal, not the key's
    return { answered: false, why: found.reason === 'rejected' && found.status === 403 ? 'gone' : found.reason };
  };
}

/** The key's check model is gone: it moves to `model`, one the provider still lists. */
async function replaceCheckModel(key: KeyForModels & { ownerId: string | null }, model: string): Promise<FollowingBrick[]> {
  const caps = modelFactsOf(key, model);
  // Finding an answering model took a while: settings saved meanwhile are kept
  const saved = await prisma.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
  const settings = { ...(((saved ? saved.settings : key.settings) as Record<string, unknown> | null) ?? {}) };
  if (Object.keys(caps).length > 0) settings.caps = caps;
  else delete settings.caps;
  // The key's row and the Bricks that follow its check model change together: their runs on the old model are taken out in the same step
  const { count, followers } = await replaceCheckModelFollowing(key, model, { settings: settings as Prisma.InputJsonValue, supportsVision: caps.vision ?? null });
  // Someone changed the model meanwhile: theirs stands
  if (count === 0) return [];
  forgetKeyModels(key.providerId);
  return followers;
}
