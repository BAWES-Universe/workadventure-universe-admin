import crypto from 'crypto';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { BUSY_WAIT } from '@/lib/transaction-wait';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { getBrickLimits } from '@/lib/bot-limits';
import { findUserByIdentifier } from '@/lib/user-identifier';

/**
 * A saved record for each bot action that waits for a tap (#739).
 *
 * A request is what the card shows and what runs: the arguments are stored once, exactly as shown, and a tap names only the
 * request's id and the revision it saw. Every change is one conditional update on the status and revision the caller
 * saw, so two taps (a double tap, or two devices) give one winner and the other is told what the winner did.
 *
 *   waiting ─ approve ─▶ approved ─ claim ─▶ running ─▶ done | failed | couldntConfirm
 *      └─ decline / supersede / expire        └─ revoke / cancel / stale
 *
 * An approved request must be claimed within `startWithinSeconds` or it is stale and needs a fresh card. A run that may
 * already have happened is `couldntConfirm`: nothing here ever claims it again, a person looks at the destination and
 * `reconcile` records what they found. The database is the record; Redis, if the bot server uses it, only carries notices.
 *
 * Nothing here puts card text anywhere but the request's own (encrypted) row.
 */

/** Recommended values. Every one can be passed per call; the bot server decides what a given bot uses (see #738). */
export const DEFAULTS = {
  /** How long a card waits for an answer. A bot's own "A card waits" setting (#738) is what the caller normally passes. */
  reviewMinutes: 10,
  /** An approved action must be claimed within this long. */
  startWithinSeconds: 30,
  /** How long a dispatcher may hold a claim before its run counts as one we could not confirm. */
  leaseSeconds: 120,
  /** A remembered approval ends after this long without the asker's messages... */
  idleMinutes: 60,
  /** ...and after this long at most. */
  absoluteMinutes: 480,
} as const;

export const HEADINGS = ['looksUp', 'makesNew', 'changesThings', 'deletesOrSends'] as const;
export type ActionHeading = (typeof HEADINGS)[number];

export const STATUSES = ['waiting', 'approved', 'running', 'done', 'failed', 'couldntConfirm', 'closed'] as const;
export type ActionStatus = (typeof STATUSES)[number];

export const CLOSED_REASONS = ['declined', 'superseded', 'expired', 'stale', 'cancelled', 'revoked', 'signed_in_again'] as const;
export type ClosedReason = (typeof CLOSED_REASONS)[number];

export const DECISIONS = ['approve', 'approveAndRemember', 'decline'] as const;
export type Decision = (typeof DECISIONS)[number];

/** How an attempt ended, as the dispatcher established it. See the table in `finishAttempt`. */
export const OUTCOMES = ['succeeded', 'failed', 'notSent', 'uncertain'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const ARGUMENTS_MAX_BYTES = 100_000;

export class BotActionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Db = Prisma.TransactionClient;

/** Remembering what a tap allowed: which arguments stay as they are, and which fields may be different next time. */
export const rememberScopeSchema = z
  .object({
    fixed: z.record(z.string(), z.unknown()),
    varies: z.array(z.string().min(1).max(100)).max(50),
  })
  .strict();
export type RememberScope = z.infer<typeof rememberScopeSchema>;

/* ---------------------------------- pieces ---------------------------------- */

/** JSON with object keys in order, so the same arguments always give the same digest. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
}

export function digestOf(toolName: string, connectionRef: string | null, args: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson({ tool: toolName, connection: connectionRef, arguments: args })).digest('hex');
}

/**
 * Whether new arguments fit what a remembered approval allows: every fixed field is exactly as approved, and any other
 * field is one that may vary. A field that is neither is a different action.
 */
export function argumentsFitScope(args: unknown, scope: RememberScope): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  const given = args as Record<string, unknown>;
  const fixed = Object.keys(scope.fixed);
  for (const key of fixed) {
    if (canonicalJson(given[key]) !== canonicalJson(scope.fixed[key])) return false;
  }
  const allowed = new Set([...fixed, ...scope.varies]);
  return Object.keys(given).every((key) => given[key] === undefined || allowed.has(key));
}

const minutes = (n: number) => n * 60_000;
const seconds = (n: number) => n * 1000;

export interface ActionView {
  id: string;
  botId: string;
  status: ActionStatus;
  closedReason: ClosedReason | null;
  revision: number;
  requesterKey: string;
  conversationKey: string;
  connectionRef: string | null;
  toolName: string;
  heading: ActionHeading;
  toolFingerprint: string;
  policyRevision: number;
  /** The exact arguments that were shown, and run. */
  arguments: unknown;
  argumentsDigest: string;
  /** What "allow more" would remember; null when the card does not offer it. */
  rememberScope: RememberScope | null;
  /** The card also asked about changing a GitHub Actions workflow (its added line), so its tap is that OK too. */
  coversWorkflows: boolean;
  reviewExpiresAt: Date;
  approvedAt: Date | null;
  startBy: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  attempts: { id: string; attemptNo: number; state: string; leaseExpiresAt: Date; providerRequestId: string | null; outcomeClass: string | null }[];
}

type RequestRow = Prisma.BotActionRequestGetPayload<{ include: { attempts: true } }>;

function toView(row: RequestRow): ActionView {
  const attempts = row.attempts;
  return {
    id: row.id,
    botId: row.botId,
    status: row.status as ActionStatus,
    closedReason: (row.closedReason as ClosedReason | null) ?? null,
    revision: row.revision,
    requesterKey: row.requesterKey,
    conversationKey: row.conversationKey,
    connectionRef: row.connectionRef,
    toolName: row.toolName,
    heading: row.heading as ActionHeading,
    toolFingerprint: row.toolFingerprint,
    policyRevision: row.policyRevision,
    arguments: JSON.parse(decryptApiKey(row.arguments)),
    argumentsDigest: row.argumentsDigest,
    rememberScope: (row.rememberScope as RememberScope | null) ?? null,
    coversWorkflows: row.coversWorkflows,
    reviewExpiresAt: row.reviewExpiresAt,
    approvedAt: row.approvedAt,
    startBy: row.startBy,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    attempts: [...attempts]
      .sort((a, b) => a.attemptNo - b.attemptNo)
      .map((a) => ({ id: a.id, attemptNo: a.attemptNo, state: a.state, leaseExpiresAt: a.leaseExpiresAt, providerRequestId: a.providerRequestId, outcomeClass: a.outcomeClass })),
  };
}

