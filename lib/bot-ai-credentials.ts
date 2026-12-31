import { Prisma, type BotsAiProvider } from '@prisma/client';
import { prisma } from '@/lib/db';
import { providerPayload } from '@/lib/ai-provider-payload';
import { checkKeyForBot, checkKeyForOthers, type KeyForBot } from '@/lib/ai-key-pay';
import { whereIsBrick } from '@/lib/brick-visit';
import { isTakenOff, standingMeeting } from '@/lib/brick-met';
import { activeMember } from '@/lib/brick-members';
import { imageKeyLent, lentUniverseFor, visitorUniverse } from '@/lib/brick-lend';
import { chosenKey, type MemberKey } from '@/lib/brick-own-key';
import { addNotice } from '@/lib/notices';
import { UNIVERSE_AI_MISSING, UNIVERSE_AI_REF, resolveUniverseAiProvider, OWN_KEY_PREFIX } from '@/lib/universe-ai';
import { isTypedEndpoint, kindInfo } from '@/lib/ai-key-kinds';
import { RESTING_LINE, checkAndRecord, recheckIfDue, waitForCheck } from '@/lib/ai-key-health';
import { autoVision, keyVisionModels, readVisionPick, usableVisionKey, type VisionPick } from '@/lib/bot-vision';
import { resolveVisionSupport } from '@/lib/vision-models';
import { lendModels, modelFactsOf, modelSupportsVision, noModelWorks, servedModel, wantedModel, modelSees, lostSight } from '@/lib/ai-key-model-list';
import { askRefusedModelsIfDue } from '@/lib/ai-key-model-marks';
import { keyVersionOf } from '@/lib/ai-key-refusals';
import { getServerLimits, keyReplyLimits, servedLimits, type ServedLimits } from '@/lib/bot-limits';

/**
 * What the bot server gets when it asks how a bot talks to its AI, by bot id (#374). The bot's own `aiProviderRef` decides:
 *   - a server provider's id: that provider, as always;
 *   - "universe-ai": whichever provider is the Default now;
 *   - a personal key: that key with the bot's own model (#575: `aiModel`, else the key's check model, never one its lend
 *     leaves out), but only while it may run this bot (see lib/ai-key-pay.ts). When it may not (its owner lost
 *     access, the key was unlent some other way), the bot is moved to Universe AI right here, the universe's owner is told
 *     once, and Universe AI's provider is what comes back. Nobody is ever served a key that may not run the bot.
 * `source` says which of the three it was, so the bot server knows when it is talking through someone's own key.
 * When a personal key is Down, its owner's choice decides: "Use Universe AI" serves Universe AI (`standingInFor` names the
 * key), "Stop replying" serves `source: "resting"` with the one fixed line and no provider at all, so nothing goes to
 * another AI. A Down key is checked again here, when a bot needs it, at most every 5 minutes, and is served again as soon as it answers.
 *
 * A bot served from Universe AI or a person's own key also carries `vision` when its images are not left to its own model
 * (see lib/bot-vision.ts): "this" (its own model, or only the link when that can't see), "universe-ai", or "another" with the
 * credentials of the Vision model on that person's key to describe them. No `vision` means: as it always was.
 *
 * Every answer with a provider also carries `limits` (#666): the reply limits of the key it runs on (Universe AI's for a
 * bot on Universe AI, or standing in for a key that is down), lowered by the bot's own, and the artifact limits. The
 * longest reply is also its `maxTokens`.
 */
export type VisionPlan =
  | { choice: 'this'; problem?: 'key' }
  | { choice: 'universe-ai' }
  | { choice: 'another'; credentials: ReturnType<typeof providerPayload> & OwnKeyFacts };

type ServedProvider = ReturnType<typeof providerPayload> & {
  source: 'provider' | 'universe-ai' | 'own-key';
  movedFromKey?: string;
  standingInFor?: string;
  /**
   * Set when the asker is not the Brick's owner (game #2005): the answer is for someone the Brick does not belong to, so the
   * bot server keeps its owner's apps, files and computer out of the reply. Decided here, from who asked, and never from what
   * the bot server believes about where the Brick stands.
   */
  forOthers?: boolean;
  /**
   * Set with `forOthers` when the asker is someone this Brick is shared with (lib/brick-members.ts): the bot server speaks to
   * them as one of its team, not as a stranger it is visiting with. Their part says whether they run it.
   */
  member?: { part: 'runs' | 'uses'; holderName: string | null };
  vision?: VisionPlan;
  limits?: ServedLimits;
  /** Own key only: the number of the bot's choice of key and model this answer is for (`bots.ai_assignment_rev`); a report of the reply names it back. */
  assignment?: number;
  /** Own key only: which address and secret of the key this answer is for; a report of the reply names it back. */
  keyVersion?: string;
} & Partial<OwnKeyFacts>;

