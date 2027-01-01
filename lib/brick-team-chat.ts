import { z } from 'zod';
import { prisma } from '@/lib/db';
import { ownsBrick } from '@/lib/brick';
import { chatBrickSchema, makeBrickFromChat, BRICK_LOOKS } from '@/lib/brick-make';
import {
  activeMember,
  answerHandOver,
  BrickPeopleError,
  candidates,
  changePart,
  changeSettings,
  invite,
  keepHolding,
  leaveBrick,
  peopleView,
  readSettings,
  removePerson,
  removeTeam,
  setMyKey,
  sharedWithMe,
  standingOf,
  type BrickStanding,
} from '@/lib/brick-members';
import { findUserByIdentifier } from '@/lib/user-identifier';

/**
 * Sharing a Brick by asking (step 1): what a Brick is told about the Bricks of the person writing to it, and what it does
 * after that person taps yes on its card. The bot server calls these with the asker's own id; every rule of who may do what
 * is the same as the People page's (lib/brick-members.ts), asked again here for each step.
 */

/**
 * The person writing to Brick `viaBotId`, when that chat is theirs to ask it from: their own Brick, or one shared with
 * them that they are in. Null for a guest and for anyone else. `holds` says it is their own: only then does it hear of
 * their other Bricks. A Brick someone else holds is told of itself and nothing more, so their Bricks stay private.
 */
async function askerThrough(viaBotId: string, userId: string): Promise<{ id: string; holds: boolean } | null> {
  const [via, person] = await Promise.all([
    prisma.bot.findUnique({ where: { id: viaBotId }, select: { roomId: true, ownerId: true, deletedAt: true } }),
    findUserByIdentifier(userId),
  ]);
  if (!via || !person || person.isGuest) return null;
  if (ownsBrick(via, person.id)) return { id: person.id, holds: true };
  return (await activeMember(viaBotId, person.id)) ? { id: person.id, holds: false } : null;
}

export interface TeamBrick {
  id: string;
  name: string;
  you: BrickStanding;
}

export interface TeamRead {
  /** Their own Bricks and the ones shared with them that they are in. */
  bricks: TeamBrick[];
  /** The one asked about, with who is in it; its instructions only for someone who runs it. */
  brick?: {
    id: string;
    name: string;
    you: BrickStanding;
    description: string | null;
    chatInstructions: string | null;
    characterTextureId: string | null;
    people: { uuid: string; name: string; part: 'runs' | 'uses'; holder: boolean; you: boolean; invited: boolean; askedToHold: boolean }[];
    teams: { universeId: string; name: string }[];
    /** For someone it is shared with: what their own chats with it use, and the AI keys they have. */
    myKey: { chosen: string | null; gone: boolean; options: { id: string; name: string }[] } | null;
  };
  /** Who could be added whose name holds `find`, and the universes "everyone in" can name. */
  found?: { people: { uuid: string; name: string; friend: boolean; universe: string | null }[]; universes: { universeId: string; name: string }[]; more: boolean };
}

