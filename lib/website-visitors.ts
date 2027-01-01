import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Prisma, type WebsiteBrick, type WebsiteReply } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { derivedKey } from '@/lib/encryption';
import { artifactBucket } from '@/lib/artifact-storage';
import { providerPayload } from '@/lib/ai-provider-payload';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { getServerLimits, getUniverseAiReplyLimits, keyReplyLimits, servedLimits, type ServedLimits } from '@/lib/bot-limits';
import { windowStart } from '@/lib/reply-limits';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { runningExtra } from '@/lib/meter-grants';
import { kindInfo, isTypedEndpoint } from '@/lib/ai-key-kinds';
import { recheckIfDue } from '@/lib/ai-key-health';
import { modelSupportsVision, servedModel } from '@/lib/ai-key-model-list';
import { WebsiteError, pagesOf, visitorLabel, websiteProblem, botServerUrl } from '@/lib/website-brick';
import { COUNTS_AS_REPLY, websiteReportKey } from '@/lib/counted-replies';
import { quoted, withoutHidden } from '@/lib/visitor-words';

/**
 * The website Brick (item 73), its visitors' side. A visitor has no account. Their browser holds a random token and Orbit keeps
 * only its hash. Unlike the Brick for guests (which keeps totals only, never what was said), what a website visitor writes IS
 * kept here, so it follows them on Safari and the owner can read it, for the months the owner set, and they can delete it.
 *
 * The browser asks the bot server for a reply; the bot server asks this file first (`claimTurn`), which counts before any
 * model runs, and tells it what came of it (`finishTurn`). The owner's chats, memory, files, Apps and instructions are never read
 * here.
 *
 * What the limits count (WebsiteReply, WebsiteCount) holds no words and outlives a deleted chat, so deleting resets no limit.
 */

/** The same caps as the Brick for guests (game `GuestBrickService`): files with one message, one file, all of them together. */
export const FILES_MAX = 10;
export const FILE_BYTES_MAX = 15 * 1024 * 1024;
export const TURN_BYTES_MAX = 40 * 1024 * 1024;
const MB = 1024 * 1024;
/** The most messages of one chat that are read back at once, the newest ones. */
const CHAT_MESSAGES = 500;

/** The bytes of chat one message to the team carries, newest lines first (the game's cap for a carried chat, a chat event's size). */
const TEAM_CHAT_BYTES = 20_000;

const HOUR = 3_600_000;
const SEND_LEASE_MS = 60_000;
/** How long the outbox keeps trying a send that never finished. */
const HANDOFF_TRIED_MS = 7 * 24 * 60 * 60 * 1000;
/** Longer than a reply can take to be written and closed. */
const LOST_REPLY_MS = 15 * 60_000;
/** How old an upload that never finished is when the sweep gives its space back. Far longer than any one upload takes. */
const UNFINISHED_UPLOAD_MS = HOUR;

export type Lang = 'en' | 'ar';
export const langOf = (value: unknown): Lang => (typeof value === 'string' && value.toLowerCase().startsWith('ar') ? 'ar' : 'en');

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The address a visitor came from, as limits keep it: keyed hash, and an IPv6 address by its /64 (one home or phone). */
export function hashIp(ip: string): string {
  let address = ip.trim().toLowerCase() || 'unknown';
  if (isIPv6(address) && !address.includes('.')) {
    const [head, tail = ''] = address.split('::');
    const front = head ? head.split(':') : [];
    const back = tail ? tail.split(':') : [];
    const full = [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back];
    address = full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':');
  }
  return createHmac('sha256', derivedKey('website-visitor-address')).update(address).digest('hex');
}

// ---------------------------------------------------------------------------------------------------------------------
// Visitors' files: private, encrypted before they reach the bucket
// ---------------------------------------------------------------------------------------------------------------------

export interface VisitorFiles {
  put(id: string, bytes: Buffer): Promise<void>;
  get(id: string): Promise<Buffer>;
  remove(ids: string[]): Promise<void>;
}

const objectKey = (id: string) => `website-visitors/${id}`;

export function sealBytes(bytes: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivedKey('website-visitor-file'), iv);
  const sealed = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]);
}

export function openBytes(sealed: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', derivedKey('website-visitor-file'), sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}

export const bucketFiles: VisitorFiles = {
  async put(id, bytes) {
    const { s3, bucket } = artifactBucket();
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey(id), Body: sealBytes(bytes), ContentType: 'application/octet-stream' }));
  },
  async get(id) {
    const { s3, bucket } = artifactBucket();
    const found = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey(id) }));
    if (!found.Body) throw new WebsiteError('That file is gone.', 404);
    return openBytes(Buffer.from(await found.Body.transformToByteArray()));
  },
  async remove(ids) {
    if (ids.length === 0) return;
    const { s3, bucket } = artifactBucket();
    for (let start = 0; start < ids.length; start += 1000) {
      const result = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: ids.slice(start, start + 1000).map((id) => ({ Key: objectKey(id) })), Quiet: true } }));
      if (result.Errors?.length) throw new Error(`The bucket would not remove ${result.Errors.length} visitor file(s)`);
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// The bubble
// ---------------------------------------------------------------------------------------------------------------------

type WithVisitorLimit = WebsiteBrick & { perVisitorReplies: number; perVisitorSeconds: number };

function hasVisitorLimit(website: WebsiteBrick | null): website is WithVisitorLimit {
  return !!website?.perVisitorReplies && !!website.perVisitorSeconds;
}

async function liveWebsite(siteKey: unknown) {
  if (typeof siteKey !== 'string' || !/^pub_[A-Za-z0-9_-]{8,32}$/.test(siteKey)) return null;
  const website = await prisma.websiteBrick.findUnique({
    where: { siteKey },
    include: { bot: { select: { id: true, name: true, enabled: true, deletedAt: true, ownerId: true, characterTextureId: true, aiProviderRef: true, aiModel: true, maxReplyTokens: true, maxSteps: true, owner: { select: { name: true, uuid: true, matrixChatId: true } } } } },
  });
  if (!hasVisitorLimit(website) || (await websiteProblem(website, website.bot))) return null;
  return website;
}

type Live = NonNullable<Awaited<ReturnType<typeof liveWebsite>>>;

const companyOf = (website: Live) => website.companyName || website.bot.owner?.name || website.bot.name;

/** What the loader and the panel need to draw, only for a site on the list. Anything else gets nothing. */
export async function publicConfig(siteKey: unknown, site: unknown) {
  const website = await liveWebsite(siteKey);
  if (!website || typeof site !== 'string' || !website.sites.includes(site)) return null;
  return {
    name: website.bot.name,
    company: companyOf(website),
    hello: website.hello,
    questions: website.questions,
    link: website.linkLabel && website.linkUrl ? { label: website.linkLabel, url: website.linkUrl } : null,
    privacyUrl: website.privacyUrl,
    filesOn: takesFiles(website),
    keepMonths: website.keepMonths,
    botServerUrl: botServerUrl(),
  };
}

/** Files are taken only while the owner has them on and has said how much space they may take. */
const takesFiles = (website: Pick<WebsiteBrick, 'filesOn' | 'fileMbPerVisitor' | 'fileMbTotal'>) => website.filesOn && !!website.fileMbPerVisitor && !!website.fileMbTotal;

/** The sites whose pages may hold the panel: the response header of the panel's page (frame-ancestors). */
export async function allowedSites(siteKey: unknown): Promise<string[]> {
  const website = await liveWebsite(siteKey);
  return website?.sites ?? [];
}