export type BotAiCredentials =
  | { status: 200; body: ServedProvider }
  | { status: 200; body: { source: 'resting'; keyOwnerId: string; restingLine: string } }
  | { status: 400 | 404 | 503; error: string }
  /** A Brick that cannot answer this person here: its owner's own key is not lent to the place it visits (game #2005). */
  | { status: 403; error: string; code: 'key_not_lent' };

/**
 * Who is asking, when it is not the Brick's owner: a person talking to a Brick that walks beside its owner (game #2005).
 * Their talk runs on what the Brick runs on and never on their own key; the owner's key serves them only where it is
 * lent to this universe (lib/ai-key-pay.ts).
 */
interface Others {
  /** The universe whose lend counts; null for someone who met the Brick where its room is gone, who is served on what no lend decides. */
  universeId: string | null;
  /** Someone it is shared with who chose an AI key of their own for their chats with it: nothing of the owner's pays then. */
  ownKey?: MemberKey;
}

/** What only a personal key's answer carries: whose it is, what kind it is, where it runs, and how the bot server should treat it. */
export interface OwnKeyFacts {
  keyOwnerId: string;
  keyKind: string | null;
  /** "own-computer" keys are reached at an address the person typed (the bot server applies the same address guard); "hosted" ones at the provider's own. */
  keyGroup: 'own-computer' | 'hosted' | null;
  /** True when the person typed the address (an own-computer key, or their own NIM): the bot server must apply the address guard before every call. */
  keyAddressTyped: boolean;
}

/** Why a bot was moved off a key when nobody asked, for the universe owner's notice. */
const MOVED_BECAUSE: Record<Exclude<KeyForBot, { ok: true }>['reason'] | 'gone', string> = {
  'no-owner': 'The key it ran on isn’t anyone’s.',
  'not-lent': 'The key it ran on is no longer lent to this universe.',
  'no-access': 'Its key’s owner can no longer manage it here, so it can’t run on their key.',
  'no-room': 'Its room could not be found.',
  gone: 'The key it ran on was removed.',
};

type BotForCredentials = NonNullable<Awaited<ReturnType<typeof loadBot>>>;

const loadBot = (botId: string) =>
  prisma.bot.findUnique({
    where: { id: botId },
    select: {
      id: true,
      name: true,
      aiProviderRef: true,
      aiModel: true,
      aiAssignmentRev: true,
      behaviorConfig: true,
      createdById: true,
      roomId: true,
      ownerId: true,
      deletedAt: true,
      maxReplyTokens: true,
      maxSteps: true,
      room: { select: { world: { select: { universe: { select: { id: true, name: true, ownerId: true } } } } } },
    },
  });