export async function readTeam(viaBotId: string, userId: string, brickId: string | null, find: string | null): Promise<TeamRead | null> {
  const through = await askerThrough(viaBotId, userId);
  if (!through) return null;
  const asker = through.id;
  const [own, mine] = await Promise.all([
    prisma.bot.findMany({ where: { ownerId: asker, roomId: null, deletedAt: null }, select: { id: true, name: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    sharedWithMe(asker),
  ]);
  const read: TeamRead = {
    bricks: [...own.map((bot) => ({ id: bot.id, name: bot.name, you: 'holder' as const })), ...mine.shared.map((brick) => ({ id: brick.id, name: brick.name, you: brick.part }))].filter(
      (brick) => through.holds || brick.id === viaBotId,
    ),
  };
  if (!through.holds) {
    // Nothing about another Brick, and no name search for one still to be made
    if (brickId && brickId !== viaBotId) return read;
    if (!brickId) find = null;
  }
  const standing = brickId ? await standingOf(brickId, asker) : null;
  if (brickId && standing) {
    const view = await peopleView(brickId, asker);
    const settings = standing === 'uses' ? null : await readSettings(brickId, asker);
    read.brick = {
      id: brickId,
      name: view.brick.name,
      you: standing,
      description: view.brick.description,
      chatInstructions: settings?.chatInstructions ?? null,
      characterTextureId: view.brick.characterTextureId,
      people: view.people.map(({ uuid, name, part, holder, you, invited, askedToHold }) => ({ uuid, name: name ?? '', part, holder, you, invited, askedToHold })),
      teams: view.teams,
      myKey: view.myKey,
    };
  }
  // A new Brick has nobody in it; an existing one is only searched by someone who runs it
  if (find !== null && (!brickId || standing === 'holder' || standing === 'runs')) {
    const result = await candidates(brickId, asker, find);
    read.found = { people: result.people.map(({ uuid, name, friend, universe }) => ({ uuid, name: name ?? '', friend, universe })), universes: result.universes, more: result.more };
  }
  return read;
}

const partSchema = z.enum(['runs', 'uses']);
const personSchema = z.string().trim().min(1).max(100);

export const teamChangeSchema = z
  .object({
    userId: z.string().trim().min(1).max(255),
    /** The Brick to change; absent when `newBrick` makes it first. */
    brickId: z.string().uuid().nullish(),
    newBrick: chatBrickSchema.pick({ name: true, description: true, chatInstructions: true }).optional(),
    settings: z
      .object({
        name: chatBrickSchema.shape.name.optional(),
        description: chatBrickSchema.shape.description,
        chatInstructions: chatBrickSchema.shape.chatInstructions,
        /** What the card showed as being replaced. */
        instructionsSeen: z.string().regex(/^[0-9a-f]{64}$/).optional(),
        characterTextureId: z.enum(BRICK_LOOKS).optional(),
      })
      .strict()
      .optional(),
    invite: z.object({ people: z.array(z.object({ uuid: personSchema, part: partSchema }).strict()).max(50), universeId: z.string().uuid().optional() }).strict().optional(),
    parts: z.array(z.object({ uuid: personSchema, part: partSchema }).strict()).max(50).optional(),
    remove: z.array(personSchema).max(50).optional(),
    stopUniverses: z.array(z.string().uuid()).max(10).optional(),
    leave: z.object({ handTo: personSchema.nullish(), holder: z.boolean().optional(), ask: z.boolean().optional() }).strict().optional(),
    /** The person asked to take it over says yes or no. */
    takeOver: z.boolean().optional(),
    /** The holder stays after all. */
    stay: z.literal(true).optional(),
    /** What the person's own chats with it use: an AI key of theirs, or null for the usual. */
    myKey: z.object({ keyId: z.string().min(1).max(50).nullable() }).strict().optional(),
  })
  .strict()
  .refine((value) => !!value.brickId !== !!value.newBrick, { message: 'Name the Brick to change, or the one to make' });

export type TeamChange = z.infer<typeof teamChangeSchema>;

export interface TeamStep {
  step: 'make' | 'settings' | 'invite' | 'part' | 'remove' | 'stopUniverse' | 'leave' | 'takeOver' | 'stay' | 'myKey';
  /** A hand-over that waits for this person to say yes; the holder has not left. */
  asked?: string;
  uuid?: string;
  universeId?: string;
}

export interface TeamChanged {
  brickId: string | null;
  done: TeamStep[];
  /** What was not done, and why (`BrickPeopleCode`, `name_taken`, or `new_bricks_limit` with its line). */
  failed: (TeamStep & { code: string; line?: string })[];
}

/**
 * Does what the card showed, step by step, and says which steps were done. A step that is refused does not stop the ones
 * that do not hang on it; nothing hangs on the making but everything.
 */
export async function changeTeam(viaBotId: string, change: TeamChange): Promise<TeamChanged | null> {
  const through = await askerThrough(viaBotId, change.userId);
  if (!through || (!through.holds && change.brickId !== viaBotId)) return null;
  const asker = through.id;
  const result: TeamChanged = { brickId: change.brickId ?? null, done: [], failed: [] };

  if (change.newBrick) {
    const made = await makeBrickFromChat(viaBotId, chatBrickSchema.parse({ ...change.newBrick, userId: change.userId }));
    if (!made.ok || !made.made) {
      const code = made.ok ? 'name_taken' : made.status === 429 ? made.code : 'not_allowed';
      result.failed.push({ step: 'make', code, ...(!made.ok && made.status === 429 ? { line: made.error } : {}) });
      return result;
    }
    result.brickId = made.brick.id;
    result.done.push({ step: 'make' });
  }
  const botId = result.brickId!;

  const attempt = async (step: TeamStep, run: () => Promise<unknown>) => {
    try {
      await run();
      result.done.push(step);
    } catch (error) {
      if (!(error instanceof BrickPeopleError)) throw error;
      result.failed.push({ ...step, code: error.code });
    }
  };

  if (change.settings && Object.keys(change.settings).length > 0) await attempt({ step: 'settings' }, () => changeSettings(botId, asker, change.settings!));
  if (change.invite && (change.invite.people.length > 0 || change.invite.universeId)) {
    await attempt({ step: 'invite' }, () => invite(botId, asker, change.invite!));
  }
  for (const one of change.parts ?? []) await attempt({ step: 'part', uuid: one.uuid }, () => changePart(botId, asker, one.uuid, one.part));
  for (const uuid of change.remove ?? []) await attempt({ step: 'remove', uuid }, () => removePerson(botId, asker, uuid));
  for (const universeId of change.stopUniverses ?? []) await attempt({ step: 'stopUniverse', universeId }, () => removeTeam(botId, asker, universeId));
  if (change.takeOver !== undefined) await attempt({ step: 'takeOver' }, () => answerHandOver(botId, asker, change.takeOver!));
  if (change.stay) await attempt({ step: 'stay' }, () => keepHolding(botId, asker));
  if (change.myKey) await attempt({ step: 'myKey' }, () => setMyKey(botId, asker, change.myKey!.keyId));
  if (change.leave) {
    const step: TeamStep = { step: 'leave' };
    await attempt(step, async () => {
      const { asked } = await leaveBrick(botId, asker, change.leave!.handTo, change.leave!.holder, change.leave!.ask);
      if (asked !== null) step.asked = asked;
    });
  }
  return result;
}