/** "Start chatting": the first thing kept about a visitor. */
export async function startVisitor(input: { siteKey: unknown; site: unknown; lang: unknown; ip: string }, now: Date = new Date()): Promise<{ token: string }> {
  const website = await liveWebsite(input.siteKey);
  if (!website || typeof input.site !== 'string' || !website.sites.includes(input.site)) throw new WebsiteError('Not found', 404);
  const ipHash = hashIp(input.ip);
  // New chats from one address are limited like its replies, so a fresh chat is no way round the limit
  const since = new Date(now.getTime() - website.perVisitorSeconds * 1000);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:ip:${ipHash}`}))`);
    if ((await tx.websiteCount.count({ where: { botId: website.botId, kind: 'chat', ipHash, createdAt: { gt: since } } })) >= website.perVisitorReplies) {
      throw new WebsiteError('Try again later.', 429, 'slow_down');
    }
    const token = randomBytes(32).toString('base64url');
    const { id } = await tx.websiteVisitor.create({ data: { botId: website.botId, tokenHash: sha256(token), site: input.site as string, ipHash, lang: langOf(input.lang), createdAt: now, lastAt: now } });
    await tx.websiteCount.create({ data: { id: `chat:${id}`, botId: website.botId, kind: 'chat', visitorId: id, ipHash, createdAt: now } });
    return { token };
  });
}

async function visitorFor(website: { botId: string }, token: unknown) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const visitor = await prisma.websiteVisitor.findUnique({ where: { tokenHash: sha256(token) } });
  return visitor && visitor.botId === website.botId ? visitor : null;
}

async function websiteAndVisitor(siteKey: unknown, token: unknown) {
  const website = await liveWebsite(siteKey);
  const visitor = website ? await visitorFor(website, token) : null;
  if (!website || !visitor) throw new WebsiteError('That chat is gone.', 404, 'chat_gone');
  return { website, visitor };
}

/** A visitor's own chat, for a panel opened again. Reading and deleting work while the website is off too. */
async function ownChat(siteKey: unknown, token: unknown) {
  const website = typeof siteKey === 'string' ? await prisma.websiteBrick.findUnique({ where: { siteKey }, select: { botId: true } }) : null;
  const visitor = website ? await visitorFor(website, token) : null;
  if (!visitor) throw new WebsiteError('That chat is gone.', 404, 'chat_gone');
  return visitor;
}

export async function visitorChat(siteKey: unknown, token: unknown) {
  const visitor = await ownChat(siteKey, token);
  const [messages, handoffs] = await Promise.all([
    prisma.websiteMessage.findMany({ where: { visitorId: visitor.id }, orderBy: { createdAt: 'desc' }, take: CHAT_MESSAGES }),
    prisma.websiteHandoff.findMany({ where: { visitorId: visitor.id }, orderBy: { createdAt: 'desc' } }),
  ]);
  const latest = handoffs.find((one) => !one.againOf);
  const { arrived, missed } = filesAtTeam(handoffs, new Date());
  return {
    messages: messages.reverse().map((message) => ({ from: message.sender, text: message.text, files: (message.files as { id: string; name: string }[] | null) ?? [], at: message.createdAt.toISOString() })),
    handoff: latest ? { requestId: latest.requestId, state: latest.state, question: latest.question, at: latest.createdAt.toISOString() } : null,
    sentToTeam: handoffs.some((one) => one.state === 'received'),
    // Which of their files the team has too, and which they ticked that never got there
    sentFiles: arrived,
    missedFiles: missed,
  };
}

type Missed = { id: string; why: 'too_big' | 'not_sent'; again?: string };
type Sent = { requestId: string; state: string; fileIds: string[]; missed: Prisma.JsonValue; againOf: string | null; createdAt: Date };

const missedOf = (one: { missed: Prisma.JsonValue }): Missed[] => (Array.isArray(one.missed) ? (one.missed as unknown as Missed[]) : []);

/** Whether the send trying a file once more may still get it there: after the outbox gave up on it, the visitor may add it again. */
const stillTrying = (send: { state: string; createdAt: Date } | null | undefined, now: Date) => send?.state === 'pending' && now.getTime() - send.createdAt.getTime() < HANDOFF_TRIED_MS;

/** What of a visitor's ticked files is in the team's chat, and what is not and can be added again. `handoffs` newest first. */
function filesAtTeam(handoffs: Sent[], now: Date) {
  const received = handoffs.filter((one) => one.state === 'received');
  const arrived = new Set(received.flatMap((one) => one.fileIds.filter((id) => !missedOf(one).some((missed) => missed.id === id))));
  const missed = new Map<string, { id: string; why: Missed['why']; requestId: string; sending: boolean }>();
  for (const one of received) {
    if (one.againOf) continue;
    for (const { id, why, again } of missedOf(one)) {
      if (!arrived.has(id) && !missed.has(id)) missed.set(id, { id, why, requestId: one.requestId, sending: !!again && stillTrying(handoffs.find((other) => other.requestId === again), now) });
    }
  }
  return { arrived: [...arrived], missed: [...missed.values()] };
}

/**
 * Takes out of the bucket the objects of files whose row is gone (the database queues them in the same transaction as the
 * delete, however it happens). One that cannot be removed stays queued for the next hour's sweep.
 */
export async function removeQueuedFiles(files: VisitorFiles = bucketFiles, only?: string[]): Promise<void> {
  for (;;) {
    const queued = await prisma.websiteFileRemoval.findMany({
      // A row the database has just queued carries its own clock, rounded to a millisecond: it can read as a moment ahead of ours
      where: { queuedAt: { lte: new Date(Date.now() + 1000) }, ...(only ? { fileId: { in: only } } : {}) },
      orderBy: { queuedAt: 'asc' },
      take: 1000,
      select: { fileId: true, queuedAt: true, againAt: true },
    });
    if (queued.length === 0) return;
    const ids = queued.map((one) => one.fileId);
    try {
      await files.remove(ids);
    } catch (error) {
      // To the back of the queue, so one that keeps failing never holds up the rest
      await prisma.websiteFileRemoval.updateMany({ where: { fileId: { in: ids } }, data: { queuedAt: new Date() } });
      throw error;
    }
    // A file whose upload had not finished can still land after this, also when the server writing it stops before it can say so:
    // its record stays, to be removed once more when no upload can still be running
    const now = new Date();
    const later = queued.filter((one) => one.againAt && one.againAt > now);
    for (const { fileId, queuedAt, againAt } of later) {
      await prisma.websiteFileRemoval.updateMany({ where: { fileId, queuedAt }, data: { queuedAt: againAt! } });
    }
    // Only the rows as they were read: one queued again meanwhile (its upload has just landed) is removed once more
    const done = queued.filter((one) => !later.includes(one));
    if (done.length) await prisma.websiteFileRemoval.deleteMany({ where: { OR: done.map(({ fileId, queuedAt }) => ({ fileId, queuedAt })) } });
    if (queued.length < 1000) return;
  }
}

/** Puts objects on the removal queue, or back at its end when they are there already, so a removal running now keeps them. */
async function queueRemoval(id: string) {
  const queuedAt = new Date();
  await prisma.websiteFileRemoval.upsert({ where: { fileId: id }, create: { fileId: id, queuedAt }, update: { queuedAt } });
}

/** Removes now; a bucket that does not answer is left to the sweep. */
async function removeSoon(files: VisitorFiles, ids: string[]) {
  if (ids.length === 0) return;
  await removeQueuedFiles(files, ids).catch((error) => console.error('[WebsiteBrick] Could not remove visitor files yet:', error instanceof Error ? error.message : 'unknown'));
}