export async function credentialsForBot(botId: string, options: { asker?: string | null; roomUrl?: string | null; nearby?: boolean } = {}): Promise<BotAiCredentials> {
  const bot = await loadBot(botId);
  if (!bot) return { status: 404, error: 'Brick not found' };
  // A Brick its owner deleted runs on nothing while it waits for Undo (game #1996): no key is served for it, Universe
  // AI's included, so a reply that was about to start for it cannot
  if (bot.deletedAt !== null) return { status: 404, error: 'Brick not found' };
  // A Brick asked for by someone other than its owner (game #2005): only while it walks beside its owner in a place
  // that takes visiting Bricks, and then on what it runs on there. `asker` is who is about to be answered, by their
  // WorkAdventure id, email or Orbit id; the bot server names the owner for the Brick's own small calls. While a visit is live a call
  // that names nobody is treated as someone else's (never the owner's key or things): an old bot server that names nobody is
  // answered on Universe AI for that while, not refused, and nothing is served on the owner's key by default.
  let others: Others | null = null;
  let member: { part: 'runs' | 'uses' } | null = null;
  if (bot.roomId === null) {
    const asker = options.asker
      ? await prisma.user.findFirst({ where: { OR: [{ uuid: options.asker }, { email: options.asker }, { id: options.asker }] }, select: { id: true } })
      : null;
    if (!asker || asker.id !== bot.ownerId) {
      // `roomUrl` is the room the asker is in, when the bot server knows it: a Brick with a home and a visit is then judged by that room's place
      const here = await whereIsBrick(bot.id, options.roomUrl ?? null);
      // Someone who met it and writes to it where it no longer is (lib/brick-met.ts): served as when it was there, on the lend of
      // the universe they met it in, whatever room the caller names (a direct message does not depend on where anyone is, as in
      // lib/bot-access.ts). Never the owner's key unless it was lent there, so naming a room gets them nothing more
      // Someone it is shared with writes to it from anywhere. They are served like anyone who is not its holder: on the
      // holder's key where it is lent for this chat (lib/brick-lend.ts), on their own Universe AI allowance otherwise, and
      // never with the holder's apps, files or computer
      member = asker ? await activeMember(bot.id, asker.id) : null;
      const met = !member && !here && asker && !(await isTakenOff(bot.id, asker.id)) ? await standingMeeting(bot.id, asker.id) : null;
      const where = { roomUrl: options.roomUrl, nearby: options.nearby };
      const mine = member ? await chosenKey(bot.id, asker!.id) : null;
      if (mine) others = { universeId: null, ownKey: mine };
      else if (member) {
        const pick = readVisionPick(bot.behaviorConfig);
        others = { universeId: await lentUniverseFor(bot, asker!.id, where, pick?.choice === 'another' ? pick : null) };
      // Said nearby, only the room it stands in counts, never the place they once met it
      } else if (here || met) others = { universeId: await visitorUniverse(asker?.id ?? null, here ? here.place : options.nearby ? null : met!.place, where) };
      // Someone named, and not its owner, while it is not visiting anywhere and they never met it (or were taken off): nobody to serve. Nothing named at all (no person,
      // no room) and not visiting is the Brick's own business, as it always was. A call that names a room is not that: the Brick is not visiting that room, so it is
      // answered for nobody, and the owner's key is never served to a call from a room the Brick is not in. The room is judged by the one lookup above, never looked up
      // again (a visit that ran out between two lookups would read as "nowhere" and serve the key).
      else if (options.asker || options.roomUrl) return { status: 404, error: 'Brick not found' };
    }
  }
  const main = await mainCredentials(bot, others);
  if (main.status !== 200 || main.body.source === 'resting') return main;
  const answer = { status: 200 as const, body: { ...(await withLimits(bot, main.body)), ...(others ? { forOthers: true } : {}), ...(member ? { member: { part: member.part, holderName: bot.ownerId ? await ownerName(bot.ownerId) : null } } : {}) } };
  // Only a bot on Universe AI or a person's own key has its images decided here; a pinned server provider stays as it was
  if (answer.body.source === 'provider') return answer;
  const vision = await visionPlan(bot, answer.body, others);
  return vision ? { status: 200, body: { ...answer.body, vision } } : answer;
}

/**
 * Whether the AI and model the Brick is set to answer its owner now, for work that is the owner's own (a skill's check). The bot server names
 * the owner when it asks for it (`asker`), so where the Brick walks or lives changes nothing: the lend of a key is about other people.
 * `waits`: not now (the key is down, say) and it can come back; a Down key is checked again here, as for a reply. `gone`: waiting mends
 * nothing (Orbit answers 400 or 404: no AI, a server provider switched off or removed).
 */
export async function ownAiState(botId: string): Promise<'ready' | 'waits' | 'gone'> {
  const bot = await loadBot(botId);
  if (!bot?.aiProviderRef) return 'gone';
  if (bot.aiProviderRef === UNIVERSE_AI_REF) return 'ready';
  const answer = await mainCredentials(bot);
  if (answer.status !== 200) return answer.status === 400 || answer.status === 404 ? 'gone' : 'waits';
  return answer.body.source === 'resting' || answer.body.source === 'universe-ai' ? 'waits' : 'ready';
}