async function load(db: Db, botId: string, id: string): Promise<RequestRow> {
  const row = await db.botActionRequest.findFirst({ where: { id, botId }, include: { attempts: true } });
  if (!row) throw new BotActionError(404, 'not_found', 'No such action');
  return row;
}

/* ---------------------------------- holding --------------------------------- */

/*
 * A card and a remembered approval name an App by the Brick's row for it (`connectionRef`). Whatever acts on one holds that row, shared, until
 * its own write commits; whatever ends them holds it for itself first. So each waits for the other: nothing is saved, claimed or answered beside
 * a new sign-in that is being written. Everyone takes the App's row BEFORE any card or approval, so two of them never wait for each other.
 *
 * Before the App's row comes the bot's own (FOR KEY SHARE, what the foreign key of a new card or approval asks for). A delete of the bot takes
 * that row FOR UPDATE and only then reaches its cards and Apps (lib/bot-privacy.ts): asked for after the App's row or a card, the two would
 * wait for each other. So whatever takes several of a bot's cards, attempts or approvals one after another (the sweep, a replacement, "ask
 * again") takes it first too, though it writes no new row that names the bot: the delete takes them in an order of its own.
 */

async function holdApp(db: Db, botId: string, connectionRef: string | null): Promise<void> {
  await db.$queryRaw`SELECT 1 AS one FROM "bots" WHERE "id" = ${botId} FOR KEY SHARE`;
  if (connectionRef) await db.$queryRaw`SELECT 1 AS one FROM "bot_mcp_servers" WHERE "id" = ${connectionRef} AND "bot_id" = ${botId} FOR SHARE`;
}

/** The request as it is once its bot and App are held: read again, since an end of approvals that was waited for may have closed it. */
async function loadHeld(db: Db, botId: string, id: string): Promise<RequestRow> {
  await holdApp(db, botId, (await load(db, botId, id)).connectionRef);
  return load(db, botId, id);
}

/** For an end of approvals: the Apps' rows, always in the same order. */
async function holdToEnd(db: Db, rows: Prisma.Sql): Promise<void> {
  await db.$queryRaw`SELECT 1 AS one FROM "bot_mcp_servers" WHERE ${rows} ORDER BY "id" FOR NO KEY UPDATE`;
}

/**
 * One conditional move: only if the row is still in one of `from` and still at the revision the caller saw. Returns
 * whether this call made the move; the decision log gets a row only for the winner.
 */
async function move(
  db: Db,
  row: { id: string; revision: number },
  from: readonly ActionStatus[],
  data: Prisma.BotActionRequestUncheckedUpdateManyInput,
  event: string,
  actorKey: string | null,
  extraWhere: Prisma.BotActionRequestWhereInput = {},
): Promise<boolean> {
  const moved = await db.botActionRequest.updateMany({
    where: { id: row.id, status: { in: [...from] }, revision: row.revision, ...extraWhere },
    data: { ...data, revision: { increment: 1 } },
  });
  if (moved.count !== 1) return false;
  await db.botActionDecision.create({ data: { requestId: row.id, event, actorKey, fromRevision: row.revision, toRevision: row.revision + 1 } });
  return true;
}

/** Whatever closes several cards takes them in this order, so two closers never wait for each other. */
const CARD_ORDER = { id: 'asc' } as const;

/**
 * Closes every card that waits for a tap or was approved and not yet started, for `where`. A card that moved while it was being closed
 * (a tap, a start) no longer matches the revision it was read at: it is read again and closed at its new one, so nothing a person
 * said yes to before can still run once what it was for is over. A card that began running is left to finish its own record.
 */
async function closeOpenCards(db: Db, where: Prisma.BotActionRequestWhereInput, closedReason: string, event: string, now: Date, actorKey: string | null = null): Promise<number> {
  let closed = 0;
  for (let attempt = 0; attempt < CLOSE_TRIES; attempt++) {
    const open = await db.botActionRequest.findMany({ where: { ...where, status: { in: ['waiting', 'approved'] } }, select: { id: true, revision: true }, orderBy: CARD_ORDER });
    if (open.length === 0) break;
    for (const row of open) {
      if (await move(db, row, ['waiting', 'approved'], { status: 'closed', closedReason, finishedAt: now }, event, actorKey)) closed += 1;
    }
  }
  return closed;
}

/** How many times the cards still open are read again after some of them moved while they were being closed. */
const CLOSE_TRIES = 4;

/* --------------------------------- creating --------------------------------- */

export const createRequestSchema = z
  .object({
    proposalKey: z.string().trim().min(1).max(200),
    requesterKey: z.string().trim().min(1).max(400),
    conversationKey: z.string().trim().min(1).max(400),
    connectionRef: z.string().trim().min(1).max(200).nullish(),
    toolName: z.string().trim().min(1).max(255),
    heading: z.enum(HEADINGS),
    toolFingerprint: z.string().trim().min(1).max(128),
    policyRevision: z.number().int().min(1),
    arguments: z.record(z.string(), z.unknown()),
    rememberScope: rememberScopeSchema.nullish(),
    /** The card shows the line about changing a GitHub Actions workflow: its tap is that OK too. Never remembered ("allow more"). */
    coversWorkflows: z.boolean().optional(),
    reviewMinutes: z.number().int().min(1).max(24 * 60).optional(),
  })
  .strict();
export type CreateRequestInput = z.infer<typeof createRequestSchema>;

/**
 * A card that a goal or task puts up has its own conversation, `task:{itemId}`, never the chat's: so a person's next message in chat
 * (which replaces the cards of that chat) never touches it, and its wait is the super admin's "Scheduled card wait" in Limits.
 */
const TASK_KEY = /^task:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const taskConversationKey = (itemId: string) => `task:${itemId}`;

/**
 * Save a request that waits for a tap. The same `proposalKey` again returns the request already saved (a bot server that
 * restarted between saving and showing the card must not make a second one); the same key with different content (the
 * arguments, requester, conversation, heading, tool fingerprint, policy revision or what may be remembered) is refused. Remembering is never offered for deleting or sending.
 */