/** "Delete this chat": the chat, its files and Universe's copy of what was sent. What reached the team's chat stays there. */
export async function deleteVisitorChat(siteKey: unknown, token: unknown, files: VisitorFiles = bucketFiles) {
  const visitor = await ownChat(siteKey, token);
  const kept = await prisma.websiteFile.findMany({ where: { visitorId: visitor.id }, select: { id: true } });
  await prisma.websiteVisitor.deleteMany({ where: { id: visitor.id } });
  await removeSoon(files, kept.map((file) => file.id));
  return { deleted: true };
}

/** The bytes the files of one visitor (this chat, or this address) and of all visitors take, apart from the one named. */
async function fileSpace(tx: Prisma.TransactionClient, botId: string, visitorId: string, ipHash: string, except: string) {
  const [mine, all] = await Promise.all([
    tx.websiteFile.aggregate({ where: { id: { not: except }, visitor: { botId }, OR: [{ visitorId }, { ipHash }] }, _sum: { size: true } }),
    tx.websiteFile.aggregate({ where: { id: { not: except }, visitor: { botId } }, _sum: { size: true } }),
  ]);
  return { mine: mine._sum.size ?? 0, all: all._sum.size ?? 0 };
}

const noRoom = () => new WebsiteError('No more files can be added here.', 413, 'no_room');
const tooBig = () => new WebsiteError('That file is too large.', 413, 'too_big');

/**
 * Before a byte of a file is read: the chat, files being on, how many this visitor added lately and the space the owner gave.
 * Holds a row of `declared` bytes (the request's own length) so uploads running at once are counted too.
 */
export async function reserveVisitorFile(input: { siteKey: unknown; token: unknown; declared: number; ip: string }, now: Date = new Date()) {
  const { website, visitor } = await websiteAndVisitor(input.siteKey, input.token);
  if (!takesFiles(website)) throw new WebsiteError('Files are off here.', 403, 'files_off');
  if (input.declared <= 0 || input.declared > FILE_BYTES_MAX) throw tooBig();
  const ipHash = hashIp(input.ip);
  const since = new Date(now.getTime() - website.perVisitorSeconds * 1000);
  const id = randomUUID();
  const space = { visitor: website.fileMbPerVisitor! * MB, all: website.fileMbTotal! * MB };
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${website.botId}`}))`);
    // As many files in the owner's window from one chat or address as messages, and never less than one message can carry
    const recent = await tx.websiteCount.count({ where: { botId: website.botId, kind: 'file', createdAt: { gt: since }, OR: [{ visitorId: visitor.id }, { ipHash }] } });
    if (recent >= Math.max(FILES_MAX, website.perVisitorReplies)) throw new WebsiteError('Try again later.', 429, 'slow_down');
    const used = await fileSpace(tx, website.botId, visitor.id, ipHash, id);
    if (used.mine + input.declared > space.visitor || used.all + input.declared > space.all) throw noRoom();
    await tx.websiteFile.create({ data: { id, visitorId: visitor.id, ipHash, name: 'file', type: 'application/octet-stream', size: input.declared, createdAt: now } });
    await tx.websiteCount.create({ data: { id: `file:${id}`, botId: website.botId, kind: 'file', visitorId: visitor.id, ipHash, createdAt: now } });
  });
  return { id, botId: website.botId, visitorId: visitor.id, ipHash, space };
}

export type FileHold = Awaited<ReturnType<typeof reserveVisitorFile>>;

/** A file that never made it: its row goes, and whatever of it reached the bucket. */
export async function releaseVisitorFile(id: string, files: VisitorFiles = bucketFiles) {
  await prisma.websiteFile.deleteMany({ where: { id } });
  await queueRemoval(id);
  await removeSoon(files, [id]);
}

export async function storeVisitorFile(hold: FileHold, input: { name: string; type: string; bytes: Buffer }, files: VisitorFiles = bucketFiles) {
  const { id } = hold;
  const name = withoutHidden(input.name).slice(0, 255) || 'file';
  const type = (input.type || 'application/octet-stream').slice(0, 255);
  const size = input.bytes.byteLength;
  try {
    if (size === 0 || size > FILE_BYTES_MAX) throw tooBig();
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${hold.botId}`}))`);
      const used = await fileSpace(tx, hold.botId, hold.visitorId, hold.ipHash, id);
      if (used.mine + size > hold.space.visitor || used.all + size > hold.space.all) throw noRoom();
      await tx.websiteFile.updateMany({ where: { id }, data: { name, type, size } });
    });
    try {
      await files.put(id, input.bytes);
      // The chat may have been deleted while the bytes were on their way: then what was just stored goes too
      if (!(await prisma.websiteFile.updateMany({ where: { id }, data: { stored: true } })).count) throw new WebsiteError('That chat is gone.', 404, 'chat_gone');
    } catch (error) {
      if (error instanceof WebsiteError) throw error;
      // Our side failed, so it is not counted against them
      await prisma.websiteCount.deleteMany({ where: { id: `file:${id}` } });
      if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'storage_not_configured') throw new WebsiteError('Files can’t be taken right now.', 503, 'no_storage');
      throw error;
    }
  } catch (error) {
    await releaseVisitorFile(id, files);
    throw error;
  }
  return { id, name, type, size };
}

export async function addVisitorFile(
  input: { siteKey: unknown; token: unknown; name: string; type: string; bytes: Buffer; ip: string },
  files: VisitorFiles = bucketFiles,
  now: Date = new Date(),
) {
  const hold = await reserveVisitorFile({ siteKey: input.siteKey, token: input.token, declared: input.bytes.byteLength, ip: input.ip }, now);
  return storeVisitorFile(hold, input, files);
}

/** Whether there is work that needs this file now: a message to the team still to be sent with it, or a reply being written to it. */
async function fileInUse(visitorId: string, id: string): Promise<boolean> {
  if (await prisma.websiteHandoff.findFirst({ where: { visitorId, state: 'pending', fileIds: { has: id } }, select: { requestId: true } })) return true;
  const writing = await prisma.websiteReply.findMany({ where: { visitorId, finishedAt: null }, select: { turnId: true } });
  if (writing.length === 0) return false;
  const said = await prisma.websiteMessage.findMany({ where: { visitorId, sender: 'visitor', turnId: { in: writing.map((one) => one.turnId) } }, select: { files: true } });
  return said.some((one) => (one.files as { id: string }[] | null)?.some((file) => file.id === id));
}

/**
 * The bytes of a visitor's file, for the bot server (to read it, or to put it in the team's chat). Only while there is that work
 * for it: the bot server's token alone does not open every file a visitor ever added.
 */
export async function visitorFileBytes(id: string, files: VisitorFiles = bucketFiles) {
  const row = await prisma.websiteFile.findUnique({ where: { id } });
  if (!row || !(await fileInUse(row.visitorId, row.id))) throw new WebsiteError('That file is gone.', 404);
  return { name: row.name, type: row.type, bytes: await files.get(row.id) };
}

async function filesOfVisitor(visitorId: string, named: string[]) {
  // One file named twice is one file, in the size as in what is sent
  const ids = [...new Set(named)];
  if (ids.length === 0) return [];
  const rows = await prisma.websiteFile.findMany({ where: { visitorId, id: { in: ids } } });
  if (rows.length !== ids.length) throw new WebsiteError('One of those files is gone. Add it again.', 404, 'file_gone', { files: ids.filter((id) => !rows.some((row) => row.id === id)) });
  if (rows.reduce((sum, row) => sum + row.size, 0) > TURN_BYTES_MAX) throw new WebsiteError('Those files are too large together.', 413, 'too_big');
  return ids.map((id) => rows.find((row) => row.id === id)!);
}