/** The bot's limits (#666) on the provider it was given: the key's own on a person's key, Universe AI's on anything else. */
async function withLimits(bot: BotForCredentials, body: ServedProvider): Promise<ServedProvider> {
  const [server, key] = await Promise.all([
    getServerLimits(),
    body.source === 'own-key' ? prisma.botsAiProvider.findUnique({ where: { providerId: body.providerId }, select: { replyLimits: true } }) : null,
  ]);
  const limits = servedLimits(key ? keyReplyLimits(key) : server.universeAi, server, bot);
  return { ...body, maxTokens: limits.replyTokens, limits };
}

/**
 * Where this bot's images go. What the owner picked, or, when nothing is picked, the default (`autoVision`): none of the
 * three says anything new for a bot whose own model sees, or for Universe AI, so those return nothing and behave as before.
 * A key picked for images that can't be used now (taken away, unlent, Down, or its model changed) never falls back to Universe
 * AI or to the bot's own model on its own: nobody looks at the images until the owner picks again, and `problem: 'key'` says so.
 */
export async function visionPlan(bot: BotForCredentials, main: ServedProvider, others: Others | null = null): Promise<VisionPlan | undefined> {
  // On a member's own key the owner's pick for images does not apply: their images go where their key sends them
  const picked = others?.ownKey ? null : readVisionPick(bot.behaviorConfig);
  // Another of the owner's keys describes images for other people only where it too is lent, and they are answered on the lent
  // key. Otherwise the pick can't be used, and an image never goes to a place the owner did not pick (the model that answers, or
  // Universe AI): nobody looks, as for any pick that can't be used
  if (others && picked?.choice === 'another') {
    if (main.source !== 'own-key' || !others.universeId || !(await imageKeyLent(picked, others.universeId))) return { choice: 'this', problem: 'key' };
  }
  const own = main.source === 'own-key';
  // Another model on the same key only when the lend there allows it (#575). A Brick stands in no universe: its
  // owner's key runs it with all of its models (lib/ai-key-pay.ts), so there is no lend to narrow them.
  const lendUniverseId = bot.room?.world.universe.id ?? others?.universeId ?? null;
  const lend = own && !picked && lendUniverseId ? await lentModelsHere(main.providerId, lendUniverseId) : null;
  const mainSees = resolveVisionSupport(main.model ?? '', main.supportsVision);
  // A bot on its own model still has the key's check model to look at images when that one sees (#575)
  const key =
    own && !picked && !mainSees
      ? ((await prisma.botsAiProvider.findUnique({ where: { providerId: main.providerId }, select: { model: true, supportsVision: true, settings: true, ifDown: true } })) ?? main)
      : main;
  const choice: VisionPick | null =
    picked ??
    (own
      ? autoVision({
          ownKeyId: main.providerId,
          sees: mainSees,
          // A key at an address the person typed (their own computer, or their own server for a hosted kind such as their own NIM)
          // never sends images to Universe AI unless they pick it: they would leave that computer or server
          ownComputer: main.keyGroup === 'own-computer' || main.keyAddressTyped === true,
          sameKeyModel:
            keyVisionModels({ model: key.model, supportsVision: key.supportsVision, settings: key.settings }).find(
              (model) => model !== main.model && (!lend || lend.includes(model)),
            ) ?? null,
        })
      : null);
  if (!choice || (!picked && choice.choice === 'this')) return undefined;
  // "Stop replying": no picture goes to Universe AI because a model on the key that would have looked at it stopped answering
  if (!picked && choice.choice === 'universe-ai' && 'ifDown' in key && key.ifDown === 'stop' && (lostSight(key.settings) || looksWithNoMarks(bot, key, lend))) return { choice: 'this', problem: 'key' };
  if (choice.choice !== 'another') return choice;
  const usable = await usableVisionKey(choice, { id: bot.id, createdById: bot.createdById, roomId: bot.roomId, ownerId: bot.ownerId, deletedAt: bot.deletedAt }, { recheck: true, mainKeyOwnerId: own ? main.keyOwnerId ?? null : null, ...(others?.ownKey ? { memberId: others.ownKey.ownerId } : {}) });
  if (!usable.ok) return { choice: 'this', problem: 'key' };
  const info = kindInfo((usable.key.settings as { kind?: unknown } | null)?.kind);
  return {
    choice: 'another',
    credentials: {
      ...providerPayload({ ...usable.key, model: choice.model, supportsVision: true, visionModel: null }),
      keyOwnerId: usable.key.ownerId!,
      keyKind: info?.kind ?? null,
      keyGroup: info?.group ?? null,
      keyAddressTyped: isTypedEndpoint(info, usable.key.endpoint),
    },
  };
}