export async function createRequest(
  botId: string,
  input: CreateRequestInput,
  now: Date = new Date(),
): Promise<{ action: ActionView; created: boolean }> {
  // A workflow change is asked about every time: an OK for it is never remembered
  if (input.rememberScope && input.coversWorkflows) {
    throw new BotActionError(400, 'remember_not_allowed', 'Remembering is not offered for changing a workflow');
  }
  if (input.rememberScope && input.heading === 'deletesOrSends') {
    throw new BotActionError(400, 'remember_not_allowed', 'Remembering is not offered for deleting or sending');
  }
  const encoded = canonicalJson(input.arguments);
  if (Buffer.byteLength(encoded) > ARGUMENTS_MAX_BYTES) throw new BotActionError(400, 'arguments_too_large', 'The arguments are too large');
  const connectionRef = input.connectionRef ?? null;
  const digest = digestOf(input.toolName, connectionRef, input.arguments);

  const existing = await prisma.botActionRequest.findUnique({ where: { botId_proposalKey: { botId, proposalKey: input.proposalKey } }, include: { attempts: true } });
  const again = (row: NonNullable<typeof existing>) => {
    // The same card: what is asked, by whom, in which conversation, under which heading and policy, and what may be remembered
    const same =
      row.argumentsDigest === digest &&
      row.requesterKey === input.requesterKey &&
      row.conversationKey === input.conversationKey &&
      row.heading === input.heading &&
      row.toolFingerprint === input.toolFingerprint &&
      row.policyRevision === input.policyRevision &&
      canonicalJson(row.rememberScope ?? null) === canonicalJson(input.rememberScope ?? null) &&
      row.coversWorkflows === (input.coversWorkflows === true);
    if (!same) {
      throw new BotActionError(409, 'proposal_key_reused', 'That key was used for a different action');
    }
    return { action: toView(row), created: false };
  };
  if (existing) return again(existing);

  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true } });
  if (!bot) throw new BotActionError(404, 'bot_not_found', 'Brick not found');

  let waitMinutes = input.reviewMinutes ?? DEFAULTS.reviewMinutes;
  if (input.conversationKey.startsWith('task:')) {
    const itemId = TASK_KEY.exec(input.conversationKey)?.[1];
    if (!itemId) throw new BotActionError(400, 'task_key_invalid', 'A task card names its goal or task');
    // Only the person it belongs to is asked, and only for a goal or task of this Brick that is still going
    const item = await prisma.brickItem.findFirst({ where: { id: itemId, botId }, select: { ownerId: true, state: true } });
    if (!item || item.state === 'deleted' || item.state === 'done') throw new BotActionError(404, 'task_not_found', 'No such goal or task of this Brick is going');
    const asker = await findUserByIdentifier(input.requesterKey);
    if (!asker || asker.isGuest || asker.id !== item.ownerId) throw new BotActionError(403, 'not_owner', 'Only the person the goal or task belongs to is asked');
    // The same thing asked again on a later check joins the card that is waiting: no second card and no second message
    const waiting = await prisma.botActionRequest.findMany({
      where: {
        botId,
        conversationKey: input.conversationKey,
        requesterKey: input.requesterKey,
        argumentsDigest: digest,
        heading: input.heading,
        toolFingerprint: input.toolFingerprint,
        policyRevision: input.policyRevision,
        connectionRef,
        // Decided in the query, before the ten are taken: ten newer plain cards would otherwise hide the card that covers workflows, and a repeat would make a second one
        coversWorkflows: input.coversWorkflows === true,
        status: 'waiting',
        reviewExpiresAt: { gt: now },
      },
      include: { attempts: true },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    const joined = waiting.find((row) => canonicalJson(row.rememberScope ?? null) === canonicalJson(input.rememberScope ?? null));
    if (joined) return { action: toView(joined), created: false };
    // Its own wait, set by a super admin: whatever the bot server says about a chat card's wait does not apply here
    waitMinutes = (await getBrickLimits()).scheduledCardWait;
  }

  try {
    const row = await prisma.$transaction(async (tx) => {
      // Not beside a new sign-in being saved: a card saved before it commits would be asked under the old one and run under the new
      await holdApp(tx, botId, connectionRef);
      return tx.botActionRequest.create({
        data: {
          botId,
          proposalKey: input.proposalKey,
          requesterKey: input.requesterKey,
          conversationKey: input.conversationKey,
          connectionRef,
          toolName: input.toolName,
          heading: input.heading,
          toolFingerprint: input.toolFingerprint,
          policyRevision: input.policyRevision,
          arguments: encryptApiKey(encoded),
          argumentsDigest: digest,
          rememberScope: (input.rememberScope as Prisma.InputJsonValue | null | undefined) ?? undefined,
          coversWorkflows: input.coversWorkflows === true,
          reviewExpiresAt: new Date(now.getTime() + minutes(waitMinutes)),
        },
        include: { attempts: true },
      });
    }, BUSY_WAIT);
    return { action: toView(row), created: true };
  } catch (error) {
    // Two saves with the same key at once: the second finds the first
    if ((error as { code?: string }).code === 'P2002') {
      const winner = await prisma.botActionRequest.findUnique({ where: { botId_proposalKey: { botId, proposalKey: input.proposalKey } }, include: { attempts: true } });
      if (winner) return again(winner);
    }
    throw error;
  }
}

/** The request as it stands. A card that waited too long, or an approval nobody started, is closed first. */
export async function readRequest(botId: string, id: string, now: Date = new Date()): Promise<ActionView> {
  const row = await load(prisma, botId, id);
  await closeIfLapsed(prisma, row, now);
  return toView(await load(prisma, botId, id));
}

/** Close a request whose time has run out. Server clock only: a button that looks disabled is not enforcement. */
async function closeIfLapsed(
  db: Db,
  row: { id: string; status: string; revision: number; reviewExpiresAt: Date; startBy: Date | null },
  now: Date,
): Promise<boolean> {
  if (row.status === 'waiting' && row.reviewExpiresAt <= now) {
    return move(db, row, ['waiting'], { status: 'closed', closedReason: 'expired', finishedAt: now }, 'expire', null);
  }
  if (row.status === 'approved' && row.startBy && row.startBy <= now) {
    return move(db, row, ['approved'], { status: 'closed', closedReason: 'stale', finishedAt: now }, 'stale', null);
  }
  return false;
}

/* --------------------------------- deciding --------------------------------- */

export type DecideResult =
  | { outcome: 'decided'; action: ActionView; grantId: string | null }
  /** Someone else's tap, an expiry or a replacement got there first; `action` shows what it is now. */
  | { outcome: 'already_decided' | 'expired'; action: ActionView };

/**
 * A tap. The caller names the request, the revision the card showed and the choice, and who tapped (the bot server has
 * authenticated them); nothing else about the action can come with it. Only the person who asked may decide. The
 * decision and the start deadline are written together, so an approval is never half saved.
 *
 * Approve and remember also saves the remembered approval the card offered; a card that did not offer it refuses.
 */
export async function decide(
  botId: string,
  id: string,
  input: { actorKey: string; revision: number; decision: Decision; startWithinSeconds?: number; idleMinutes?: number; absoluteMinutes?: number },
  now: Date = new Date(),
): Promise<DecideResult> {
  return prisma.$transaction(async (tx) => {
    const row = await loadHeld(tx, botId, id);
    if (row.requesterKey !== input.actorKey) {
      throw new BotActionError(403, 'not_requester', 'Only the person who asked can answer');
    }
    if (input.decision === 'approveAndRemember' && (!row.rememberScope || row.heading === 'deletesOrSends')) {
      throw new BotActionError(400, 'remember_not_offered', 'This card does not offer to remember');
    }

    if (await closeIfLapsed(tx, row, now)) return { outcome: 'expired' as const, action: toView(await load(tx, botId, id)) };

    const lost = async () => ({ outcome: 'already_decided' as const, action: toView(await load(tx, botId, id)) });
    if (row.status !== 'waiting' || row.revision !== input.revision) return lost();

    const declined = input.decision === 'decline';
    const won = await move(
      tx,
      row,
      ['waiting'],
      declined
        ? { status: 'closed', closedReason: 'declined', finishedAt: now }
        : { status: 'approved', approvedAt: now, startBy: new Date(now.getTime() + seconds(input.startWithinSeconds ?? DEFAULTS.startWithinSeconds)) },
      input.decision,
      input.actorKey,
      { reviewExpiresAt: { gt: now } },
    );
    if (!won) return lost();

    let grantId: string | null = null;
    if (input.decision === 'approveAndRemember') {
      // A time the caller passes wins; otherwise the bot's own "Allow more" times (Approvals page), then the defaults.
      const times = await tx.bot.findUnique({ where: { id: botId }, select: { allowMoreIdleMinutes: true, allowMoreMaxMinutes: true } });
      const idle = input.idleMinutes ?? times?.allowMoreIdleMinutes ?? DEFAULTS.idleMinutes;
      const absolute = input.absoluteMinutes ?? times?.allowMoreMaxMinutes ?? DEFAULTS.absoluteMinutes;
      const grant = await tx.botActionGrant.create({
        data: {
          botId,
          requesterKey: row.requesterKey,
          conversationKey: row.conversationKey,
          connectionRef: row.connectionRef,
          toolName: row.toolName,
          heading: row.heading,
          toolFingerprint: row.toolFingerprint,
          policyRevision: row.policyRevision,
          scope: row.rememberScope as Prisma.InputJsonValue,
          fromRequestId: row.id,
          idleMinutes: idle,
          idleExpiresAt: new Date(now.getTime() + minutes(idle)),
          absoluteExpiresAt: new Date(now.getTime() + minutes(absolute)),
        },
      });
      grantId = grant.id;
    }
    return { outcome: 'decided' as const, action: toView(await load(tx, botId, id)), grantId };
  }, BUSY_WAIT);
}

/**
 * The asker sent a replacement instruction (or left): their request still waiting for a tap, or approved and not yet
 * claimed, is closed as superseded. Another person's message, or another bot's, never reaches this.
 */
export async function supersedeWaiting(
  botId: string,
  input: { requesterKey: string; conversationKey: string; reason?: 'superseded' | 'cancelled' },
  now: Date = new Date(),
): Promise<{ closed: string[] }> {
  const reason = input.reason ?? 'superseded';
  return prisma.$transaction(async (tx) => {
    await holdApp(tx, botId, null);
    const rows = await tx.botActionRequest.findMany({
      where: { botId, requesterKey: input.requesterKey, conversationKey: input.conversationKey, status: { in: ['waiting', 'approved'] } },
      orderBy: CARD_ORDER,
    });
    const closed: string[] = [];
    for (const row of rows) {
      const ok = await move(tx, row, ['waiting', 'approved'], { status: 'closed', closedReason: reason, finishedAt: now }, reason === 'cancelled' ? 'cancel' : 'supersede', input.requesterKey);
      if (ok) closed.push(row.id);
    }
    return { closed };
  }, BUSY_WAIT);
}

/** How many times a person can ask for more time on one card. Each gives another full wait. */
export const MAX_EXTENSIONS = 10;

export type CardChangeResult =
  | { outcome: 'changed'; action: ActionView }
  /** Someone else's tap, an expiry or a replacement got there first; `action` shows what it is now. */
  | { outcome: 'already_decided' | 'expired'; action: ActionView };

/**
 * The asker closes one card with X: nothing is done. Only a request still waiting, at the revision the card showed, and
 * only the person who asked. It is the same conditional close a decline uses, with its own reason, so the bot can tell
 * "Don't" (which it acknowledges) from a card that was closed quietly. Other cards of theirs stay as they are.
 */
export async function cancelRequest(
  botId: string,
  id: string,
  input: { actorKey: string; revision: number },
  now: Date = new Date(),
): Promise<CardChangeResult> {
  return prisma.$transaction(async (tx) => {
    const row = await load(tx, botId, id);
    if (row.requesterKey !== input.actorKey) {
      throw new BotActionError(403, 'not_requester', 'Only the person who asked can close it');
    }
    if (await closeIfLapsed(tx, row, now)) return { outcome: 'expired' as const, action: toView(await load(tx, botId, id)) };
    const lost = async () => ({ outcome: 'already_decided' as const, action: toView(await load(tx, botId, id)) });
    if (row.status !== 'waiting' || row.revision !== input.revision) return lost();
    const won = await move(tx, row, ['waiting'], { status: 'closed', closedReason: 'cancelled', finishedAt: now }, 'cancel', input.actorKey, {
      reviewExpiresAt: { gt: now },
    });
    if (!won) return lost();
    return { outcome: 'changed' as const, action: toView(await load(tx, botId, id)) };
  }, BUSY_WAIT);
}

/**
 * "More time": a card still waiting gets another full wait from now (never shorter than what it has left), up to
 * MAX_EXTENSIONS times. It changes nothing else and never approves anything. A card that already closed does not come
 * back: the person reviews again, which makes a fresh request.
 */
export async function extendReview(
  botId: string,
  id: string,
  input: { actorKey: string; revision: number; reviewMinutes?: number },
  now: Date = new Date(),
): Promise<CardChangeResult> {
  return prisma.$transaction(async (tx) => {
    const row = await load(tx, botId, id);
    if (row.requesterKey !== input.actorKey) {
      throw new BotActionError(403, 'not_requester', 'Only the person who asked can ask for more time');
    }
    if (await closeIfLapsed(tx, row, now)) return { outcome: 'expired' as const, action: toView(await load(tx, botId, id)) };
    const lost = async () => ({ outcome: 'already_decided' as const, action: toView(await load(tx, botId, id)) });
    if (row.status !== 'waiting' || row.revision !== input.revision) return lost();

    const used = (await tx.botActionDecision.findMany({ where: { requestId: row.id, event: 'extend' } })).length;
    if (used >= MAX_EXTENSIONS) throw new BotActionError(409, 'no_more_time', 'This card cannot wait any longer');

    // A card from a goal or task has the one wait a super admin set, here too
    const more = TASK_KEY.test(row.conversationKey) ? (await getBrickLimits()).scheduledCardWait : (input.reviewMinutes ?? DEFAULTS.reviewMinutes);
    const wait = new Date(now.getTime() + minutes(more));
    const until = wait > row.reviewExpiresAt ? wait : row.reviewExpiresAt;
    const won = await move(tx, row, ['waiting'], { reviewExpiresAt: until }, 'extend', input.actorKey, { reviewExpiresAt: { gt: now } });
    if (!won) return lost();
    return { outcome: 'changed' as const, action: toView(await load(tx, botId, id)) };
  }, BUSY_WAIT);
}

/** Whether a card that belongs to a goal or task (`task:{itemId}`) may still start something: a card of a chat always may. */
async function taskIsGoing(db: Db, row: { botId: string; conversationKey: string }): Promise<boolean> {
  const itemId = TASK_KEY.exec(row.conversationKey)?.[1];
  if (!itemId) return true;
  const item = await db.brickItem.findFirst({ where: { id: itemId, botId: row.botId }, select: { state: true, bot: { select: { enabled: true, deletedAt: true } } } });
  return !!item && item.state === 'on' && !!item.bot?.enabled && !item.bot.deletedAt;
}

/**
 * The goal or task ended (done, or deleted): its cards that wait for a tap, or were approved and not yet started, end with it, so
 * nobody can say yes to a step for something that is over. Safe to call twice. Pass the transaction the item changed in.
 */
export async function endTaskCards(db: Db, botId: string, itemId: string, now: Date = new Date()): Promise<number> {
  return closeOpenCards(db, { botId, conversationKey: taskConversationKey(itemId) }, 'cancelled', 'cancel', now);
}

/* --------------------------------- running ---------------------------------- */

export type ClaimResult =
  | { claimed: true; action: ActionView; attemptId: string; attemptNo: number; idempotencyKey: string }
  | { claimed: false; reason: 'stale' | ActionStatus; action: ActionView };

/**
 * A dispatcher takes the one go at running an approved request. Only an approved request still inside its start window
 * can be claimed, and only once at a time; a request marked couldn't confirm, running, done or closed never can. The
 * claim and its attempt are written together. The caller rechecks the person, the connection, the policy revision and the
 * arguments' freshness right before it calls the tool.
 */
export async function claim(
  botId: string,
  id: string,
  input: { leaseSeconds?: number } = {},
  now: Date = new Date(),
): Promise<ClaimResult> {
  return prisma.$transaction(async (tx) => {
    const row = await loadHeld(tx, botId, id);
    if (await closeIfLapsed(tx, row, now)) return { claimed: false as const, reason: 'stale' as const, action: toView(await load(tx, botId, id)) };
    if (row.status !== 'approved') return { claimed: false as const, reason: row.status as ActionStatus, action: toView(row) };
    // A step of a goal or task starts only while that goal or task is going: paused, done or deleted (or its Brick switched off) since the
    // tap, nothing is sent. The card ends as cancelled, and the next check, once it is going again, asks afresh.
    if (!(await taskIsGoing(tx, row))) {
      await move(tx, row, ['approved'], { status: 'closed', closedReason: 'cancelled', finishedAt: now }, 'cancel', null);
      return { claimed: false as const, reason: 'stale' as const, action: toView(await load(tx, botId, id)) };
    }

    const attemptNo = row.attempts.length + 1;
    const won = await move(tx, row, ['approved'], { status: 'running' }, 'claim', null, { startBy: { gt: now } });
    if (!won) return { claimed: false as const, reason: 'approved' as const, action: toView(await load(tx, botId, id)) };

    const attempt = await tx.botActionAttempt.create({
      data: { requestId: id, attemptNo, idempotencyKey: id, leaseExpiresAt: new Date(now.getTime() + seconds(input.leaseSeconds ?? DEFAULTS.leaseSeconds)) },
    });
    return { claimed: true as const, action: toView(await load(tx, botId, id)), attemptId: attempt.id, attemptNo, idempotencyKey: id };
  }, BUSY_WAIT);
}

export const finishSchema = z
  .object({
    attemptId: z.string().trim().min(1).max(100),
    outcome: z.enum(OUTCOMES),
    providerRequestId: z.string().trim().min(1).max(200).nullish(),
    outcomeClass: z.string().trim().min(1).max(60).nullish(),
  })
  .strict();

/**
 * The dispatcher says how the attempt ended. Only what it can prove counts:
 *
 *   succeeded  a valid response confirms it            → done
 *   failed     a response confirms it did not happen   → failed (never replayed on its own)
 *   notSent    proven not to have been dispatched      → approved again, while it is still inside its start window
 *   uncertain  delivery or effect cannot be established → couldn't confirm; never claimed again by itself
 *
 * An HTTP status alone does not decide this; the caller's reading of the tool's own contract does.
 */
export async function finishAttempt(
  botId: string,
  id: string,
  input: z.infer<typeof finishSchema>,
  now: Date = new Date(),
): Promise<ActionView> {
  return prisma.$transaction(async (tx) => {
    const row = await loadHeld(tx, botId, id);
    const attempt = row.attempts.find((a) => a.id === input.attemptId);
    if (!attempt) throw new BotActionError(404, 'attempt_not_found', 'No such attempt');
    if (row.status !== 'running' || attempt.state !== 'claimed') {
      throw new BotActionError(409, 'not_running', 'This attempt is no longer the one running');
    }

    const marked = await tx.botActionAttempt.updateMany({
      where: { id: attempt.id, state: 'claimed' },
      data: { state: input.outcome, finishedAt: now, providerRequestId: input.providerRequestId ?? null, outcomeClass: input.outcomeClass ?? null },
    });
    if (marked.count !== 1) throw new BotActionError(409, 'not_running', 'This attempt is no longer the one running');

    const lapsed = !row.startBy || row.startBy <= now;
    // What it was approved for ended while it ran (`endWhat`): not sent means not sent again
    const ended = ENDED_WHILE_RUNNING.find((reason) => reason === attempt.outcomeClass);
    const next: Prisma.BotActionRequestUncheckedUpdateManyInput =
      input.outcome === 'succeeded'
        ? { status: 'done', finishedAt: now }
        : input.outcome === 'failed'
          ? { status: 'failed', finishedAt: now }
          : input.outcome === 'uncertain'
            ? { status: 'couldntConfirm' }
            : ended || lapsed
              ? { status: 'closed', closedReason: ended ?? 'stale', finishedAt: now }
              : { status: 'approved' };
    if (!(await move(tx, row, ['running'], next, input.outcome === 'notSent' ? 'unsent' : 'finish', null))) {
      throw new BotActionError(409, 'not_running', 'This attempt is no longer the one running');
    }
    return toView(await load(tx, botId, id));
  }, BUSY_WAIT);
}

/**
 * A person or an authoritative lookup established what happened to a request marked couldn't confirm (for example the
 * destination's own record of the operation). It becomes done or failed; it is never run again.
 */
export async function reconcile(
  botId: string,
  id: string,
  input: { outcome: 'succeeded' | 'failed' },
  now: Date = new Date(),
): Promise<ActionView> {
  return prisma.$transaction(async (tx) => {
    const row = await load(tx, botId, id);
    if (row.status !== 'couldntConfirm') throw new BotActionError(409, 'not_unconfirmed', 'This action is not waiting to be confirmed');
    const ok = await move(tx, row, ['couldntConfirm'], { status: input.outcome === 'succeeded' ? 'done' : 'failed', finishedAt: now }, 'reconcile', null);
    if (!ok) throw new BotActionError(409, 'not_unconfirmed', 'This action is not waiting to be confirmed');
    return toView(await load(tx, botId, id));
  }, BUSY_WAIT);
}

/**
 * Housekeeping for one bot, safe to run any time and as often as wanted:
 * - cards that waited too long close as expired, approvals nobody started close as stale;
 * - a run whose claim ran out (the dispatcher died) becomes couldn't confirm. The action may have happened, so it is
 *   never claimed again by itself.
 */
export async function sweep(botId: string, now: Date = new Date()): Promise<{ expired: number; stale: number; unconfirmed: number }> {
  return prisma.$transaction(async (tx) => {
    await holdApp(tx, botId, null);
    const counts = { expired: 0, stale: 0, unconfirmed: 0 };

    // Both kinds in one pass: waiting ones and then approved ones would be two orders, not one
    const lapsed = await tx.botActionRequest.findMany({
      where: { botId, OR: [{ status: 'waiting', reviewExpiresAt: { lte: now } }, { status: 'approved', startBy: { lte: now } }] },
      orderBy: CARD_ORDER,
    });
    for (const row of lapsed) if (await closeIfLapsed(tx, row, now)) counts[row.status === 'waiting' ? 'expired' : 'stale'] += 1;

    const running = await tx.botActionRequest.findMany({
      where: { botId, status: 'running', attempts: { some: { state: 'claimed', leaseExpiresAt: { lte: now } } } },
      include: { attempts: true },
      orderBy: CARD_ORDER,
    });
    for (const row of running) {
      const attempt = row.attempts.find((a) => a.state === 'claimed');
      if (!attempt) continue;
      const over = { id: attempt.id, state: 'claimed', leaseExpiresAt: { lte: now } };
      const unsure = { state: 'uncertain', finishedAt: now };
      // What an end of approvals marked it with (`endWhat`) stays; one nothing marked says its lease ran out. Each write reads the row as it is then
      let marked = await tx.botActionAttempt.updateMany({ where: { ...over, outcomeClass: null }, data: { ...unsure, outcomeClass: 'lease_expired' } });
      if (marked.count === 0) marked = await tx.botActionAttempt.updateMany({ where: over, data: unsure });
      if (marked.count === 1 && (await move(tx, row, ['running'], { status: 'couldntConfirm' }, 'finish', null))) counts.unconfirmed += 1;
    }
    return counts;
  }, BUSY_WAIT);
}

/* ------------------------------ remembered approvals ------------------------------ */

export const grantLookupSchema = z
  .object({
    requesterKey: z.string().trim().min(1).max(400),
    conversationKey: z.string().trim().min(1).max(400),
    connectionRef: z.string().trim().min(1).max(200).nullish(),
    toolName: z.string().trim().min(1).max(255),
    heading: z.enum(HEADINGS),
    toolFingerprint: z.string().trim().min(1).max(128),
    policyRevision: z.number().int().min(1),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();

/**
 * The remembered approval that covers this call, if one does: same asker, conversation, connection, tool as reviewed,
 * policy revision and heading, still inside both its idle and absolute time, not revoked, and the arguments fit what it
 * allows. Deleting or sending is never covered. Finding one does not renew it; only the asker's own message does (`touchGrants`).
 */
export async function findGrant(
  botId: string,
  input: z.infer<typeof grantLookupSchema>,
  now: Date = new Date(),
): Promise<{ grantId: string; scope: RememberScope } | null> {
  if (input.heading === 'deletesOrSends') return null;
  const candidates = await prisma.$transaction(async (tx) => {
    // A new sign-in being saved is waited for: no approval of the old one is answered beside it
    await holdApp(tx, botId, input.connectionRef ?? null);
    return tx.botActionGrant.findMany({
      where: {
        botId,
        requesterKey: input.requesterKey,
        conversationKey: input.conversationKey,
        connectionRef: input.connectionRef ?? null,
        toolName: input.toolName,
        heading: input.heading,
        toolFingerprint: input.toolFingerprint,
        policyRevision: input.policyRevision,
        revokedAt: null,
        idleExpiresAt: { gt: now },
        absoluteExpiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });
  }, BUSY_WAIT);
  for (const grant of candidates) {
    const scope = rememberScopeSchema.safeParse(grant.scope);
    if (scope.success && argumentsFitScope(input.arguments, scope.data)) return { grantId: grant.id, scope: scope.data };
  }
  return null;
}

/**
 * The asker sent a message to the bot in this conversation: their remembered approvals there stay alive another idle
 * period, never past their absolute end. Bot events and other people's messages do not call this.
 */
export async function touchGrants(
  botId: string,
  input: { requesterKey: string; conversationKey: string },
  now: Date = new Date(),
): Promise<{ renewed: number }> {
  const grants = await prisma.botActionGrant.findMany({
    where: { botId, ...input, revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } },
  });
  let renewed = 0;
  for (const grant of grants) {
    const idleEnd = new Date(now.getTime() + minutes(grant.idleMinutes));
    const next = idleEnd < grant.absoluteExpiresAt ? idleEnd : grant.absoluteExpiresAt;
    // Still alive when it is written, not only when it was read: an approval that ended in between is not brought back
    const done = await prisma.botActionGrant.updateMany({
      where: { id: grant.id, revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } },
      data: { idleExpiresAt: next },
    });
    renewed += done.count;
  }
  return { renewed };
}

export const REVOKE_REASONS = ['ask_again', 'signed_out', 'connection_changed', 'policy_changed', 'lost_permission', 'left'] as const;

/** Why a person who manages the bot ended remembered approvals from its Approvals page (not a reason the bot server sends). */
export const ENDED_BY_MANAGER = 'ended_by_manager';

export const revokeSchema = z
  .object({
    requesterKey: z.string().trim().min(1).max(400),
    conversationKey: z.string().trim().min(1).max(400).nullish(),
    reason: z.enum(REVOKE_REASONS),
  })
  .strict();

/**
 * End the asker's remembered approvals for this bot (in one conversation, or all of theirs) because they asked to be
 * asked again, signed out, the connection or policy changed, they lost permission, or they left. Requests still
 * waiting from them close too when they left or signed out. The same order as `endWhat`, for the same reason: the Apps'
 * rows are held, then cards are closed, then approvals revoked, so a tap made at the same moment leaves neither alive.
 */
export async function revokeGrants(
  botId: string,
  input: z.infer<typeof revokeSchema>,
  now: Date = new Date(),
): Promise<{ revoked: number }> {
  const where = { botId, requesterKey: input.requesterKey, ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}) };
  return prisma.$transaction(async (tx) => {
    await holdApp(tx, botId, null);
    await holdToEnd(tx, Prisma.sql`"bot_id" = ${botId}`);
    if (input.reason === 'left' || input.reason === 'signed_out') await closeOpenCards(tx, where, 'revoked', 'revoke', now, input.requesterKey);
    const done = await tx.botActionGrant.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: now, revokedReason: input.reason } });
    return { revoked: done.count };
  }, BUSY_WAIT);
}