// ---------------------------------------------------------------------------------------------------------------------
// Replies
// ---------------------------------------------------------------------------------------------------------------------

/** Which limit stopped a visitor's reply. `resetsAt` only when that limit has a time to give. */
export type WebsiteLimit = { kind: 'visitor' | 'total' | 'owner' | 'unavailable'; resetsAt: string | null };

/**
 * The database holds no NUL character and no half of a two-part character: left in, keeping the words fails, and the same request
 * fails again each time it is sent.
 */
const storable = (value: unknown) => (typeof value === 'string' ? value.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '\uFFFD') : value);
/** The first `chars` of a text, never ending on half a character. */
const firstChars = (text: string, chars: number) => storable(text.slice(0, chars)) as string;

export const turnSchema = z
  .object({
    key: z.string().max(40),
    token: z.string().max(100),
    turnId: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/),
    message: z.preprocess(storable, z.string().max(200_000)),
    files: z.array(z.string().uuid()).max(FILES_MAX).default([]),
    ip: z.string().max(100).default(''),
  })
  .strict();

/** The reply that would be `count + 1` of `limit` in the last `ms`: allowed, or when the oldest one leaves the window. */
async function slidingLimit(tx: Prisma.TransactionClient, where: Prisma.WebsiteReplyWhereInput, limit: number, ms: number, now: Date): Promise<string | null> {
  const since = new Date(now.getTime() - ms);
  const counted = { ...where, givenBack: false, createdAt: { gt: since } };
  const used = await tx.websiteReply.count({ where: counted });
  if (used < limit) return null;
  // The one whose leaving makes room again: the limit-th newest
  const oldest = await tx.websiteReply.findMany({ where: counted, orderBy: { createdAt: 'desc' }, skip: limit - 1, take: 1, select: { createdAt: true } });
  return new Date((oldest[0]?.createdAt ?? now).getTime() + ms).toISOString();
}

/**
 * The owner's own Universe AI window, the same one their chats count in (lib/reply-limits.ts), with the website replies being
 * written right now counted too, so many visitors at once never pass it. Null when one more fits.
 */
async function ownerAllowance(tx: Prisma.TransactionClient, ownerId: string, now: Date): Promise<string | null> {
  // Everything here is read on the claim's own connection: claims waiting on its lock can hold every other one in the pool
  const limits = await getUniverseAiReplyLimits(tx);
  const extra = await runningExtra(ownerId, now, tx);
  const perWindow = await repliesPerWindowFor(ownerId, limits.signedIn, now, tx);
  const since = await windowStart(`ua:person:${ownerId}`, limits.windowHours, now, tx);
  if (extra?.noLimit) return null;
  const used = await tx.botsAiUsage.count({ where: { talkedPersonId: ownerId, keyOwnerId: null, AND: [COUNTS_AS_REPLY], greeting: false, imageRead: false, timestamp: { gte: since } } });
  // And the website replies whose usage is not written yet: those being written, and those closed a moment before their report arrives
  const recent = await tx.websiteReply.findMany({
    where: { ownerId, payer: 'universe-ai', givenBack: false, createdAt: { gt: new Date(now.getTime() - 10 * 60_000) } },
    select: { id: true, botId: true },
  });
  const keys = recent.map((reply) => websiteReportKey(reply.botId, `web:${reply.id}`));
  const writing = keys.length ? keys.length - (await tx.botsAiUsage.count({ where: { reportKey: { in: keys } } })) : 0;
  return used + writing < perWindow * (extra?.multiplier ?? 1) ? null : new Date(since.getTime() + limits.windowHours * HOUR).toISOString();
}

type Credentials = ReturnType<typeof providerPayload> & {
  source: 'universe-ai' | 'own-key';
  limits: ServedLimits;
  keyOwnerId?: string;
  keyKind?: string | null;
  keyGroup?: 'own-computer' | 'hosted' | null;
  keyAddressTyped?: boolean;
};

async function universeCredentials(website: Live): Promise<Credentials | null> {
  const provider = await resolveUniverseAiProvider();
  if (!provider) return null;
  const server = await getServerLimits();
  const limits = servedLimits(server.universeAi, server, website.bot);
  return { ...providerPayload(provider), maxTokens: limits.replyTokens, source: 'universe-ai', limits };
}

/**
 * How this website's replies reach their AI: who the owner picked. Their own key follows its own "If this is down" setting
 * (item 2): Universe AI then stands in, on their allowance, or nothing answers.
 */
export async function websiteCredentials(website: Live): Promise<Credentials | null> {
  if (website.payer === 'universe-ai') return universeCredentials(website);
  const key = website.keyId ? await prisma.botsAiProvider.findUnique({ where: { providerId: website.keyId } }) : null;
  if (!key || !key.enabled || !key.ownerId || key.ownerId !== website.bot.ownerId) return null;
  const health = await recheckIfDue(key);
  if (health.downSince) return health.ifDown === 'stop' ? null : universeCredentials(website);
  const onBot = website.bot.aiProviderRef === key.providerId;
  // The Brick's own model when it already runs on this key, else the key's check model
  const model = (onBot ? servedModel(website.bot, key, null) : null) ?? key.model;
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  const server = await getServerLimits();
  const limits = servedLimits(keyReplyLimits(key), server, website.bot);
  return {
    ...providerPayload({ ...key, model, supportsVision: model ? modelSupportsVision(key, model) : key.supportsVision }),
    maxTokens: limits.replyTokens,
    source: 'own-key',
    limits,
    keyOwnerId: key.ownerId,
    keyKind: info?.kind ?? null,
    keyGroup: info?.group ?? null,
    keyAddressTyped: isTypedEndpoint(info, key.endpoint),
  };
}

/** What steers a website reply: only what the owner wrote for visitors. */
export function websiteSteering(website: Pick<WebsiteBrick, 'instructions' | 'notes' | 'pages'> & { name: string; company: string; linkLabel?: string | null; linkUrl?: string | null }, roomChars: number, readChars: number): string {
  const knowledge = [
    website.instructions ? `Instructions from ${website.company}:\n${website.instructions}` : '',
    website.notes.length ? `Notes for visitors:\n${website.notes.map((note) => `- ${note}`).join('\n')}` : '',
    ...pagesOf(website.pages).filter((page) => !page.failed).map((page) => `Public page ${page.url}${page.title ? ` (${page.title})` : ''}:\n${firstChars(page.text, readChars)}`),
    website.linkLabel && website.linkUrl ? `${website.linkLabel}: ${website.linkUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, roomChars);
  return [
    `You are ${website.name}, a helper for ${website.company}, answering a visitor on ${website.company}'s website.`,
    'Answer only from what is written below. If the answer is not there, say you can’t tell and that the visitor can tap “Talk to a person” to pass the question to the team. Never guess, and never promise a reply or a time.',
    'You have no tools and cannot send, book, save or change anything. Never say you did.',
    'Keep answers short and in plain words, in the visitor’s language.',
    knowledge || 'Nothing has been written for visitors yet.',
  ].join('\n\n');
}

export type TurnClaim =
  | {
      allowed: true;
      turnId: string;
      botId: string;
      system: string;
      history: { from: string; text: string }[];
      message: string;
      files: { id: string; name: string; type: string }[];
      credentials: Credentials;
      /** Who the usage report names: the owner, whose allowance or key pays. */
      usageUserId: string;
      /** This attempt at the try: what closes it says which one it was. */
      attempt: string;
    }
  | { allowed: false; limit: WebsiteLimit }
  /** This very try was answered already: the kept answer, at no cost. */
  | { allowed: false; answered: string }
  | { allowed: false; busy: true };