/** Whether, were no model of the key marked, its pictures would be looked at on it: by the model the bot wants, or another that sees. */
function looksWithNoMarks(bot: { aiModel: string | null }, key: { model: string | null; supportsVision: boolean | null; settings: unknown }, lend: string[] | null): boolean {
  const unmarked = { ...key, settings: { ...((key.settings as Record<string, unknown> | null) ?? {}), refusedModels: {} } };
  const wanted = wantedModel(bot, unmarked, lend);
  if (wanted && modelSees(unmarked, wanted)) return true;
  return keyVisionModels(unmarked).some((model) => !lend || lend.includes(model));
}

/** The models a key's lend to this universe allows (null: all of them). */
async function lentModelsHere(providerId: string, universeId: string): Promise<string[] | null> {
  const lent = await prisma.aiKeyLend.findUnique({ where: { providerId_universeId: { providerId, universeId } }, select: { models: true } });
  return lendModels(lent?.models);
}

/** Universe AI in place of the key that was meant to answer, on the person's own allowance. */
async function standIn(ref: string): Promise<BotAiCredentials> {
  const answer = await universeAi();
  return answer.status === 200 && answer.body.source === 'universe-ai' ? { status: 200, body: { ...answer.body, standingInFor: ref } } : answer;
}

/** A member's chats on the AI key they chose. A key that was removed leaves them on their own allowance, never on the holder's key. */
async function memberKeyCredentials({ keyId, ownerId }: MemberKey): Promise<BotAiCredentials> {
  const provider = await prisma.botsAiProvider.findUnique({ where: { providerId: keyId } });
  if (!provider || provider.ownerId !== ownerId) return standIn(keyId);
  const health = await recheckIfDue(provider);
  const resting: BotAiCredentials = { status: 200, body: { source: 'resting', keyOwnerId: ownerId, restingLine: RESTING_LINE } };
  if (health.downSince) return health.ifDown === 'stop' ? resting : standIn(keyId);
  // A recheck that just brought the key back may have moved it to a new check model (#575)
  const readAgain = async () => (await prisma.botsAiProvider.findUnique({ where: { providerId: keyId } })) ?? provider;
  let key = health === provider ? provider : await readAgain();
  // Their key answers with its own model, never the one the holder picked for the Brick. A model its provider refused is
  // asked again now and then and is not served meanwhile, as for any Brick on a key; with none left, the key counts as down
  const own = { aiModel: null };
  const asking = askRefusedModelsIfDue(key, new Date(), () => checkAndRecord(key, { replaceOnly: true }));
  if (key.ifDown === 'stop' && noModelWorks(own, key, null)) {
    await waitForCheck(asking);
    key = await readAgain();
  } else void asking;
  if (noModelWorks(own, key, null)) return key.ifDown === 'stop' ? resting : standIn(keyId);
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  return {
    status: 200,
    body: {
      ...servedOn(key, servedModel(own, key, null) ?? key.model),
      source: 'own-key',
      // A report of how a reply went names it back, so one from before the key was edited is dropped
      keyVersion: keyVersionOf(key),
      keyOwnerId: ownerId,
      keyKind: info?.kind ?? null,
      keyGroup: info?.group ?? null,
      keyAddressTyped: isTypedEndpoint(info, key.endpoint),
    },
  };
}

/** A key as it is served for the model picked from it: that model's sight and settings, not the check model's. */
function servedOn(key: BotsAiProvider, model: string | null) {
  return providerPayload({
    ...key,
    model,
    supportsVision: model ? modelSupportsVision(key, model) : key.supportsVision,
    settings: model && model !== key.model ? settingsForModel(key, model) : key.settings,
  });
}