/** Why a Brick's remembered approvals ended when its owner deleted it (game #1996). Not a reason the bot server sends. */
export const ENDED_BY_DELETE = 'brick_deleted';

/** Why a remembered approval ended when the app it was for was taken away from a Brick or disconnected (game #2001). */
export const ENDED_BY_APP_REMOVED = 'app_removed';

/** Why a remembered approval or a card ended when the App it is for was signed in again, or given another key. */
export const ENDED_BY_SIGN_IN = 'signed_in_again';

/** What a run that was already started is marked with (its attempt's `outcomeClass`, until it finishes) when what it was approved for ends. */
const ENDED_WHILE_RUNNING = ['revoked', ENDED_BY_SIGN_IN] as const;

/**
 * Ends what `where` covers, inside the caller's transaction, the Apps' rows already held. Cards that wait or were approved and not started are
 * closed FIRST and remembered approvals revoked after: a tap that got its card before it was closed has saved its "allow more" by then, so it
 * is revoked too. A run already started keeps its own record, and is marked: the last step before a send refuses it (`endedSinceAllowed`), and if
 * it was not sent it is not tried again (`finishAttempt`).
 */
async function endWhat(
  db: Db,
  where: { botId: string } | { connectionRef: { in: string[] } },
  closedReason: (typeof ENDED_WHILE_RUNNING)[number],
  grantReason: string,
  now: Date,
): Promise<{ grants: number; requests: number }> {
  const requests = await closeOpenCards(db, where, closedReason, 'revoke', now);
  const grants = await db.botActionGrant.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: now, revokedReason: grantReason } });
  // One at a time, in the cards' order, as the sweep takes them: in an order of the database's own the two could wait for each other
  const running = await db.botActionAttempt.findMany({ where: { state: 'claimed', request: { ...where, status: 'running' } }, select: { id: true }, orderBy: { requestId: 'asc' } });
  for (const { id } of running) await db.botActionAttempt.updateMany({ where: { id, state: 'claimed' }, data: { outcomeClass: closedReason } });
  return { grants: grants.count, requests };
}