export async function claimTurn(input: z.infer<typeof turnSchema>, now: Date = new Date()): Promise<TurnClaim> {
  const { website, visitor } = await websiteAndVisitor(input.key, input.token);
  const text = input.message.trim();
  if (input.files.length > 0 && !takesFiles(website)) throw new WebsiteError('Files are off here.', 403, 'files_off');
  if (!text && input.files.length === 0) throw new WebsiteError('Write a message first.', 400);
  const attached = await filesOfVisitor(visitor.id, input.files);
  const ownerId = website.bot.ownerId!;

  const credentials = await websiteCredentials(website);
  if (!credentials) return { allowed: false, limit: { kind: 'unavailable', resetsAt: null } };
  const message = firstChars(text, credentials.limits.readChars);
  const ipHash = hashIp(input.ip);
  const payer = credentials.source === 'own-key' ? 'own-key' : 'universe-ai';

  let attempt = '';
  const claim = await prisma.$transaction(async (tx) => {
    // Always the same order (the website, then the owner's window), so two claims never wait on each other in a circle
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${website.botId}`}))`);
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:owner:${ownerId}`}))`);

    if (await tx.websiteReply.findFirst({ where: { turnId: input.turnId, visitorId: { not: visitor.id } }, select: { id: true } })) {
      throw new WebsiteError('That try belongs to another chat.', 409);
    }
    // A try left open far longer than a reply can take was lost with the server that was writing it: it is closed, so it can be asked again
    await tx.websiteReply.updateMany({ where: { turnId: input.turnId, finishedAt: null, createdAt: { lte: new Date(now.getTime() - LOST_REPLY_MS) } }, data: { failed: true, finishedAt: now } });
    // Answered, or being written now. A try that failed may be asked again, and counts again
    if (await tx.websiteReply.findFirst({ where: { turnId: input.turnId, failed: false }, select: { id: true } })) {
      const kept = await tx.websiteMessage.findFirst({ where: { visitorId: visitor.id, turnId: input.turnId, sender: 'brick' } });
      return kept ? ({ allowed: false, answered: kept.text } as const) : ({ allowed: false, busy: true } as const);
    }

    const perVisitor = await slidingLimit(tx, { botId: website.botId, OR: [{ visitorId: visitor.id }, { ipHash }] }, website.perVisitorReplies, website.perVisitorSeconds * 1000, now);
    const total = website.totalReplies && website.totalHours ? await slidingLimit(tx, { botId: website.botId }, website.totalReplies, website.totalHours * HOUR, now) : null;
    const owner = payer === 'universe-ai' ? await ownerAllowance(tx, ownerId, now) : null;
    if (perVisitor || total || owner) {
      // With more than one holding, the visitor is told the latest time, so the time shown is one that works
      const held = [
        ...(perVisitor ? [{ kind: 'visitor' as const, resetsAt: perVisitor }] : []),
        ...(total ? [{ kind: 'total' as const, resetsAt: total }] : []),
        ...(owner ? [{ kind: 'owner' as const, resetsAt: owner }] : []),
      ].sort((a, b) => (a.resetsAt < b.resetsAt ? 1 : -1));
      return { allowed: false, limit: held[0] } as const;
    }

    ({ id: attempt } = await tx.websiteReply.create({ data: { turnId: input.turnId, botId: website.botId, visitorId: visitor.id, ipHash, ownerId, payer, createdAt: now }, select: { id: true } }));
    // The chat keeps what the AI is given: a try asked again with other words or files replaces what was kept for it
    const said = await tx.websiteMessage.findFirst({ where: { visitorId: visitor.id, turnId: input.turnId, sender: 'visitor' }, select: { id: true } });
    const words = { text: message, files: attached.length ? attached.map((file) => ({ id: file.id, name: file.name })) : Prisma.DbNull };
    if (said) await tx.websiteMessage.update({ where: { id: said.id }, data: words });
    else await tx.websiteMessage.create({ data: { visitorId: visitor.id, turnId: input.turnId, sender: 'visitor', ...words, createdAt: now } });
    await tx.websiteVisitor.update({ where: { id: visitor.id }, data: { lastAt: now } });
    return null;
  });
  if (claim) return claim;

  try {
    const earlier = await prisma.websiteMessage.findMany({
      where: { visitorId: visitor.id, OR: [{ turnId: null }, { turnId: { not: input.turnId } }] },
      orderBy: { createdAt: 'desc' },
      take: credentials.limits.messages,
    });
    return {
      allowed: true,
      turnId: input.turnId,
      attempt,
      botId: website.botId,
      system: websiteSteering({ ...website, name: website.bot.name, company: companyOf(website) }, credentials.limits.roomChars, credentials.limits.readChars),
      history: earlier.reverse().map((one) => ({ from: one.sender, text: firstChars(one.text, credentials.limits.readChars) })),
      message,
      files: attached.map((file) => ({ id: file.id, name: file.name, type: file.type })),
      credentials,
      usageUserId: website.bot.owner!.uuid,
    };
  } catch (error) {
    // No call was allowed to start, so the try is not counted and can be sent again at once
    await giveBack({ id: attempt, botId: website.botId, visitorId: visitor.id, ipHash, turnId: input.turnId }, now).catch((failed) =>
      console.error('[WebsiteBrick] Could not give a try back:', failed instanceof Error ? failed.message : 'unknown'),
    );
    throw error;
  }
}

/** `called`: whether the AI provider was called for this try. */
export const finishSchema = z.object({ failed: z.boolean().default(false), text: z.preprocess(storable, z.string().max(200_000).default('')), called: z.boolean().default(true), attempt: z.string().max(64).optional() }).strict();

/** A try that failed before any call was made costs nothing and stops counting. */
async function giveBack(reply: Pick<WebsiteReply, 'id' | 'botId' | 'visitorId' | 'ipHash' | 'turnId'>, now: Date) {
  const { id, botId, visitorId, ipHash, turnId } = reply;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${botId}`}))`);
    const website = await tx.websiteBrick.findUnique({ where: { botId }, select: { perVisitorReplies: true, perVisitorSeconds: true } });
    const kept = website?.perVisitorSeconds
      ? await tx.websiteReply.count({ where: { botId, givenBack: true, createdAt: { gt: new Date(now.getTime() - website.perVisitorSeconds * 1000) }, OR: [{ visitorId }, { ipHash }] } })
      : 0;
    if (website?.perVisitorReplies && website.perVisitorSeconds && kept < website.perVisitorReplies) {
      await tx.websiteReply.updateMany({ where: { id, finishedAt: null }, data: { failed: true, givenBack: true, finishedAt: now } });
      return;
    }
    // Past as many unanswered tries as replies the visitor may get, nothing more of them is kept: what costs nothing is
    // never stored without end
    await tx.websiteReply.deleteMany({ where: { id } });
    if (!(await tx.websiteReply.findFirst({ where: { turnId }, select: { id: true } }))) await tx.websiteMessage.deleteMany({ where: { visitorId, turnId, sender: 'visitor' } });
  });
}