async function mainCredentials(bot: BotForCredentials, others: Others | null = null): Promise<BotAiCredentials> {
  if (others?.ownKey) return memberKeyCredentials(others.ownKey);
  const ref = bot.aiProviderRef;
  if (!ref) return { status: 404, error: 'This Brick has no AI provider' };

  if (ref === UNIVERSE_AI_REF) return universeAi();

  const provider = await prisma.botsAiProvider.findUnique({ where: { providerId: ref } });
  // A personal key that is gone (revoked while a save put the bot back on it, or its owner's account removed): the bot moves
  // to Universe AI like any bot its key may no longer run, instead of going quiet with nobody told
  if (!provider && ref.startsWith(OWN_KEY_PREFIX)) return moveToUniverseAi(bot, ref, 'gone');
  if (!provider) return { status: 404, error: 'Provider not found' };

  if (!provider.ownerId) {
    if (!provider.enabled) return { status: 400, error: 'Provider is not enabled' };
    return { status: 200, body: { ...providerPayload(provider), source: 'provider' } };
  }

  // Someone other than a Brick's owner is served its owner's key only where the owner lent it (game #2005). Not lent:
  // the Brick is NOT moved off its key, which is its owner's setup. A Brick is never refused while something can answer,
  // so this person is served Universe AI, on their own allowance like anyone: never the owner's key, never their own.
  // Only when Universe AI itself cannot serve is the person told it can't answer them here.
  const lent = others ? (others.universeId ? await checkKeyForOthers(bot.id, others.universeId, { aiProviderRef: ref, ownerId: bot.ownerId }) : ({ ok: false, reason: 'not-lent' } as const)) : null;
  if (lent && !lent.ok) {
    const standIn = await universeAi();
    if (standIn.status === 200 && standIn.body.source === 'universe-ai') return { status: 200, body: { ...standIn.body, standingInFor: ref } };
    return { status: 403, error: 'This Brick cannot answer people here: its owner has not lent the key it runs on to this universe', code: 'key_not_lent' };
  }
  const verdict = await checkKeyForBot({ keyId: ref, keyOwnerId: provider.ownerId, bot: { id: bot.id, createdById: bot.createdById, roomId: bot.roomId, ownerId: bot.ownerId, deletedAt: bot.deletedAt } });
  if (verdict.ok) {
    const health = await recheckIfDue(provider);
    if (health.downSince) {
      if (health.ifDown === 'stop') return { status: 200, body: { source: 'resting', keyOwnerId: provider.ownerId, restingLine: RESTING_LINE } };
      const answer = await universeAi();
      return answer.status === 200 && answer.body.source === 'universe-ai' ? { status: 200, body: { ...answer.body, standingInFor: ref } } : answer;
    }
    // A recheck that just brought the key back may have moved it to a new check model (#575): the bot gets the key as it is now
    // (the key and the bot's choice are read together, so the number served is the one the model was recovered under: a recheck that moved the
    // check model bumped it, and a report naming the older number would be dropped)
    let key = provider;
    let chosen: { aiModel: string | null; aiAssignmentRev: number } = bot;
    const readAgain = async () => {
      const [again, now] = await prisma.$transaction(
        [prisma.botsAiProvider.findUnique({ where: { providerId: ref } }), prisma.bot.findUnique({ where: { id: bot.id }, select: { aiProviderRef: true, aiModel: true, aiAssignmentRev: true } })],
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      key = again ?? key;
      // Only while the bot is still on this key: moved meanwhile, the number it was loaded with stays, and its report is dropped as old
      if (now && now.aiProviderRef === ref) chosen = now;
    };
    if (health !== provider) await readAgain();
    const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
    // The bot's own model on this key; the bot server reads `model` and `supportsVision`, so it needs nothing new
    // For other people the lend to this universe decides which of the key's models may run (#575), as for any bot
    const mayUse = lent?.ok ? lent.lendModels : verdict.lendModels;
    // Models their provider refused are asked again now and then; the Brick is served another meanwhile and does not wait
    const asking = askRefusedModelsIfDue(key, new Date(), () => checkAndRecord(key, { replaceOnly: true }));
    // With "Stop replying" and nothing left to serve, the reply waits for that ask, as it does for a Down key: a model that is
    // back answers the first person who writes
    if (key.ifDown === 'stop' && noModelWorks(chosen, key, mayUse)) {
      await waitForCheck(asking);
      await readAgain();
    } else void asking;
    // Every model this Brick may use here is refused: the key can't answer it, so the owner's choice for a Down key applies
    if (noModelWorks(chosen, key, mayUse)) {
      if (key.ifDown === 'stop') return { status: 200, body: { source: 'resting', keyOwnerId: provider.ownerId, restingLine: RESTING_LINE } };
      const answer = await universeAi();
      return answer.status === 200 && answer.body.source === 'universe-ai' ? { status: 200, body: { ...answer.body, standingInFor: ref } } : answer;
    }
    const model = servedModel(chosen, key, mayUse) ?? key.model;
    return {
      status: 200,
      body: {
        ...servedOn(key, model),
        source: 'own-key',
        // The number of the bot's choice of key and model this answer is for: a report of how the reply went names it back (POST /api/bots/:id/ai-health)
        assignment: chosen.aiAssignmentRev,
        keyVersion: keyVersionOf(key),
        keyOwnerId: provider.ownerId,
        keyKind: info?.kind ?? null,
        keyGroup: info?.group ?? null,
        // A hosted kind sits at its provider's fixed base; anything else is an address the person typed
        keyAddressTyped: isTypedEndpoint(info, key.endpoint),
      },
    };
  }

  return moveToUniverseAi(bot, ref, verdict.reason, verdict.reason === 'no-access' ? await ownerName(provider.ownerId) : null);
}

/** The key owner's name for the notice: extra, so the bot is moved and served either way. */
async function ownerName(userId: string): Promise<string | null> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    return user?.name ?? null;
  } catch {
    return null;
  }
}