/**
 * Everything a bot was allowed ends now (game #1996, a Brick its owner deletes): every remembered approval of it is
 * revoked, and every card of it that waits, or was approved and has not started, is closed. None of them comes back when
 * the Brick does: after Undo the next change asks again. A request that is already running is left to finish its own
 * record, so an action whose outcome is not known is never sent a second time (see BotActionAttempt).
 */
export async function endAllApprovals(db: Db, botId: string, now: Date = new Date()): Promise<{ grants: number; requests: number }> {
  await holdToEnd(db, Prisma.sql`"bot_id" = ${botId}`);
  return endWhat(db, { botId }, 'revoked', ENDED_BY_DELETE, now);
}

/**
 * An app that a Brick used is taken away from it, or disconnected (game #2001): every remembered approval for it ends, and every
 * card for it that waits, or was approved and has not started, is closed, so nothing a person said yes to before can still send
 * or change anything through it. `serverIds` are the Brick's rows for the app, which is what the bot server names a connection
 * by (`connectionRef`). A request already running keeps its own record, as with a deleted Brick.
 */
export async function endApprovalsForServers(db: Db, serverIds: string[], now: Date = new Date()): Promise<{ grants: number; requests: number }> {
  if (serverIds.length === 0) return { grants: 0, requests: 0 };
  await holdToEnd(db, Prisma.sql`"id" IN (${Prisma.join(serverIds)})`);
  return endWhat(db, { connectionRef: { in: serverIds } }, 'revoked', ENDED_BY_APP_REMOVED, now);
}