export async function finishTurn(turnId: string, input: z.input<typeof finishSchema>, now: Date = new Date()) {
  const { failed: said, text, called, attempt } = finishSchema.parse(input);
  // A late close of an earlier attempt finds nothing of its own and changes nothing
  const reply = await prisma.websiteReply.findFirst({ where: { turnId, finishedAt: null, ...(attempt ? { id: attempt } : {}) } });
  if (!reply) {
    if (!(await prisma.websiteReply.findFirst({ where: { turnId }, select: { id: true } }))) throw new WebsiteError('Reply not found', 404);
    if (attempt && !said && text.trim()) await keepLateWords(turnId, attempt, text, now);
    return { turnId };
  }
  const failed = said || !text.trim();
  if (failed && !called) {
    await giveBack(reply, now);
    return { turnId };
  }
  // Closed and kept in one step: a try is never left marked answered with no words to show for it
  await prisma.$transaction(async (tx) => {
    const closed = await tx.websiteReply.updateMany({ where: { id: reply.id, finishedAt: null }, data: { failed, finishedAt: now } });
    // A visitor who deleted the chat while it was being written keeps nothing of it
    if (closed.count && !failed && (await tx.websiteVisitor.findUnique({ where: { id: reply.visitorId }, select: { id: true } }))) {
      await tx.websiteMessage.create({ data: { visitorId: reply.visitorId, turnId, sender: 'brick', text, createdAt: now } });
    }
  });
  return { turnId };
}

/**
 * The words of a try that was first closed as failed: a bot server that stopped mid-call closes it from its note of the start, and the
 * words can still arrive after that from the one that had them. Kept only while no other try of the turn is open or answered.
 */