/** The key's `caps` describe its check model: a bot on another model is told that model's facts instead. */
function settingsForModel(provider: { settings: unknown; model: string | null; supportsVision: boolean | null }, model: string): Prisma.JsonValue {
  const base = provider.settings && typeof provider.settings === 'object' && !Array.isArray(provider.settings) ? (provider.settings as Record<string, unknown>) : {};
  const settings: Record<string, unknown> = { ...base };
  const caps = modelFactsOf(provider, model);
  if (Object.keys(caps).length > 0) settings.caps = caps;
  else delete settings.caps;
  return settings as Prisma.JsonValue;
}

/**
 * The key may no longer run this bot: the bot moves to Universe AI now, and the universe's owner is told once. Only the
 * request that really moved it tells (a second, racing one finds nothing to move), so every move gets its own notice
 * even if the owner dismissed an earlier one for the same bot and key. A Brick stands in no universe: its own owner is told.
 */
async function moveToUniverseAi(
  bot: { id: string; name: string; ownerId: string | null; room: { world: { universe: { id: string; ownerId: string } } } | null },
  ref: string,
  reason: keyof typeof MOVED_BECAUSE,
  keyOwner: string | null = null,
): Promise<BotAiCredentials> {
  const moved = await prisma.bot.updateMany({ where: { id: bot.id, aiProviderRef: ref }, data: { aiProviderRef: UNIVERSE_AI_REF, aiModel: null, aiAssignmentRev: { increment: 1 } } });
  // Who is told, and where the notice leads: the universe's owner and its page, or a Brick's owner and their AI keys
  const universe = bot.room?.world.universe ?? null;
  const tell = universe ? { userId: universe.ownerId, href: `/admin/universes/${universe.id}` } : bot.ownerId ? { userId: bot.ownerId, href: '/admin/you/ai-keys' } : null;
  if (moved.count > 0 && tell) {
    try {
      await addNotice({
        userId: tell.userId,
        kind: 'ai-key-moved',
        dedupeKey: `moved:${ref}:${bot.id}:${new Date().toISOString()}`,
        title: `${bot.name} moved to Universe AI`,
        // Whose key it was, by name, when that person lost Manage for the bot (#709: anyone who manages a bot may put it on their key)
        body: `${keyOwner ? `${keyOwner} can no longer manage ${bot.name}, so it can’t run on ${keyOwner}’s key.` : MOVED_BECAUSE[reason]} It now replies on Universe AI.`,
        href: tell.href,
      });
    } catch (error) {
      console.error('[AiKeys] Could not tell the universe owner:', error instanceof Error ? error.message : 'unknown');
    }
  }
  const answer = await universeAi();
  return answer.status === 200 && answer.body.source === 'universe-ai' ? { status: 200, body: { ...answer.body, movedFromKey: ref } } : answer;
}

async function universeAi(): Promise<BotAiCredentials> {
  const provider = await resolveUniverseAiProvider();
  if (!provider) return { status: 503, error: UNIVERSE_AI_MISSING };
  return { status: 200, body: { ...providerPayload(provider), source: 'universe-ai' } };
}