/**
 * An App is signed in again by a person, or given another key: it may be another account than the one a card named. Every remembered
 * approval for it ends and every card for it that waits, or was approved and has not started, is closed, so nothing asked before runs
 * after. Call it inside the transaction that saves the new sign-in. A renewal of the same sign-in (a refreshed token) is not one.
 * `connectionId` covers every Brick that uses the connection; `serverId` is a Brick's own server.
 */
export async function endApprovalsForSignIn(db: Db, target: { connectionId: string } | { serverId: string }, now: Date = new Date()): Promise<void> {
  const serverIds = 'serverId' in target ? [target.serverId] : (await db.botMcpServer.findMany({ where: { connectionId: target.connectionId }, select: { id: true } })).map((row) => row.id);
  if (serverIds.length === 0) return;
  await holdToEnd(db, Prisma.sql`"id" IN (${Prisma.join(serverIds)})`);
  await endWhat(db, { connectionRef: { in: serverIds } }, ENDED_BY_SIGN_IN, ENDED_BY_SIGN_IN, now);
}

/**
 * Whether what this call was let through by ended since (a new sign-in, another key, the App taken away, "ask again"). Asked at the last
 * server step before a send, AFTER the credential it would use was read, so a sign-in saved later cannot be the one used.
 * A call from a card: `callId` is the attempt's id, sometimes with more after a colon (one call reaching several Apps, or tried again).
 * A call an "allow more" let through is looked at only when `allowedBy` names those approvals (the bot server's `x-allowed-by-grant`, which
 * a later game change sends): every one of them must then still be alive. A call with neither a card nor a named approval is never ended.
 */