async function keepLateWords(turnId: string, attempt: string, text: string, now: Date) {
  const named = await prisma.websiteReply.findFirst({ where: { id: attempt, turnId }, select: { botId: true } });
  if (!named) return;
  await prisma.$transaction(async (tx) => {
    // The lock a claim takes: a try asked again waits for this, then finds the answer, and this waits for one and finds it open
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${named.botId}`}))`);
    const late = await tx.websiteReply.findFirst({ where: { id: attempt, turnId, failed: true, givenBack: false } });
    if (!late || (await tx.websiteReply.count({ where: { turnId, id: { not: attempt }, OR: [{ finishedAt: null }, { failed: false }] } }))) return;
    const changed = await tx.websiteReply.updateMany({ where: { id: attempt, failed: true }, data: { failed: false } });
    if (changed.count && (await tx.websiteVisitor.findUnique({ where: { id: late.visitorId }, select: { id: true } }))) {
      await tx.websiteMessage.create({ data: { visitorId: late.visitorId, turnId, sender: 'brick', text, createdAt: now } });
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// "Talk to a person"
// ---------------------------------------------------------------------------------------------------------------------

export const handoffSchema = z
  .object({
    key: z.string().max(40),
    token: z.string().max(100),
    requestId: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/),
    question: z.preprocess(storable, z.string().trim().max(4000)),
    email: z.union([z.string().trim().email().max(254), z.literal('')]).default(''),
    // Nothing is attached unless the visitor ticked it
    includeChat: z.boolean().default(false),
    files: z.array(z.string().uuid()).max(FILES_MAX).default([]),
    // Only a file that did not arrive, added once more: which send it was ticked in, and which of its files
    again: z.object({ requestId: z.string().max(80), fileId: z.string().uuid() }).strict().optional(),
    ip: z.string().max(100).default(''),
  })
  .strict()
  .refine((ask) => (ask.again ? ask.files.length === 1 : ask.question.length > 0), { message: 'Not a request' });

export interface Delivery {
  requestId: string;
  botId: string;
  matrixUserId: string;
  text: string;
  transactionId: string;
  files: { id: string; name: string; type: string }[];
  /** The visitor's language, which the team is written to in. */
  lang: Lang;
  /** Which send of this request this is: what comes back says it, so an earlier sender cannot settle a later one's work. */
  attempt: string;
}

export type HandoffAnswer = { state: 'received' | 'refused' | 'pending' } | { state: 'deliver'; delivery: Delivery };

const TEAM_WORDS = {
  en: {
    head: (site: string, who: string) => `A visitor on ${site} asked for a person (${who}).`,
    question: 'Their question',
    email: (email: string) => `Their email, to reply to them: ${email}`,
    noEmail: 'They left no email, so there is no way to reply to them.',
    chat: 'Their chat',
    visitor: 'Visitor',
    files: 'Files they sent',
  },
  ar: {
    head: (site: string, who: string) => `زائر على ${site} طلب التحدث مع شخص (${who}).`,
    question: 'سؤاله',
    email: (email: string) => `بريده الإلكتروني للرد عليه: ${email}`,
    noEmail: 'لم يترك بريدًا إلكترونيًا، فلا توجد طريقة للرد عليه.',
    chat: 'محادثته',
    visitor: 'الزائر',
    files: 'ملفات أرسلها',
  },
} as const;

/**
 * The one message the team gets: the question, only what the visitor ticked, and their email when they left one. Everything
 * the visitor wrote is quoted as written (lib/visitor-words.ts): each message of the chat is its own quote.
 */
export function teamMessage(input: { lang: Lang; site: string; visitorId: string; brick: string; question: string; email: string | null; chat: { from: string; text: string }[]; files: string[] }): string {
  const words = TEAM_WORDS[input.lang];
  const lines: string[] = [];
  let bytes = 0;
  for (let index = input.chat.length - 1; index >= 0; index--) {
    const one = input.chat[index];
    const block = quoted(`${one.from === 'visitor' ? words.visitor : input.brick}: ${one.text}`.slice(0, 2000));
    bytes += Buffer.byteLength(block, 'utf8');
    if (bytes > TEAM_CHAT_BYTES) break;
    lines.unshift(block);
  }
  return [
    words.head(new URL(input.site).host, visitorLabel(input.visitorId)),
    input.question ? `${words.question}:\n${quoted(input.question)}` : '',
    input.email ? words.email(`<${input.email}>`) : words.noEmail,
    lines.length ? `${words.chat}:\n${lines.join('\n\n')}` : '',
    input.files.length ? `${words.files}:\n${quoted(input.files.join('\n'))}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function deliveryFor(requestId: string, attempt: string): Promise<Delivery | null> {
  const row = await prisma.websiteHandoff.findUnique({
    where: { requestId },
    include: { visitor: { include: { website: { include: { bot: { select: { id: true, name: true, enabled: true, deletedAt: true, owner: { select: { matrixChatId: true } } } } } } } } },
  });
  if (!row) return null;
  const { visitor } = row;
  const bot = visitor.website.bot;
  if (!bot.owner?.matrixChatId || bot.deletedAt || !bot.enabled) return null;
  const lang = langOf(visitor.lang);
  const [chat, files] = await Promise.all([
    row.includeChat ? prisma.websiteMessage.findMany({ where: { visitorId: visitor.id, createdAt: { lte: row.createdAt } }, orderBy: { createdAt: 'desc' }, take: CHAT_MESSAGES }) : [],
    row.fileIds.length ? prisma.websiteFile.findMany({ where: { visitorId: visitor.id, id: { in: row.fileIds } } }) : [],
  ]);
  // A send of one file has nothing to say without it
  if (row.againOf && files.length === 0) return null;
  return {
    requestId,
    attempt,
    lang,
    botId: bot.id,
    matrixUserId: bot.owner.matrixChatId,
    text: teamMessage({ lang, site: visitor.site, visitorId: visitor.id, brick: bot.name, question: row.question, email: row.email, chat: chat.reverse().map((one) => ({ from: one.sender, text: one.text })), files: files.map((file) => file.name) }),
    transactionId: `website-handoff:${requestId}`,
    files: files.map((file) => ({ id: file.id, name: file.name, type: file.type })),
  };
}

/** Holds a pending request for one sender. Answers the name of this attempt, or null when another holds it. */
async function lease(requestId: string, now: Date): Promise<string | null> {
  const until = new Date(now.getTime() + SEND_LEASE_MS);
  const held = await prisma.websiteHandoff.updateMany({
    where: { requestId, state: 'pending', OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
    data: { leaseUntil: until },
  });
  return held.count === 1 ? until.toISOString() : null;
}

async function refuse(requestId: string, attempt: string) {
  // Nothing went, so none of what they typed is kept; the row stays so the same request answers the same way. The refusal and
  // the count it gives back are one write: a request left refused is never looked at again
  await prisma.$transaction(async (tx) => {
    const turned = await tx.websiteHandoff.updateMany({
      where: { requestId, state: 'pending', leaseUntil: new Date(attempt) },
      data: { state: 'refused', question: '', email: null, includeChat: false, fileIds: [], leaseUntil: null },
    });
    if (!turned.count) return;
    await tx.websiteCount.deleteMany({ where: { id: { in: [`person:${requestId}`, `again:${requestId}`] } } });
    const row = await tx.websiteHandoff.findUnique({ where: { requestId }, select: { againOf: true } });
    if (row?.againOf) await settleAgain(tx, row.againOf, requestId, null);
  });
}

/**
 * What became of the send that tried one file once more, kept on the send it was ticked in. `outcome`: there (the file is no longer
 * missed), why it is not, or null when nothing went and it can be added again as before.
 */
async function settleAgain(tx: Prisma.TransactionClient, originalId: string, againId: string, outcome: 'there' | Missed['why'] | null) {
  // Two of its files may be tried at once: one writer of the list at a time
  await tx.$executeRaw(Prisma.sql`SELECT 1 FROM "website_handoffs" WHERE "request_id" = ${originalId} FOR UPDATE`);
  const original = await tx.websiteHandoff.findUnique({ where: { requestId: originalId }, select: { missed: true } });
  if (!original) return;
  const missed = missedOf(original).flatMap((one): Missed[] => {
    if (one.again !== againId) return [one];
    return outcome === 'there' ? [] : [{ id: one.id, why: outcome ?? one.why }];
  });
  await tx.websiteHandoff.update({ where: { requestId: originalId }, data: { missed: missed as unknown as Prisma.InputJsonValue } });
}

/**
 * Records a send of only a file that did not arrive. It is not another request for a person, so it takes none of those; it is
 * counted on its own against the same number, so a file that keeps failing cannot be sent without end.
 */
async function recordAgain(
  website: WithVisitorLimit,
  visitorId: string,
  input: z.infer<typeof handoffSchema> & { again: { requestId: string; fileId: string } },
  now: Date,
): Promise<'recorded' | 'pending' | 'refused'> {
  const [file] = await filesOfVisitor(visitorId, input.files);
  const ipHash = hashIp(input.ip);
  const since = new Date(now.getTime() - website.perVisitorSeconds * 1000);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${website.botId}`}))`);
    const original = await tx.websiteHandoff.findFirst({ where: { requestId: input.again.requestId, visitorId, state: 'received', againOf: null } });
    const entry = original && missedOf(original).find((one) => one.id === input.again.fileId);
    if (!original || !entry) return 'refused' as const;
    const earlier = entry.again ? await tx.websiteHandoff.findUnique({ where: { requestId: entry.again }, select: { state: true, createdAt: true } }) : null;
    if (stillTrying(earlier, now)) return 'pending' as const;
    const asked = { botId: website.botId, kind: 'file_again' };
    if ((await tx.websiteCount.count({ where: { ...asked, createdAt: { gt: since }, OR: [{ visitorId }, { ipHash }] } })) >= website.perVisitorReplies) {
      throw new WebsiteError('Try again later.', 429, 'slow_down');
    }
    await tx.websiteCount.create({ data: { id: `again:${input.requestId}`, ...asked, visitorId, ipHash, createdAt: now } });
    await tx.websiteHandoff.create({ data: { requestId: input.requestId, visitorId, question: '', email: original.email, fileIds: [file.id], againOf: original.requestId, createdAt: now } });
    const missed = missedOf(original).map((one) => (one.id === entry.id ? { ...one, again: input.requestId } : one));
    await tx.websiteHandoff.update({ where: { requestId: original.requestId }, data: { missed: missed as unknown as Prisma.InputJsonValue } });
    return 'recorded' as const;
  });
}

/** Records the request (once under its id) and hands the bot server what to put in the team's chat. */
export async function askForPerson(input: z.infer<typeof handoffSchema>, now: Date = new Date()): Promise<HandoffAnswer> {
  const website = await prisma.websiteBrick.findUnique({ where: { siteKey: input.key } });
  const visitor = website ? await visitorFor(website, input.token) : null;
  if (!website || !visitor) throw new WebsiteError('That chat is gone.', 404, 'chat_gone');

  const before = await prisma.websiteHandoff.findUnique({ where: { requestId: input.requestId } });
  if (before && before.visitorId !== visitor.id) throw new WebsiteError('That request belongs to another chat.', 409);
  if (before && before.state !== 'pending') return { state: before.state as 'received' | 'refused' };
  if (!before && input.again) {
    if (!hasVisitorLimit(website) || !(await liveWebsite(input.key))) return { state: 'refused' };
    const recorded = await recordAgain(website, visitor.id, { ...input, again: input.again }, now);
    if (recorded !== 'recorded') return { state: recorded };
  } else if (!before) {
    // A request the team's side turns down: the website is off, or the owner has no chat to get it in
    if (!hasVisitorLimit(website) || !(await liveWebsite(input.key))) return { state: 'refused' };
    const fileIds = (await filesOfVisitor(visitor.id, input.files)).map((file) => file.id);
    const taken = () => new WebsiteError('That request belongs to another chat.', 409);
    const ipHash = hashIp(input.ip);
    const since = new Date(now.getTime() - website.perVisitorSeconds * 1000);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`web:bot:${website.botId}`}))`);
      const there = await tx.websiteHandoff.findUnique({ where: { requestId: input.requestId }, select: { visitorId: true } });
      if (there) {
        if (there.visitorId !== visitor.id) throw taken();
        return;
      }
      // A request id stands for one request for as long as it is counted
      if (await tx.websiteCount.findUnique({ where: { id: `person:${input.requestId}` }, select: { id: true } })) throw taken();
      const asked = { botId: website.botId, kind: 'person' };
      const mine = await tx.websiteCount.count({ where: { ...asked, createdAt: { gt: since }, OR: [{ visitorId: visitor.id }, { ipHash }] } });
      // And all visitors together: as many as the replies the owner allowed them, in the same hours, counted apart
      const all = website.totalReplies && website.totalHours ? await tx.websiteCount.count({ where: { ...asked, createdAt: { gt: new Date(now.getTime() - website.totalHours * HOUR) } } }) : 0;
      if (mine >= website.perVisitorReplies || (website.totalReplies && all >= website.totalReplies)) throw new WebsiteError('Try again later.', 429, 'slow_down');
      // Another website's lock is not ours: of two that reach the same id at once, the second is turned away here
      await tx.websiteCount.create({ data: { id: `person:${input.requestId}`, ...asked, visitorId: visitor.id, ipHash, createdAt: now } });
      await tx.websiteHandoff.create({
        data: { requestId: input.requestId, visitorId: visitor.id, question: input.question, email: input.email || null, includeChat: input.includeChat, fileIds, createdAt: now },
      });
    }).catch((error) => {
      throw error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' ? taken() : error;
    });
  }
  const attempt = await lease(input.requestId, now);
  if (!attempt) return { state: 'pending' };
  const delivery = await deliveryFor(input.requestId, attempt);
  if (!delivery) {
    await refuse(input.requestId, attempt);
    return { state: 'refused' };
  }
  return { state: 'deliver', delivery };
}

