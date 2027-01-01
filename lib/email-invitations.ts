/**
 * Invitations to a universe by email. They are their own rows, apart from invitations to an account, so nothing the
 * inviter sees ever says whether an address has one. The person opens the emailed link, signs in with that exact
 * address, and from then on it shows with their other invitations. Accepting is always a press of its own.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { EmailInvitation, Prisma, PrismaClient } from '@prisma/client';
import { after } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { derivedKey } from '@/lib/encryption';
import { sendEmail } from '@/lib/email-send';
import type { EmailSettings } from '@/lib/email-settings';
import { invitationEmail } from '@/lib/email-invitation-words';
import { inviteRefusal } from '@/lib/invite-grant';
import { notifyInvitation } from '@/lib/push-messages';
import { accessFor } from '@/lib/role-access';
import { PLAY_URL } from '@/lib/play-origin';
import { joinUniverse } from '@/lib/universe-members';

type Db = PrismaClient | Prisma.TransactionClient;

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
export const emailAddress = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** Keyed, so a copy of the table can't be matched against a list of known addresses. */
export const emailHash = (email: string) => createHmac('sha256', derivedKey('email-address')).update(normalizeEmail(email)).digest('hex');

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

/** The signature in the "don't email me" and report links: good for as long as the email is kept. */
export function linkSignature(purpose: 'opt-out' | 'report', value: string): string {
  return createHmac('sha256', derivedKey('email-links')).update(`${purpose}\n${value}`).digest('base64url');
}
export function signedLink(purpose: 'opt-out' | 'report', value: string, signature: string): boolean {
  const expected = Buffer.from(linkSignature(purpose, value));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function orbitUrl(): string {
  const base = (process.env.NEXT_PUBLIC_API_URL || process.env.ADMIN_API_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('Orbit’s own address (NEXT_PUBLIC_API_URL) is not set');
  return base;
}

/** The link in the email opens the game, which signs them in and opens the invitation. The token stays in the fragment. */
export const invitationLink = (token: string) => `${PLAY_URL.replace(/\/+$/, '')}/#emailInvite=${token}`;

export const isExpired = (invitation: { expiresAt: Date }, now = new Date()) => invitation.expiresAt <= now;

const DAY_MS = 24 * 60 * 60 * 1000;

export class LimitReached extends Error {
  constructor(public readonly limit: 'you' | 'universe' | 'address') {
    super(limit);
  }
}

/** What the inviter reads. The address one says nothing about whether it has an account. */
export const LIMIT_WORDS: Record<LimitReached['limit'], string> = {
  you: 'You have sent as many invitations as one person can in a day. Try again tomorrow.',
  universe: 'This universe has sent as many invitations as it can in a day. Try again tomorrow.',
  address: 'That address has had as many invitation emails as it can in a day. Try again tomorrow.',
};

/**
 * Counts this send against the last 24 hours and writes it down, or refuses. One at a time, so two presses at once
 * can't both take the last place.
 */
async function takeSend(tx: Prisma.TransactionClient, send: { inviterId: string; universeId: string; email: string }, settings: EmailSettings) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('email-invitation-sends', 0))`;
  const since = { createdAt: { gt: new Date(Date.now() - DAY_MS) } };
  const hash = emailHash(send.email);
  const [byYou, byUniverse, toAddress] = await Promise.all([
    tx.emailSend.count({ where: { ...since, inviterId: send.inviterId } }),
    tx.emailSend.count({ where: { ...since, universeId: send.universeId } }),
    tx.emailSend.count({ where: { ...since, emailHash: hash } }),
  ]);
  if (byYou >= settings.perInviterPerDay) throw new LimitReached('you');
  if (byUniverse >= settings.perUniversePerDay) throw new LimitReached('universe');
  if (toAddress >= settings.perAddressPerDay) throw new LimitReached('address');
  await tx.emailSend.create({ data: { inviterId: send.inviterId, universeId: send.universeId, emailHash: hash } });
}

type Ready = EmailSettings & { apiKey: string; from: string };

/**
 * Runs once the answer has gone, so how long sending takes tells the inviter nothing about the address. Outside a
 * request (tests) there is no answer to wait for, and it runs now.
 */
async function afterAnswer(work: () => Promise<void>): Promise<void> {
  const run = () => work().catch((error) => console.error('[EmailInvitation] After the answer:', error));
  try {
    after(run);
  } catch {
    await run();
  }
}

/** Someone whose sign-in address is this one, checked, also gets the usual in-app invitation at once. */
async function showToAccount(invitation: EmailInvitation): Promise<void> {
  // An address that reported an invitation hears nothing more, in the app either
  const opted = await prisma.emailOptOut.findUnique({ where: { emailHash: emailHash(invitation.email) } });
  if (opted && opted.source !== 'link') return;
  const found = await prisma.user.findMany({
    // The sign-in service's own spelling is kept on the account. A case-blind match reads _ and % as wildcards, so
    // they are escaped, and the address is compared again below.
    where: { signInEmail: { equals: invitation.email.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' }, signInEmailVerified: true },
    select: { id: true, signInEmail: true },
  });
  const accounts = found.filter((user) => normalizeEmail(user.signInEmail ?? '') === invitation.email);
  // Two accounts with one checked address: neither is guessed at, and the link decides
  if (accounts.length !== 1) return;
  const taken = await prisma.emailInvitation.updateMany({
    where: { id: invitation.id, status: 'pending', claimedByUserId: null },
    data: { claimedByUserId: accounts[0].id },
  });
  if (taken.count !== 1) return;
  const universe = await prisma.universe.findUniqueOrThrow({ where: { id: invitation.universeId }, select: { id: true, name: true } });
  notifyInvitation(accounts[0], universe);
}

/** In the app for whoever has the address, and by email. Sent again, someone who already has it in the app is not told twice. */
async function showAndDeliver(invitation: EmailInvitation, token: string, settings: Ready, arabic: boolean): Promise<void> {
  // Showing it in the app never stands in the way of the email
  await showToAccount(invitation).catch((error) => console.error('[EmailInvitation] Not shown in the app:', error));
  await deliverOrMark(invitation, token, settings, arabic);
}

/** The answer has already gone, so anything that stops the email is written on the row, where the inviter sees it. */
async function deliverOrMark(invitation: EmailInvitation, token: string, settings: Ready, arabic: boolean): Promise<void> {
  try {
    await deliver(invitation, token, settings, arabic);
  } catch (error) {
    console.error('[EmailInvitation] Not delivered:', error);
    await prisma.emailInvitation.updateMany({
      where: { id: invitation.id, tokenHash: invitation.tokenHash },
      data: { deliveryFailedAt: new Date() },
    });
  }
}

/** Sends the email for a row that already holds this token's hash. A failure is kept on the row, never thrown. */
async function deliver(invitation: EmailInvitation, token: string, settings: Ready, arabic: boolean): Promise<void> {
  // An address that asked not to be emailed gets nothing, and the row looks like any sent one: the inviter is not told
  const optedOut = await prisma.emailOptOut.findUnique({ where: { emailHash: emailHash(invitation.email) } });
  let messageId: string | null = null;
  let failed = false;
  if (!optedOut) {
    const [universe, inviter] = await Promise.all([
      prisma.universe.findUniqueOrThrow({ where: { id: invitation.universeId }, select: { name: true } }),
      prisma.user.findUniqueOrThrow({ where: { id: invitation.invitedByUserId }, select: { name: true } }),
    ]);
    // The address is not in the link, so it never reaches a server's logs
    const hash = emailHash(invitation.email);
    const optOut = `h=${hash}&s=${linkSignature('opt-out', hash)}`;
    const report = `i=${invitation.id}&s=${linkSignature('report', invitation.id)}`;
    const sent = await sendEmail(settings.apiKey, {
      from: settings.from,
      to: invitation.email,
      ...invitationEmail({
        arabic,
        inviter: inviter.name,
        universe: universe.name,
        message: invitation.message,
        email: invitation.email,
        expiresAt: invitation.expiresAt,
        viewUrl: invitationLink(token),
        optOutUrl: `${orbitUrl()}/email/stop?${optOut}`,
        reportUrl: `${orbitUrl()}/email/report?${report}`,
      }),
      optOutUrl: `${orbitUrl()}/api/email/stop?${optOut}`,
      key: `invitation/${invitation.id}/${invitation.tokenHash.slice(0, 32)}`,
    });
    if (sent.ok) messageId = sent.id;
    else {
      failed = true;
      console.error('[EmailInvitation] Not sent:', sent.reason);
    }
  }
  // Only while this token is still the row's: a later "Send again" keeps its own answer
  await prisma.emailInvitation.updateMany({
    where: { id: invitation.id, tokenHash: invitation.tokenHash },
    data: { providerMessageId: messageId, deliveryFailedAt: failed ? new Date() : null },
  });
}

export async function createEmailInvitation(
  input: {
    universeId: string;
    email: string;
    inviterId: string;
    roleIds: string[];
    worlds: { allWorlds: boolean; worldIds: string[] };
    message: string | null;
  },
  settings: Ready,
  arabic = false,
): Promise<EmailInvitation> {
  const token = newToken();
  const invitation = await prisma.$transaction(async (tx) => {
    await takeSend(tx, input, settings);
    // An expired one makes way: an address has one waiting invitation per universe
    await tx.emailInvitation.updateMany({
      where: { universeId: input.universeId, email: input.email, status: 'pending', expiresAt: { lte: new Date() } },
      data: { status: 'cancelled' },
    });
    return tx.emailInvitation.create({
      data: {
        universeId: input.universeId,
        email: input.email,
        invitedByUserId: input.inviterId,
        roleIds: input.roleIds,
        allWorlds: input.worlds.allWorlds,
        worldIds: input.worlds.worldIds,
        message: input.message,
        tokenHash: tokenHash(token),
        expiresAt: new Date(Date.now() + settings.expiryDays * DAY_MS),
      },
    });
  });
  await afterAnswer(() => showAndDeliver(invitation, token, settings, arabic));
  return invitation;
}

/** A new link (the old one stops working) and a new expiry, in the name of whoever sends it again. */
export async function sendAgain(
  invitation: EmailInvitation,
  inviterId: string,
  settings: Ready,
  worlds: { worldIds: string[] },
  arabic = false,
): Promise<boolean> {
  const token = newToken();
  const next = await prisma.$transaction(async (tx) => {
    await takeSend(tx, { inviterId, universeId: invitation.universeId, email: invitation.email }, settings);
    const changed = await tx.emailInvitation.updateMany({
      where: { id: invitation.id, status: 'pending' },
      data: {
        tokenHash: tokenHash(token),
        invitedByUserId: inviterId,
        worldIds: worlds.worldIds,
        sentAt: new Date(),
        expiresAt: new Date(Date.now() + settings.expiryDays * DAY_MS),
        providerMessageId: null,
        deliveryFailedAt: null,
      },
    });
    return changed.count === 1 ? tx.emailInvitation.findUniqueOrThrow({ where: { id: invitation.id } }) : null;
  });
  if (!next) return false;
  await afterAnswer(() => showAndDeliver(next, token, settings, arabic));
  return true;
}

export type Claim =
  | { ok: true; id: string }
  | { ok: false; why: 'gone' | 'expired' }
  | { ok: false; why: 'other_address' | 'unverified'; email: string };

/**
 * Who a signed-in person is to an invitation: only the exact sign-in address, checked by the sign-in service, counts.
 * The link alone is not enough, because an email can be forwarded and an address typed at sign-up without proof.
 */
async function addressStanding(db: Db, userId: string, email: string): Promise<'ok' | 'other_address' | 'unverified'> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { signInEmail: true, signInEmailVerified: true } });
  if (!user?.signInEmail || normalizeEmail(user.signInEmail) !== email) return 'other_address';
  return user.signInEmailVerified ? 'ok' : 'unverified';
}

/** Whether the sign-in service says it checks addresses at all. Until it does, nobody could accept an invitation. */
export async function signInConfirmsAddresses(): Promise<boolean> {
  return !!(await prisma.user.findFirst({ where: { signInEmailVerified: true }, select: { id: true } }));
}

/** Ties the invitation a link names to the person signed in, when their checked sign-in address is the invited one. */
export async function claimByToken(token: string, userId: string): Promise<Claim> {
  const invitation = await prisma.emailInvitation.findUnique({ where: { tokenHash: tokenHash(token) } });
  if (!invitation || invitation.status === 'cancelled' || invitation.status === 'rejected') return { ok: false, why: 'gone' };
  if (invitation.status === 'accepted') {
    return invitation.claimedByUserId === userId ? { ok: true, id: invitation.id } : { ok: false, why: 'gone' };
  }
  if (isExpired(invitation)) return { ok: false, why: 'expired' };
  const standing = await addressStanding(prisma, userId, invitation.email);
  if (standing !== 'ok') return { ok: false, why: standing, email: invitation.email };
  await prisma.emailInvitation.updateMany({ where: { id: invitation.id, status: 'pending' }, data: { claimedByUserId: userId } });
  return { ok: true, id: invitation.id };
}

/** At sign-in: when the sign-in service says it checked the address, its invitations show without the link. */
export async function claimForVerifiedAddress(userId: string, email: string): Promise<void> {
  await prisma.emailInvitation.updateMany({
    where: { email: normalizeEmail(email), status: 'pending', claimedByUserId: null, expiresAt: { gt: new Date() } },
    data: { claimedByUserId: userId },
  });
}

/** The invitations a person has opened and not answered yet. */
export function waitingFor(userId: string) {
  return { claimedByUserId: userId, status: 'pending', expiresAt: { gt: new Date() } } satisfies Prisma.EmailInvitationWhereInput;
}

/** The invitation with this id, if this person opened it. */
export function openedBy(id: string, userId: string) {
  return prisma.emailInvitation.findFirst({ where: { id, claimedByUserId: userId } });
}

/** The world an invitation to a universe is shown with: the first one it names, else the universe's oldest. */
export async function shownWorldId(db: Db, invitation: { universeId: string; allWorlds: boolean; worldIds: string[] }): Promise<string | null> {
  const world = await db.world.findFirst({
    where: { universeId: invitation.universeId, ...(invitation.allWorlds ? {} : { id: { in: invitation.worldIds } }) },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  return world?.id ?? null;
}

export type Accepted =
  | { ok: true; notGiven: string[] }
  | { ok: false; why: 'answered' | 'expired' | 'invalid' | 'other_address' | 'unverified' };

/** The worlds it names that still exist: a deleted one is left out, as for invitations to an account. */
export async function stillThere(db: Db, invitation: { universeId: string; allWorlds: boolean; worldIds: string[] }) {
  if (invitation.allWorlds) return { allWorlds: true, worldIds: [] as string[] };
  const found = await db.world.findMany({ where: { universeId: invitation.universeId, id: { in: invitation.worldIds } }, select: { id: true } });
  const ids = new Set(found.map((world) => world.id));
  return { allWorlds: false, worldIds: invitation.worldIds.filter((id) => ids.has(id)) };
}

/**
 * Accepting: the invited address again, and whoever invited must still be allowed to offer exactly this (a role or
 * world may be gone, or they may have lost the right since).
 */
export async function acceptEmailInvitation(invitation: EmailInvitation, userId: string): Promise<Accepted> {
  if (invitation.status !== 'pending') return { ok: false, why: 'answered' };
  if (isExpired(invitation)) return { ok: false, why: 'expired' };
  return prisma.$transaction(async (tx): Promise<Accepted> => {
    const standing = await addressStanding(tx, userId, invitation.email);
    if (standing !== 'ok') return { ok: false, why: standing };
    const worlds = await stillThere(tx, invitation);
    if (!worlds.allWorlds && worlds.worldIds.length === 0) return { ok: false, why: 'invalid' };
    const access = await accessFor(tx, invitation.universeId, { id: invitation.invitedByUserId });
    if (!access || (await inviteRefusal(tx, invitation.universeId, access, invitation.roleIds, worlds))) {
      return { ok: false, why: 'invalid' };
    }
    const taken = await tx.emailInvitation.updateMany({
      where: { id: invitation.id, status: 'pending' },
      data: { status: 'accepted', respondedAt: new Date() },
    });
    if (taken.count !== 1) return { ok: false, why: 'answered' };
    const notGiven = await joinUniverse(tx, {
      universeId: invitation.universeId,
      userId,
      worlds,
      roles: invitation.roleIds.map((roleId) => ({ roleId, scope: worlds })),
    });
    return { ok: true, notGiven: notGiven.map((role) => role.name) };
  });
}