export async function endedSinceAllowed(botId: string, callId: string | null | undefined, allowedBy: string[] = []): Promise<boolean> {
  const id = callId?.split(':')[0];
  const attempt = id ? await prisma.botActionAttempt.findFirst({ where: { id, request: { botId } }, select: { request: { select: { connectionRef: true } } } }) : null;
  const grantIds = [...new Set(allowedBy)];
  if (!attempt && grantIds.length === 0) return false;
  const grants = grantIds.length > 0 ? await prisma.botActionGrant.findMany({ where: { botId, id: { in: grantIds } }, select: { connectionRef: true } }) : [];
  // In order, as `holdToEnd` takes them
  const apps = [...new Set([attempt?.request.connectionRef, ...grants.map((grant) => grant.connectionRef)])].sort();
  return prisma.$transaction(async (tx) => {
    for (const app of apps) await holdApp(tx, botId, app ?? null);
    if (grantIds.length > 0) {
      const now = new Date();
      const alive = await tx.botActionGrant.count({ where: { botId, id: { in: grantIds }, revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } } });
      if (alive !== grantIds.length) return true;
    }
    // A card's call goes only while its attempt is still running and unmarked. One that is over (reported as unsure when the bot's patience
    // ran out, swept after its lease, reported as not sent) is never marked by an end of approvals, so whatever is still held here does not go
    return !!attempt && !(await tx.botActionAttempt.findFirst({ where: { id, state: 'claimed', OR: [{ outcomeClass: null }, { outcomeClass: { notIn: [...ENDED_WHILE_RUNNING] } }] }, select: { id: true } }));
  }, BUSY_WAIT);
}