export const deliveredSchema = z
  .object({
    outcome: z.enum(['sent', 'refused', 'unsure']),
    attempt: z.string().datetime(),
    eventId: z.string().max(255).optional(),
    // The files that did not get into the team's chat and never will on this send
    missed: z.array(z.object({ id: z.string().max(64), why: z.enum(['too_big', 'not_sent']) }).strict()).max(FILES_MAX).optional(),
  })
  .strict();

/** What the team's side said: the request is "received" only once its message is in their chat. */
export async function reportDelivery(requestId: string, input: z.infer<typeof deliveredSchema>, now: Date = new Date()) {
  const row = await prisma.websiteHandoff.findUnique({ where: { requestId }, select: { state: true, visitorId: true, fileIds: true, againOf: true } });
  if (!row) return { state: 'gone' as const };
  if (row.state !== 'pending') return { state: row.state as 'received' | 'refused' };
  if (input.outcome === 'sent') {
    const missed: Missed[] = (input.missed ?? []).filter((one) => row.fileIds.includes(one.id));
    await prisma.$transaction(async (tx) => {
      const kept = await tx.websiteHandoff.updateMany({
        where: { requestId, state: 'pending' },
        data: { state: 'received', deliveredAt: now, eventId: input.eventId ?? null, leaseUntil: null, ...(missed.length ? { missed: missed as unknown as Prisma.InputJsonValue } : {}) },
      });
      if (!kept.count) return;
      if (row.againOf) await settleAgain(tx, row.againOf, requestId, missed[0]?.why ?? 'there');
      await tx.websiteVisitor.update({ where: { id: row.visitorId }, data: { lastAt: now } });
    });
    return { state: 'received' as const };
  }
  // "Sent" is true whoever says it. Anything else settles only the attempt that says it: a sender whose turn ran out says nothing
  // about the one that holds the request now
  if (input.outcome === 'refused') await refuse(requestId, input.attempt);
  else await prisma.websiteHandoff.updateMany({ where: { requestId, leaseUntil: new Date(input.attempt) }, data: { leaseUntil: null } });
  const after = await prisma.websiteHandoff.findUnique({ where: { requestId }, select: { state: true } });
  return after ? { state: after.state as 'received' | 'refused' | 'pending' } : { state: 'gone' as const };
}

// ---------------------------------------------------------------------------------------------------------------------
// What the bot server still has to say
// ---------------------------------------------------------------------------------------------------------------------

export interface MoreAdded {
  botId: string;
  /** Which ask this answers: said back once the owner is told, so news of an earlier one never clears a later one. */
  requestId: string;
  matrixUserId: string;
  text: string;
  transactionId: string;
}

/** Requests whose first send never finished, and owners to tell that the replies they asked for were added. */
export async function outbox(now: Date = new Date()): Promise<{ handoffs: Delivery[]; told: MoreAdded[] }> {
  const waiting = await prisma.websiteHandoff.findMany({
    where: { state: 'pending', createdAt: { lte: new Date(now.getTime() - SEND_LEASE_MS), gt: new Date(now.getTime() - HANDOFF_TRIED_MS) }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
    orderBy: { createdAt: 'asc' },
    take: 20,
    select: { requestId: true },
  });
  const handoffs: Delivery[] = [];
  for (const { requestId } of waiting) {
    const attempt = await lease(requestId, now);
    if (!attempt) continue;
    const delivery = await deliveryFor(requestId, attempt);
    if (delivery) handoffs.push(delivery);
    else await refuse(requestId, attempt);
  }

  // News that can never be said is dropped: its ask is gone, or its Brick is
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "website_bricks" w SET "asked_request_id" = NULL
    WHERE w."asked_request_id" IS NOT NULL AND (
      NOT EXISTS (SELECT 1 FROM "meter_requests" r WHERE r."id" = w."asked_request_id")
      OR EXISTS (SELECT 1 FROM "bots" b WHERE b."id" = w."bot_id" AND b."deleted_at" IS NOT NULL))`);
  // Only what can be said now takes a place in the round, so those still waiting never hold up the ones behind them
  const answered = await prisma.$queryRaw<{ bot_id: string; asked_request_id: string; asked_lang: string | null; name: string; matrix_chat_id: string }[]>(Prisma.sql`
    SELECT w."bot_id", w."asked_request_id", w."asked_lang", b."name", u."matrix_chat_id"
    FROM "website_bricks" w
    JOIN "meter_requests" r ON r."id" = w."asked_request_id" AND r."answered_at" IS NOT NULL
    JOIN "bots" b ON b."id" = w."bot_id" AND b."deleted_at" IS NULL
    JOIN "users" u ON u."id" = b."owner_id" AND u."matrix_chat_id" <> ''
    ORDER BY r."answered_at"
    LIMIT 200`);
  const told: MoreAdded[] = answered.map((one) => ({
    botId: one.bot_id,
    requestId: one.asked_request_id,
    matrixUserId: one.matrix_chat_id,
    text: one.asked_lang === 'ar' ? `أُضيف المزيد من ردود Universe AI. يعود ${one.name} للرد على زوار موقعك.` : `More Universe AI replies were added. ${one.name} answers visitors on your sites again.`,
    transactionId: `website-more:${one.asked_request_id}`,
  }));
  return { handoffs, told };
}

export async function toldMore(botId: string, requestId: string) {
  await prisma.websiteBrick.updateMany({ where: { botId, askedRequestId: requestId }, data: { askedRequestId: null } });
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// Keeping
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Deletes what is older than each owner's "Keep visitor chats". Counting rows (no words) go after a year, the longest window.
 * One website that fails is reported and the rest are still swept.
 */
export async function sweepWebsiteChats(now: Date = new Date(), files: VisitorFiles = bucketFiles): Promise<{ visitors: number }> {
  let visitors = 0;
  const failed = (what: string) => (error: unknown) => console.error(`[WebsiteBrick] Could not ${what}:`, error instanceof Error ? error.message : 'unknown');
  const websites = await prisma.websiteBrick.findMany({ select: { botId: true, keepMonths: true } });
  for (const { botId, keepMonths } of websites) {
    try {
      const cutoff = new Date(now);
      cutoff.setUTCMonth(cutoff.getUTCMonth() - keepMonths);
      await prisma.websiteMessage.deleteMany({ where: { createdAt: { lt: cutoff }, visitor: { botId } } });
      await prisma.websiteHandoff.deleteMany({ where: { createdAt: { lt: cutoff }, visitor: { botId } } });
      await prisma.websiteFile.deleteMany({ where: { createdAt: { lt: cutoff }, visitor: { botId } } });
      const empty = await prisma.websiteVisitor.deleteMany({ where: { botId, createdAt: { lt: cutoff }, messages: { none: {} }, handoffs: { none: {} }, files: { none: {} } } });
      visitors += empty.count;
    } catch (error) {
      failed('sweep one website')(error);
    }
  }
  // An upload that a restart cut off never said it was stored: its space is given back, and anything of it in the bucket goes
  await prisma.websiteFile.deleteMany({ where: { stored: false, createdAt: { lt: new Date(now.getTime() - UNFINISHED_UPLOAD_MS) } } }).catch(failed('sweep unfinished uploads'));
  const year = { createdAt: { lt: new Date(now.getTime() - 367 * 24 * HOUR) } };
  await prisma.websiteReply.deleteMany({ where: year }).catch(failed('sweep old counts'));
  await prisma.websiteCount.deleteMany({ where: year }).catch(failed('sweep old counts'));
  await removeQueuedFiles(files).catch(failed('remove visitor files'));
  return { visitors };
}