/** What the Brick is told when a send is refused for that. */
export const ENDED_SINCE_WORDS = 'Nothing was sent: this App was signed in again, or changed, or the OK the person gave has ended. Ask them again.';

/** One remembered approval that is still alive, as the bot's Approvals page lists it ("Allowed more right now"). */
export interface ActiveGrantView {
  id: string;
  /**
   * Who it was made for, by name, when Orbit knows the person; null when it does not (the page then says "Someone"). Only the
   * name: the key the game names them by can be their email, which the people who manage the bot must not see.
   */
  person: { name: string | null; isGuest: boolean };
  toolName: string;
  /** The tool's own title as its server gave it, when the bot has such a tool; null otherwise. */
  toolTitle: string | null;
  heading: ActionHeading;
  connectionRef: string | null;
  /** What it allows: `fixed` fields stay as approved (like the team), `varies` fields may be different each time. */
  scope: RememberScope;
  createdAt: Date;
  /** It ends here unless the asker sends another message... */
  idleExpiresAt: Date;
  /** ...and here at the latest. */
  absoluteExpiresAt: Date;
}

/** Every remembered approval of this bot that is not revoked and inside both its times, newest first. The card's own content is never included; the values that stay fixed (`scope.fixed`) are. */
export async function listActiveGrants(botId: string, now: Date = new Date()): Promise<ActiveGrantView[]> {
  const rows = await prisma.botActionGrant.findMany({
    where: { botId, revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } },
    orderBy: { createdAt: 'desc' },
  });
  const people = new Map<string, { name: string | null; isGuest: boolean }>();
  const titles = new Map<string, string | null>();
  if (rows.length > 0) {
    // Names and titles for the list only, for people who manage this bot (they already see who chats with it)
    // The game names a signed-in person by their uuid or by their email (lib/user-identifier.ts): find them by either
    const keys = [...new Set(rows.map((row) => row.requesterKey))];
    for (const user of await prisma.user.findMany({
      where: { OR: [{ uuid: { in: keys } }, { email: { in: keys } }] },
      select: { uuid: true, email: true, name: true, isGuest: true },
    })) {
      const person = { name: user.name?.trim() || null, isGuest: user.isGuest };
      if (user.email && !people.has(user.email)) people.set(user.email, person);
      people.set(user.uuid, person);
    }
    for (const tool of await prisma.botMcpTool.findMany({ where: { server: { botId }, name: { in: [...new Set(rows.map((row) => row.toolName))] } }, select: { name: true, title: true } })) {
      if (!titles.get(tool.name)) titles.set(tool.name, tool.title?.trim() || null);
    }
  }
  const views: ActiveGrantView[] = [];
  for (const row of rows) {
    const scope = rememberScopeSchema.safeParse(row.scope);
    if (!scope.success) continue;
    views.push({
      id: row.id,
      person: people.get(row.requesterKey) ?? { name: null, isGuest: false },
      toolTitle: titles.get(row.toolName) ?? null,
      toolName: row.toolName,
      heading: row.heading as ActionHeading,
      connectionRef: row.connectionRef ?? null,
      scope: scope.data,
      createdAt: row.createdAt,
      idleExpiresAt: row.idleExpiresAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
    });
  }
  return views;
}

/**
 * "End all" on the Approvals page: every remembered approval of this bot ends, so the next change asks again. Cards that
 * are waiting are left alone, and so is everything already ended.
 */
export async function endAllGrants(botId: string, now: Date = new Date()): Promise<{ ended: number }> {
  const done = await prisma.botActionGrant.updateMany({
    where: { botId, revokedAt: null, idleExpiresAt: { gt: now }, absoluteExpiresAt: { gt: now } },
    data: { revokedAt: now, revokedReason: ENDED_BY_MANAGER },
  });
  return { ended: done.count };
}
