import { nudgePreviews, pictureFields, requestStill, settlePictures, stagePictures } from './version-previews';
import type { PlayStep } from './artifact-play';
import { artifactCredit, brickCalled } from './artifact-labels';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { checkBotAccess } from '@/lib/bot-access';
import { loadBotPrivacy } from '@/lib/bot-privacy';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { artifactFiles, isNoSuchFile, type ArtifactFiles } from '@/lib/artifact-storage';
import { retakePreviews } from '@/lib/preview-queue';
import { keys as pictureKeys, previewKey, selected, encoded, PICTURE_KEY, pictureKeyFor } from '@/lib/artifact-picture';
import { ancestorsOfLocked, discoverStatus, reconcileDiscover, retireDiscoverOf, setOnDiscover, type DiscoverInput, type DiscoverStatus } from '@/lib/discover';
import { retryOnDeadlock } from '@/lib/deadlock';
import { pageOwners } from '@/lib/discover-credit';
import { observeCommit } from '@/lib/artifact-analytics/observation';
import { recordPublish, wasShown, zoneOf, type PublishEvent } from '@/lib/daily-publishing/record';
import { keepTies, reconcileWork } from '@/lib/daily-publishing/reconcile';
import { getServerLimits } from '@/lib/bot-limits';
import { artifactBytes, artifactMediaBytes, type ArtifactLimits } from '@/lib/bot-limit-values';
import {
  ARTIFACT_KINDS,
  ArtifactError,
  CHANGE_SCOPES,
  GUEST_KEEP_MS,
  MAX_NAME_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  OPEN_SCOPES,
  applyEdits,
  byteLength,
  canAskForChange,
  canOpen,
  checkContent,
  checkVersionRoom,
  cleanLine,
  clipText,
  fileTypeOf,
  hasExpired,
  isJustYou,
  isOneOf,
  isOwner,
  isOpenByLink,
  mediaKeyFor,
  mediaOf,
  mergeMedia,
  newFileKey,
  linkFollowsLatest,
  seesPublishedOnly,
  shownInItsChatTo,
  type ArtifactEdit,
  type ArtifactKind,
  type Asker,
  type ChangeScope,
  type ChatKind,
  type MediaFile,
  type MediaUpload,
  type OpenScope,
} from '@/lib/artifacts';
import {
  MEDIA_POLICY,
  MEDIA_READ_HEADERS,
  drawingPolicy,
  hashOf,
  looksLikeSecret,
  mayShowPage,
  newSecret,
  orbitAddress,
  pagePolicy,
  parseRange,
  passAddress,
  passCookie,
  passCookieValue,
  passFolderAddress,
  passCookieName,
  passLifeMs,
  passRetryMs,
  readCookie,
  sameHash,
} from '@/lib/artifact-pass';
import { withLinkOpener } from '@/lib/page-links';

/**
 * Live artifacts (game #1422, Orbit #622): the list of what bots made for people, the versions of each, and who may
 * open or change them. The bot server calls make, change and read (with the chat the person asked in); the game calls
 * open, versions, share, restore and copy (naming the person and whether they are in the chat).
 */

/** A person as the callers name them. A guest has no account: nothing is kept for them beyond a day. */
export interface Person {
  signedIn: boolean;
  identifier?: string | null;
  name?: string | null;
}

/** A chat, by the id the bot server and the game both use for it. */
export interface Chat {
  kind: ChatKind;
  ref: string;
}

export interface Context {
  files: ArtifactFiles;
  now: Date;
  /** The time it is by now, for a receipt written after slow work; `now` stands when not given. */
  clock?: () => Date;
  /** The artifact limits to apply (#666); read from the super admin's settings when not given. */
  limits?: ArtifactLimits;
}

/** The size, version and media limits a super admin set (#666, #1510, #696). */
async function limitsOf(ctx: Context): Promise<{ maxBytes: number; maxVersions: number; maxMediaBytes: number; maxMediaFiles: number }> {
  const limits = ctx.limits ?? (await getServerLimits()).artifacts;
  return { maxBytes: artifactBytes(limits), maxVersions: limits.versions, maxMediaBytes: artifactMediaBytes(limits), maxMediaFiles: limits.mediaFiles };
}

/** Most artifacts a bot is told about at once. */
const LIST_IN_CHAT_LIMIT = 20;

const defaultContext = (): Context => ({ files: artifactFiles, now: new Date(), clock: () => new Date() });

interface Who extends Asker {
  /** The name to show for the version they asked for. */
  name: string | null;
}

async function resolvePerson(person: Person, inChat: boolean): Promise<Who> {
  const user = person.signedIn && person.identifier ? await findUserByIdentifier(person.identifier) : null;
  const account = user && !user.isGuest ? user : null;
  return { userId: account?.id ?? null, inChat, name: cleanLine(person.name ?? account?.name, MAX_NAME_LENGTH) };
}

const ARTIFACT_INCLUDE = { owner: { select: { name: true } } } as const;
type ArtifactRow = Prisma.ArtifactGetPayload<{ include: typeof ARTIFACT_INCLUDE }>;

async function loadArtifact(id: string, now: Date): Promise<ArtifactRow> {
  const artifact = await prisma.artifact.findUnique({ where: { id }, include: ARTIFACT_INCLUDE });
  // An artifact that has run out is gone for everyone, and a missing one looks the same as one nobody may open
  if (!artifact || hasExpired(artifact, now)) throw new ArtifactError('not_found', 404, 'No such artifact.');
  return artifact;
}

export interface ArtifactView {
  id: string;
  title: string;
  kind: string;
  makerBotId: string;
  makerName: string;
  /** The person who asked for it; null for a guest's. */
  owner: { name: string | null } | null;
  version: number;
  openScope: string;
  changeScope: string;
  /** The kind of chat it was made in; a copy has none. */
  chatKind: string | null;
  copiedFromId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set for a guest's artifact: when it goes. */
  expiresAt: string | null;
  /** What its owner published (game #2115), or null when nothing was published. `available` only where the answer checked. */
  published: { version: number; at: string; available?: boolean } | null;
  /** An older page whose link shows every change right away (Publish round 2): "Every change goes live" until its owner chooses to publish. */
  followsLatest: boolean;
}

/**
 * What one person is shown of an artifact (game #2115): the version, and the title it goes by. Its owner and the people in
 * its chat see the latest version under the title it has now; someone who opens it only by its link sees what the owner
 * published, under the title it had then, and nothing else, not even that a newer version is there.
 */
interface Shown {
  number: number;
  title: string;
  /** The owner's published version is what is shown, so only that version may be opened, listed, copied or read. */
  pinned: boolean;
  /** Someone outside, shown the latest of an older "Every change goes live" page: not told what was asked for or by whom. */
  visitor?: boolean;
}

function shownTo(artifact: ArtifactRow, asker: Asker, requested?: number | null): Shown {
  const latest = { number: requested ?? artifact.latestVersion, title: artifact.title, pinned: false };
  if (!seesPublishedOnly(artifact, asker)) return latest;
  if (artifact.publishedVersion === null) {
    // An older page whose link shows every change keeps doing so until its owner publishes (Publish round 2). Anything else
    // shared by link that is not published is not there for a visitor: never the latest in its place. That is Public with
    // nothing published (game #2115), a page that was never published, and one that was unpublished.
    if (linkFollowsLatest(artifact)) return { ...latest, visitor: true };
    throw new ArtifactError('not_found', 404, 'No such artifact.');
  }
  if (requested != null && requested !== artifact.publishedVersion) throw new ArtifactError('version_not_found', 404, 'No such version.');
  return { number: artifact.publishedVersion, title: artifact.publishedTitle ?? artifact.title, pinned: true };
}

/** The version a person is shown. A published version that is gone is not available, never the latest in its place. */
async function findShown(artifact: ArtifactRow, shown: Shown) {
  try {
    const row = await findVersion(artifact, shown.number);
    await stillShown(artifact, shown);
    return row;
  } catch (error) {
    if (shown.pinned && error instanceof ArtifactError && error.code === 'version_not_found') throw new ArtifactError('not_found', 404, 'No such artifact.');
    throw error;
  }
}

/**
 * A read of the page and the read of its version are two queries. Unpublishing, publishing over an older link and becoming "Just you" move
 * the files in one step with the change itself, so a read that landed between the two could hold the address of the new copy of a page that
 * is no longer there for this person. Asked again after the version was read: if who can open it changed, or what a visitor was shown is no
 * longer what is published, it is not there. A "Just you" page needs no check: no address of it was ever handed out.
 */
async function stillShown(artifact: Pick<ArtifactRow, 'id' | 'openScope'>, shown: Shown): Promise<void> {
  if (isJustYou(artifact)) return;
  const fresh = await prisma.artifact.findUnique({ where: { id: artifact.id }, select: { openScope: true, publishedVersion: true, followsLatest: true } });
  let same = !!fresh && fresh.openScope === artifact.openScope;
  if (fresh && same && shown.pinned) same = fresh.publishedVersion === shown.number;
  if (fresh && same && shown.visitor) same = fresh.publishedVersion === null && linkFollowsLatest(fresh);
  if (!same) throw new ArtifactError('not_found', 404, 'No such artifact.');
}

/**
 * When what a person is shown last changed: the publish time for someone shown the published version (a draft's edits are not theirs to
 * see, not even when they happened), and the artifact's own change time for everyone who sees the latest.
 */
function changedAsShown(artifact: Pick<ArtifactRow, 'updatedAt' | 'publishedAt' | 'createdAt'>, pinned: boolean): Date {
  return pinned ? (artifact.publishedAt ?? artifact.createdAt) : artifact.updatedAt;
}

function viewOf(artifact: ArtifactRow, shown?: Shown): ArtifactView {
  return {
    id: artifact.id,
    title: shown?.title ?? artifact.title,
    kind: artifact.kind,
    makerBotId: artifact.makerBotId,
    makerName: artifact.makerName,
    owner: artifact.ownerId ? { name: artifact.owner?.name ?? null } : null,
    // The latest for everyone but a visitor who is shown the published version: that visitor never learns of a newer one
    version: shown?.pinned ? shown.number : artifact.latestVersion,
    openScope: artifact.openScope,
    changeScope: artifact.changeScope,
    chatKind: artifact.chatKind,
    copiedFromId: artifact.copiedFromId,
    createdAt: artifact.createdAt.toISOString(),
    // A visitor shown the published version is told when it was published, never when the latest (a draft they cannot see) changed
    updatedAt: (shown?.pinned ? changedAsShown(artifact, true) : artifact.updatedAt).toISOString(),
    expiresAt: artifact.expiresAt?.toISOString() ?? null,
    published: artifact.publishedVersion !== null && artifact.publishedAt ? { version: artifact.publishedVersion, at: artifact.publishedAt.toISOString() } : null,
    followsLatest: linkFollowsLatest(artifact),
  };
}

/** A song, image or video a version carries (#1510): the page names it as is ("song.mp3"), it sits beside the page. */
export interface MediaView {
  name: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * A view as someone outside reads it (not the owner, not in the chat: they see only what was published): the person is named
 * only as the link would name them. A guest's page has no owner and stays as it is.
 */
async function asSeenBy<T extends ArtifactView>(view: T, artifact: Pick<ArtifactRow, 'ownerId' | 'chatRef' | 'openScope'>, asker: Asker): Promise<T> {
  if (!artifact.ownerId || !seesPublishedOnly(artifact, asker)) return view;
  return { ...view, owner: { name: await nameShownByLink(artifact.ownerId) } };
}

/** `asSeenBy` for a page of a list: the owners' names are read once for all of it. */
async function allAsSeenBy<T extends ArtifactView>(listed: { artifact: ArtifactRow; view: T }[], asker: Asker): Promise<T[]> {
  const outside = (artifact: ArtifactRow) => (artifact.ownerId && seesPublishedOnly(artifact, asker) ? artifact.ownerId : null);
  const names = await pageOwners(prisma, listed.flatMap(({ artifact }) => outside(artifact) ?? []));
  return listed.map(({ artifact, view }) => {
    const ownerId = outside(artifact);
    return ownerId ? { ...view, owner: { name: names.get(ownerId) ?? null } } : view;
  });
}

export interface VersionView {
  number: number;
  /** The title the artifact had when this version was made; null for a version from before titles were kept. */
  title: string | null;
  /** The last time it was published, for "Was published <time>"; null for one that never was (or was published before this was kept). */
  publishedAt: string | null;
  summary: string | null;
  askedByName: string | null;
  sizeBytes: number;
  createdAt: string;
  media: MediaView[];
  /**
   * Where the file is served from, for the locked box. Null for a "Just you" artifact everywhere but in the answer to its
   * owner opening it: that one address is for that opening only (lib/artifact-pass.ts).
   */
  url: string | null;
  /**
   * When that one address stops working, so a window left open can ask for a new one in time. Only beside the address of
   * one opening; an address of the bucket's never stops, and has none.
   */
  urlExpiresAt?: string;
}

type VersionRow = { pictures?: unknown; line?: string | null; choice?: string; blank?: boolean; number: number; title?: string | null; publishedAt?: Date | null; summary: string | null; askedByName: string | null; sizeBytes: number; createdAt: Date; fileKey: string; media?: unknown };

/** What a bot is told about a version: the same, without the file's address (only the game opens the file). */
export type BotVersionView = Omit<VersionView, 'url'>;

function botVersionView(row: VersionRow, shown?: Shown): BotVersionView {
  return {
    number: row.number,
    // Someone shown the published version is told that version's published title, never one the page had before it was renamed
    title: shown?.pinned ? shown.title : (row.title ?? null),
    publishedAt: row.publishedAt?.toISOString() ?? null,
    // What was asked for, and who asked, is not told to someone who is shown the published version: it is for the owner and the chat
    summary: shown?.pinned || shown?.visitor ? null : row.summary,
    askedByName: shown?.pinned || shown?.visitor ? null : row.askedByName,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
    media: mediaOf(row).map(({ name, contentType, sizeBytes }) => ({ name, contentType, sizeBytes })),
  };
}

function versionView(row: VersionRow, url: string | null, pass?: Pass | null, shown?: Shown): VersionView {
  return { ...botVersionView(row, shown), url, ...(pass && url ? { urlExpiresAt: pass.expiresAt.toISOString() } : {}) };
}

/** One opening of a private artifact: the random part of its address, and when it stops. */
interface Pass {
  token: string;
  expiresAt: Date;
}

/**
 * Where a version's file opens. The bucket's own address, which opens for anyone who has it, is only ever given for an
 * artifact that is not "Just you". A private one has an address only for a pass (one opening by its owner), and a
 * document needs none: it is drawn from its text, which the routes send to its owner alone.
 */
function addressOf(artifact: { openScope: string; kind: string }, row: VersionRow, files: ArtifactFiles, pass?: Pass | null): string | null {
  if (!isJustYou(artifact)) return files.urlFor(row.fileKey);
  if (!pass || artifact.kind === 'markdown') return null;
  return passAddress(pass.token, row.number, artifact.kind as ArtifactKind);
}

/** One opening of a private artifact by its owner: the random part of the address its files are served at for it. */
async function issuePass(artifact: { id: string; kind: string }, userId: string, now: Date): Promise<Pass | null> {
  if (artifact.kind === 'markdown') return null;
  // Asked first: without Orbit's own address there is nowhere to serve it from, and no pass is left behind
  orbitAddress();
  const token = newSecret();
  const expiresAt = new Date(now.getTime() + passLifeMs());
  await prisma.artifactPass.create({ data: { tokenHash: hashOf(token), artifactId: artifact.id, userId, expiresAt } });
  return { token, expiresAt };
}

/** What the person who is looking may do, for the buttons the game shows. */
export interface Rights {
  owner: boolean;
  /** Ask a bot to change it. */
  change: boolean;
  /** Share, and restore an older version: the owner of a kept artifact. */
  manage: boolean;
  /** Make a copy: needs an account. */
  copy: boolean;
  /** In the chat it was made in right now, as the game vouches: the owner's Share menu offers "People in this chat". */
  inChat: boolean;
}

function rightsOf(artifact: ArtifactRow, who: Who, now: Date): Rights {
  const owner = isOwner(artifact, who);
  return {
    owner,
    change: canAskForChange(artifact, who, who.inChat, now),
    manage: owner,
    copy: who.userId !== null,
    // A copy is in no chat, whichever chat it was copied from
    inChat: who.inChat && artifact.chatRef !== null,
  };
}

/**
 * The answer for someone who may not open it. One answer for nearly every case (not there, run out, shared only with its
 * chat), so it tells nobody which. The one exception is a "Just you" artifact asked for from the chat it was made in: its
 * card is in front of that person already, so they are told its owner keeps it private (game #1994).
 */
function cannotOpen(artifact: ArtifactRow, inItsChat: boolean): ArtifactError {
  if (isJustYou(artifact) && inItsChat && artifact.chatRef !== null) return new ArtifactError('kept_private', 404, 'Its owner keeps this one private.');
  return new ArtifactError('not_found', 404, 'No such artifact.');
}

function requireOpen(artifact: ArtifactRow, who: Who, now: Date): void {
  if (!canOpen(artifact, who, now)) throw cannotOpen(artifact, who.inChat);
}

function requireOwner(artifact: ArtifactRow, who: Who): void {
  if (isOwner(artifact, who)) return;
  // Someone who may open it only by its link, and is shown nothing yet (never published, unpublished, or Public with nothing published), is told
  // what they are told for an id that is not there, as when they open it: the id alone must not say that such an artifact exists
  shownTo(artifact, who);
  throw new ArtifactError('owner_only', 403, 'Only the owner can do this.');
}

// ---- The bot server: make, change, read -------------------------------------------------------------------------

interface BotCall {
  botId: string;
  person: Person;
  chat: Chat;
}

/**
 * A call for a reply that other people in the chat read too (game #1993). Such a reply may only take in what all of them
 * may open, so the artifact is asked for as someone in the chat who owns nothing: never a "Just you", and nothing the
 * person has in another chat, unless they pointed at it in front of everyone and it opens by its link.
 */
interface ForEveryoneHere {
  everyoneHere?: boolean | null;
}

/** Who the call asks as: the person, or for a reply everyone here reads, someone in the chat who owns nothing. */
function readerOf(who: Who, input: ForEveryoneHere): Who {
  return input.everyoneHere === true ? { ...who, userId: null } : who;
}

/** What read and change take on top of the call: the artifacts the person themselves pointed at (game #1781). */
interface ReferencingCall extends BotCall, ForEveryoneHere {
  /**
   * Ids of artifacts the person put in their own message (a pasted link) or replied to, as the bot server found them. The
   * only way for a bot to reach another bot's artifact, and only for its owner. Ids a bot or a tool result mentioned are
   * never sent.
   */
  referencedArtifactIds?: string[] | null;
}

/**
 * What every bot call goes through first: the bot exists, the person may use it the way they asked in this chat (the
 * same answer as /api/bots/:id/access), and the bot chat telemetry switch. `hidden` goes back with every answer, so the
 * bot server keeps the artifact's text out of PostHog and Sentry when the bot's chats are hidden. Orbit logs no content.
 */
async function passBotGate(call: BotCall): Promise<{ botName: string; hidden: boolean }> {
  const access = await checkBotAccess({
    botId: call.botId,
    action: call.chat.kind === 'dm' ? 'dm' : 'chat',
    person: { signedIn: call.person.signedIn, identifier: call.person.identifier },
  });
  if (!access) throw new ArtifactError('bot_not_found', 404, 'No such Brick.');
  if (!access.allowed) throw new ArtifactError('not_allowed', 403, access.reason ?? 'This person cannot use this Brick.');
  const [bot, privacy] = await Promise.all([
    prisma.bot.findUnique({ where: { id: call.botId }, select: { name: true } }),
    loadBotPrivacy(call.botId),
  ]);
  if (!bot) throw new ArtifactError('bot_not_found', 404, 'No such Brick.');
  return { botName: bot.name, hidden: privacy?.hidden === true };
}

function inThisChat(artifact: { chatKind: string | null; chatRef: string | null }, chat: Chat): boolean {
  return artifact.chatRef !== null && artifact.chatRef === chat.ref && artifact.chatKind === chat.kind;
}

/**
 * Is this artifact within a bot's reach by id? What was made in this chat, whoever the bot is. Beyond this chat only what the
 * person pointed at (a link in their message, a card they replied to), and the owner's artifacts this bot made. Anything else
 * looks like an artifact that is not there. The rules for a person (open, change) still apply on top: a pasted link opens
 * another person's artifact only when its owner shared it by link, and changing it stays with the chat it was made in.
 */
function inBotsReach(artifact: ArtifactRow, who: Asker, input: ReferencingCall): boolean {
  if (inThisChat(artifact, input.chat)) return true;
  if ((input.referencedArtifactIds ?? []).includes(artifact.id)) return true;
  return isOwner(artifact, who) && artifact.makerBotId === input.botId;
}

export interface MakeInput extends BotCall {
  title: string;
  kind: ArtifactKind;
  content: string;
  summary?: string | null;
  line?: string | null;
  play?: PlayStep[];
  /** Songs, images and videos from the chat for the page to play or show (#1510). */
  media?: MediaUpload[];
}

export interface Made {
  artifact: ArtifactView;
  version: BotVersionView;
  hidden: boolean;
}

/** The media of a new version, in its own folder: what it keeps from an older version (copied) and what was sent (written). */
export interface PlacedMedia {
  files: MediaFile[];
  copies: { from: string; to: string }[];
  uploads: { key: string; body: Uint8Array; contentType: string }[];
}

/** The picture the owner sent for this version, in its two sizes; null when another one is chosen. */
function ownPicture(version:{choice?:string;pictures?:unknown}) {
  const {owncard,ownlink}=pictureKeys(version.pictures);
  return version.choice==='own' && owncard && ownlink ? {owncard,ownlink} : null;
}

async function carryUpload(files:ArtifactFiles,latest:{choice?:string;pictures?:unknown},fileKey:string,media:PlacedMedia) {
  const old=ownPicture(latest);
  if (!old) return {};
  // One that is no longer in the bucket must not stop every later change of the page
  const there=await Promise.all(Object.values(old).map((key)=>files.etag(key).then(()=>true,(error:unknown)=>!isNoSuchFile(error))));
  if (there.includes(false)) return {};
  const pictures:Record<string,string>={};
  for (const slot of ['owncard','ownlink'] as const) {
    const to=previewKey(fileKey,slot);
    pictures[slot]=to;
    media.copies.push({from:old[slot],to});
  }
  return {choice:'own',pictures};
}

/**
 * The owner's line on the version a new one follows, as it is now: they may have changed it while the files were being stored. Asked
 * for after the write that moves the artifact's row on, which an edit in Share waits for (or has landed before).
 */
async function lineToKeep(tx: Prisma.TransactionClient, latest: { artifactId: string; number: number; fileKey: string; choice: string; pictures: unknown }) {
  const now = await tx.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: latest.artifactId, number: latest.number } } });
  // Their own picture was copied as it was read; one they put in its place meanwhile would be left behind
  if (!now || (now.fileKey === latest.fileKey && ownPicture(now)?.owncard !== ownPicture(latest)?.owncard)) {
    throw new ArtifactError('stale_version', 409, 'It changed at the same moment; read it again and send the change on that.');
  }
  return now;
}

/**
 * What the next version offers its owner when the description is theirs (written or cleared): the Brick's new one, kept beside it
 * and shown in Share once. The same words sent again are not a new offer.
 */
function suggestionAfter(kept: { line: string | null; lineEdited: boolean; lineSuggestion: string | null; lineSuggestionSeen: boolean }, sent: string | null | undefined) {
  if (!kept.lineEdited) return {};
  if (sent && sent !== kept.line && sent !== kept.lineSuggestion) return { lineSuggestion: sent, lineSuggestionSeen: false };
  return { lineSuggestion: kept.lineSuggestion, lineSuggestionSeen: kept.lineSuggestionSeen };
}

export function placeMedia(fileKey: string, merged: { keep: MediaFile[]; add: MediaUpload[] }): PlacedMedia {
  const copies = merged.keep.map((file) => ({ from: file.key, to: mediaKeyFor(fileKey, file.name) }));
  const uploads = merged.add.map((upload) => ({ key: mediaKeyFor(fileKey, upload.name), body: upload.body, contentType: upload.contentType }));
  const files = [
    ...merged.keep.map((file) => ({ ...file, key: mediaKeyFor(fileKey, file.name) })),
    ...merged.add.map((upload) => ({ name: upload.name, contentType: upload.contentType, sizeBytes: upload.body.byteLength, key: mediaKeyFor(fileKey, upload.name) })),
  ].sort((a, b) => a.name.localeCompare(b.name));
  return { files, copies, uploads };
}

/**
 * What the log may say about a file: a team copy's file key is the address its file is served from, so a log line (read by anyone with
 * access to the logs) never carries it, nor the text of an error that may repeat it. A short hash tells two lines about one file apart.
 */
const fileTag = (key: string): string => `file#${hashOf(key).slice(0, 12)}`;
const failureCode = (error: unknown): string => (typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : 'unknown');

/**
 * Stores the file and its media, then runs the database write; the files go again only if storing or that write fails.
 * Anything after the write (reading it back, clearing old artifacts) must stay outside, or an error there would delete
 * the files of a version that is already committed.
 *
 * `committed` is for a caller whose write can land while its answer is lost (the connection drops as it ends) and whose files are
 * a team's: nothing may ever take them away on a guess, and nothing may leave them behind either. So every file is listed
 * (library_pending_files, with the time before which it is left alone) BEFORE the first byte is written, and the write that lands
 * deletes the rows with the version it creates. A process that dies anywhere in between leaves the rows, and the pass that removes
 * old files finds them once their time is up and removes the files that no version names. When the answer to the write is lost,
 * `committed` asks the database whether a row names the page now: if so the files stay, and if the database cannot say they stay
 * too (the rows will be looked at again); only when it says they are not named, or the files never got as far as the write, are they
 * removed. This list is not the shared one (artifact_retired_files): an Orbit from before the Library empties that one without asking
 * what a team copy names.
 */
export async function storing<T>(
  files: ArtifactFiles,
  fileKey: string,
  kind: ArtifactKind,
  content: string,
  media: PlacedMedia,
  write: () => Promise<T>,
  options: { committed?: (error: unknown) => Promise<boolean> } = {},
): Promise<T> {
  const keys = [...new Set([fileKey, ...media.files.map((file) => file.key), ...media.copies.map(copy=>copy.to)])];
  const team = options.committed !== undefined;
  const listedAt = Date.now();
  // Written down first: if this cannot be, nothing has been stored and nothing is left behind
  if (team) await prisma.libraryPendingFile.createMany({ data: keys.map((key) => ({ key, notBefore: new Date(Date.now() + UNKNOWN_OUTCOME_WAIT_MS) })), skipDuplicates: true });
  // A row left behind costs nothing: the pass that removes old files finds a file a version names and drops the row
  const unlist = () => (team ? prisma.libraryPendingFile.deleteMany({ where: { key: { in: keys } } }).then(() => undefined, (listing: unknown) => console.error('Could not clear the list of a team copy’s new files:', fileTag(fileKey), failureCode(listing))) : Promise.resolve());
  let writing = false;
  let done: T;
  try {
    // Every write settles before anything is cleared: one that lands after the clean-up would stay in the bucket for good
    const stored = await Promise.allSettled([
      files.put(fileKey, content, fileTypeOf(kind).contentType),
      ...media.copies.map((copy) => files.copy(copy.from, copy.to)),
      ...media.uploads.map((upload) => files.put(upload.key, upload.body, upload.contentType)),
    ]);
    const failed = stored.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
    // The rows above are left alone for UNKNOWN_OUTCOME_WAIT_MS from the moment they were listed. A team copy whose uploads took
    // nearly that long is turned away (its files are removed below) rather than written after a pass may already have taken them
    if (team && Date.now() - listedAt > UNKNOWN_OUTCOME_WAIT_MS - WRITE_ROOM_MS) {
      throw new ArtifactError('too_slow', 503, 'Copying took too long. Try again.');
    }
    writing = true;
    done = await write();
    nudgePreviews();
  } catch (error) {
    let neverNamed = !writing;
    if (writing && options.committed) {
      let landed: boolean | null = null;
      try {
        landed = await options.committed(error);
      } catch {
        // Nobody can tell yet: the files stay, and their rows (written before anything was stored) bring them back to be looked at after
        // UNKNOWN_OUTCOME_WAIT_MS, when a write that was going to land has landed
        console.error('Could not tell whether a write landed, so its files are kept for now:', fileTag(fileKey));
      }
      if (landed === true) await unlist();
      // The write landed, or nobody can tell: the files stay
      if (landed !== false) throw error;
      neverNamed = true;
    }
    let removed = true;
    await files.remove(keys).catch(async () => {
      removed = false;
      // A team's files stay listed (above); the others are listed now, because nothing will ever name them
      if (!neverNamed || team) return;
      await prisma.artifactRetiredFile
        .createMany({ data: keys.map((key) => ({ key })), skipDuplicates: true })
        .catch((listing: unknown) => console.error('Could not list files that no write names:', fileTag(fileKey), failureCode(listing)));
    });
    if (removed) await unlist();
    throw error;
  }
  await unlist();
  return done;
}

/** Every file of these versions in the bucket: the page and the media beside it. */
const keysOf = (versions: { fileKey: string; media?: unknown; pictures?: unknown }[]): string[] =>
  versions.flatMap((version) => [version.fileKey, ...mediaOf(version).map((file) => file.key), pictureKeyFor(version.fileKey), ...Object.values(pictureKeys(version.pictures))]);

export async function makeArtifact(input: MakeInput, ctx: Context = defaultContext()): Promise<Made> {
  const { files, now } = ctx;
  const title = cleanLine(input.title, MAX_TITLE_LENGTH);
  if (!title) throw new ArtifactError('title_required', 422, 'An artifact needs a title.');
  if (!isOneOf(ARTIFACT_KINDS, input.kind)) throw new ArtifactError('invalid_kind', 422, 'Unknown kind of artifact.');
  const { maxBytes, maxMediaBytes, maxMediaFiles } = await limitsOf(ctx);
  checkContent(input.content, maxBytes);
  const merged = mergeMedia([], input.media ?? [], [], input.kind, maxMediaBytes, maxMediaFiles);
  const { botName, hidden } = await passBotGate(input);
  const who = await resolvePerson(input.person, true);

  const id = randomUUID();
  const fileKey = newFileKey(id, 1, input.kind);
  const media = placeMedia(fileKey, merged);
  const artifact = await storing(files, fileKey, input.kind, input.content, media, () =>
    prisma.artifact.create({
      data: {
        id,
        ownerId: who.userId,
        makerBotId: input.botId,
        makerName: clipText(botName, MAX_NAME_LENGTH),
        title,
        kind: input.kind,
        chatKind: input.chat.kind,
        chatRef: input.chat.ref,
        // Nothing is kept for a guest beyond a day, and anyone in their chat may ask for a change meanwhile
        changeScope: who.userId ? 'owner' : 'openers',
        expiresAt: who.userId ? null : new Date(now.getTime() + GUEST_KEEP_MS),
        versions: {
          create: {
            number: 1,
            title,
            line: input.line, play: input.play,
            summary: cleanLine(input.summary, MAX_SUMMARY_LENGTH) ?? 'First version',
            askedById: who.userId,
            askedByName: who.name,
            fileKey,
            sizeBytes: byteLength(input.content),
            media: media.files as unknown as Prisma.InputJsonValue,
          },
        },
      },
      include: { ...ARTIFACT_INCLUDE, versions: true },
    }),
  );
  await pruneExpired(ctx).catch((error) => console.error('Could not clear expired artifacts:', error));
  return { artifact: viewOf(artifact), version: botVersionView(artifact.versions[0]), hidden };
}

export interface ChangeInput extends ReferencingCall {
  artifactId: string;
  /** The version the bot read before it changed anything; a newer one in between stops the change. */
  baseVersion?: number | null;
  /** Small edits to the latest version, or the whole new file; at most one of them, and one unless the media change. */
  edits?: ArtifactEdit[] | null;
  content?: string | null;
  summary?: string | null;
  line?: string | null;
  play?: PlayStep[];
  title?: string | null;
  /** New songs, images and videos (#1510); one with the name of a kept one takes its place. The rest are kept. */
  media?: MediaUpload[];
  /** Names of media the new version leaves out. */
  dropMedia?: string[] | null;
  /** The change lands only where nobody but the asker sees it, judged on how the page is shared as the version is written. */
  onlyTheirOwn?: boolean | null;
}

/** Pages whose next version nobody but the owner sees: just theirs, or made in a direct message with no link that follows every change (`linkFollowsLatest`). */
const SEEN_BY_OWNER_ALONE: Prisma.ArtifactWhereInput = {
  OR: [
    { openScope: 'me' },
    {
      AND: [
        { OR: [{ chatKind: 'dm' }, { chatKind: null }] },
        { OR: [{ openScope: { not: 'link' } }, { followsLatest: false }, { publishedVersion: { not: null } }] },
      ],
    },
  ],
};

export async function changeArtifact(input: ChangeInput, ctx: Context = defaultContext()): Promise<Made> {
  const { files, now } = ctx;
  const hasEdits = Array.isArray(input.edits) && input.edits.length > 0;
  const hasContent = typeof input.content === 'string';
  const changesMedia = (input.media?.length ?? 0) > 0 || (input.dropMedia?.length ?? 0) > 0;
  if (hasEdits && hasContent) throw new ArtifactError('edits_or_content', 422, 'Send small edits or the whole new file, not both.');
  if (!hasEdits && !hasContent && !changesMedia) throw new ArtifactError('edits_or_content', 422, 'Send small edits, the whole new file, or media to add or drop.');
  const { botName, hidden } = await passBotGate(input);
  const who = await resolvePerson(input.person, true);
  const artifact = await loadArtifact(input.artifactId, now);
  const reader = readerOf(who, input);
  if (!inBotsReach(artifact, reader, input)) throw new ArtifactError('not_found', 404, 'No such artifact.');
  // The new version's card lands in front of everyone here, so it has to be one all of them may open
  if (reader !== who) {
    const asker = { ...reader, inChat: inThisChat(artifact, input.chat) };
    requireOpen(artifact, asker, now);
    // And only what they are shown may be taken in: nothing from a link page that is not published, and not a draft newer than what is
    // published (a reply for everyone here makes a copy they can all open, which would hand them what visitors do not get)
    if (shownTo(artifact, asker).number !== artifact.latestVersion) throw new ArtifactError('not_found', 404, 'No such artifact.');
  }
  if (!canAskForChange(artifact, who, inThisChat(artifact, input.chat), now)) {
    // Someone who cannot even open it hears the same as for an artifact that is not there
    if (!canOpen(artifact, { ...who, inChat: inThisChat(artifact, input.chat) }, now)) throw cannotOpen(artifact, inThisChat(artifact, input.chat));
    // One it may open only by its link and is shown nothing of yet is not there for this person either, so it is not "not yours to change"
    shownTo(artifact, { ...who, inChat: inThisChat(artifact, input.chat) });
    throw new ArtifactError('change_not_allowed', 403, 'The owner has not allowed changes from this person.');
  }
  const { maxBytes, maxVersions, maxMediaBytes, maxMediaFiles } = await limitsOf(ctx);
  // Another bot's work is never written into: a bot that did not make it works on a copy of its own (game #1805, Orbit #800),
  // which starts at version 1, so the original's version limit does not apply to it
  const copying = artifact.makerBotId !== input.botId;
  if (!copying) checkVersionRoom(artifact.latestVersion, maxVersions);
  if (input.baseVersion != null && input.baseVersion !== artifact.latestVersion) {
    throw new ArtifactError('stale_version', 409, `It is on version ${artifact.latestVersion} now; read it again and send the change on that.`);
  }

  const kind = artifact.kind as ArtifactKind;
  const latest = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: artifact.id, number: artifact.latestVersion } } });
  if (!latest) throw new ArtifactError('file_missing', 502, 'The latest version could not be found.');
  const content = hasContent ? (input.content as string) : hasEdits ? applyEdits(await files.get(latest.fileKey), input.edits as ArtifactEdit[], maxBytes) : await files.get(latest.fileKey);
  checkContent(content, maxBytes);
  const merged = mergeMedia(mediaOf(latest), input.media ?? [], input.dropMedia ?? [], kind, maxMediaBytes, maxMediaFiles);
  const title = cleanLine(input.title, MAX_TITLE_LENGTH);
  // A copy starts in this chat, so in one that others read they would see it
  if (copying && input.onlyTheirOwn && input.chat.kind !== 'dm' && !isJustYou(artifact)) {
    throw new ArtifactError('shared_with_others', 409, 'Others would see this change, so it was not made.');
  }
  // Written into someone else's artifact, its owner would see it too
  // A reply everyone here reads shows what it made to them all, so it is not theirs alone either
  if (input.onlyTheirOwn && (input.everyoneHere === true || !isOwner(artifact, who))) throw new ArtifactError('shared_with_others', 409, 'Others would see this change, so it was not made.');
  if (copying) return changeInACopy({ input, artifact, latestNumber: latest.number, who, botName, hidden, content, merged, title, ownerAsks: isOwner(artifact, reader) }, ctx);

  const next = artifact.latestVersion + 1;
  const fileKey = newFileKey(artifact.id, next, kind);
  const media = placeMedia(fileKey, merged);
  const own=await carryUpload(files,latest,fileKey,media);
  const row = await storing(files, fileKey, kind, content, media, () =>
    prisma.$transaction(async (tx) => {
      // The one who gets here first moves the version on; anyone who read the same version before fails here. Someone
      // other than its owner was let in by how it was shared when it was read: if the owner changed that meanwhile
      // (made it "Just you", or took back who may ask for changes), the change does not land, and asking again is refused.
      // The same holds for its owner in a reply everyone here reads: it was let in by how it was shared
      const moved = await tx.artifact.updateMany({
        where: {
          id: artifact.id,
          latestVersion: artifact.latestVersion,
          ...(isOwner(artifact, reader) ? {} : { openScope: artifact.openScope, changeScope: artifact.changeScope }),
          // Sharing it writes to this row too, so this is judged on how it is shared now, whatever it was when it was read
          ...(input.onlyTheirOwn ? { AND: [SEEN_BY_OWNER_ALONE] } : {}),
        },
        data: {
          latestVersion: next,
          ...(title ? { title } : {}),
          ...(artifact.ownerId === null ? { expiresAt: new Date(now.getTime() + GUEST_KEEP_MS) } : {}),
        },
      });
      if (moved.count !== 1) throw new ArtifactError('stale_version', 409, 'Someone changed it at the same moment; read it again and send the change on that.');
      const kept = await lineToKeep(tx, latest);
      return tx.artifactVersion.create({
        data: {
          artifactId: artifact.id,
          number: next,
          title: title ?? artifact.title,
          ...own,
          line: kept.lineEdited ? kept.line : input.line ?? kept.line,
          lineEdited: kept.lineEdited,
          ...suggestionAfter(kept, input.line),
          play: input.play ?? (latest.play as Prisma.InputJsonValue),
          summary: cleanLine(input.summary, MAX_SUMMARY_LENGTH) ?? 'Changed',
          askedById: who.userId,
          askedByName: who.name,
          fileKey,
          sizeBytes: byteLength(content),
          media: media.files as unknown as Prisma.InputJsonValue,
        },
      });
    }),
  );
  const fresh = await loadArtifact(artifact.id, now);
  return { artifact: viewOf(fresh), version: botVersionView(row), hidden };
}

/** Holds an artifact's row for the rest of the transaction: a change of how it is shared writes to it, so that change waits until this ends (or has landed before the look). */
export async function holdForCopy(tx: Prisma.TransactionClient, artifactId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "artifacts" WHERE "id" = ${artifactId} FOR SHARE`;
}

/**
 * A change by a bot that did not make the artifact (game #1805, Orbit #800): the original keeps its versions as they were, and
 * the change becomes version 1 of a new artifact this bot makes for the person who asked, in the chat it is in, with the
 * original's latest text and media plus the change. It starts private to that chat: how the original was shared is not carried
 * over, with one exception. A copy of a "Just you" artifact is "Just you" too (game #1994): only its owner could ask for it, and
 * asking for a change never shows it to anyone else. The bot's next change to it is an ordinary new version, since it is now the maker.
 */
async function changeInACopy(
  call: {
    input: ChangeInput;
    artifact: ArtifactRow;
    latestNumber: number;
    who: Who;
    botName: string;
    hidden: boolean;
    content: string;
    merged: { keep: MediaFile[]; add: MediaUpload[] };
    title: string | null;
    /** The one who asked is the original's owner: how it is shared is no part of what lets them in. */
    ownerAsks: boolean;
  },
  ctx: Context,
): Promise<Made> {
  const { files, now } = ctx;
  const { input, artifact, who } = call;
  const kind = artifact.kind as ArtifactKind;
  const id = randomUUID();
  const fileKey = newFileKey(id, 1, kind);
  const media = placeMedia(fileKey, call.merged);
  const created = await storing(files, fileKey, kind, call.content, media, () =>
    prisma.$transaction(async (tx) => {
      // Someone other than the owner was let in by how the original was shared when it was read: if the owner changed that meanwhile
      // (made it "Just you", or took back who may ask for changes), no copy is made, as for a change to the original itself
      if (!call.ownerAsks) {
        // The original's row is held (shared) while this is looked at and the copy is made: a change of how it is shared writes to that row, so it waits
        // for this copy to be saved, or has been saved before this looks. Without it, the owner could make it "Just you" between the look and the
        // copy, and someone else would get a copy of what was just made private
        await holdForCopy(tx, artifact.id);
        // What is published counts too: a reply for everyone here was let in because the version it copies is the one that is published, so a
        // Publish or an Unpublish at the same moment (it writes the same row, so it is seen here) means that version may no longer be shown
        const same = await tx.artifact.count({
          where: {
            id: artifact.id,
            openScope: artifact.openScope,
            changeScope: artifact.changeScope,
            publishedVersion: artifact.publishedVersion,
            followsLatest: artifact.followsLatest,
          },
        });
        if (same !== 1) throw new ArtifactError('stale_version', 409, 'The owner changed how it is shared at the same moment; read it again.');
      }
      // Read in this very transaction, with the page's row held: a delete of the page it came from (which repairs this page's own list) is seen whole
      const ancestors = await ancestorsOfLocked(tx, artifact.id);
      if (!ancestors) throw new ArtifactError('not_found', 404, 'No such artifact.');
      return tx.artifact.create({
        data: {
          id,
          ownerId: who.userId,
          makerBotId: input.botId,
          makerName: clipText(call.botName, MAX_NAME_LENGTH),
          title: call.title ?? artifact.title,
          kind,
          chatKind: input.chat.kind,
          chatRef: input.chat.ref,
          copiedFromId: artifact.id,
          // Every page it descends from, kept so a hold on any of them still reaches it when a page in between is gone (Discover)
          copyAncestors: ancestors,
          ...(isJustYou(artifact) ? { openScope: 'me' } : {}),
          // Nothing is kept for a guest beyond a day, and anyone in their chat may ask for a change meanwhile
          changeScope: who.userId ? 'owner' : 'openers',
          expiresAt: who.userId ? null : new Date(now.getTime() + GUEST_KEEP_MS),
          versions: {
            create: {
              number: 1,
              title: call.title ?? artifact.title,
              line: input.line, play: input.play,
            summary: cleanLine(input.summary, MAX_SUMMARY_LENGTH) ?? `Copy of version ${call.latestNumber}, changed`,
              askedById: who.userId,
              askedByName: who.name,
              fileKey,
              sizeBytes: byteLength(call.content),
              media: media.files as unknown as Prisma.InputJsonValue,
            },
          },
        },
        include: { ...ARTIFACT_INCLUDE, versions: true },
      });
    }),
  );
  await pruneExpired(ctx).catch((error) => console.error('Could not clear expired artifacts:', error));
  return { artifact: viewOf(created), version: botVersionView(created.versions[0]), hidden: call.hidden };
}

export interface ReadInput extends ReferencingCall {
  artifactId: string;
  /** Which version; the latest when left out. */
  version?: number | null;
}

export interface Read extends Made {
  content: string;
}

export async function readArtifact(input: ReadInput, ctx: Context = defaultContext()): Promise<Read> {
  const { files, now } = ctx;
  const { hidden } = await passBotGate(input);
  const who = await resolvePerson(input.person, true);
  const artifact = await loadArtifact(input.artifactId, now);
  const reader = readerOf(who, input);
  if (!inBotsReach(artifact, reader, input)) throw new ArtifactError('not_found', 404, 'No such artifact.');
  const asker = { ...reader, inChat: inThisChat(artifact, input.chat) };
  requireOpen(artifact, asker, now);
  // A bot reading what a link pointed it at reads what the owner published, like the person who sent it (game #2115)
  const shown = shownTo(artifact, asker, input.version);
  const row = await findShown(artifact, shown);
  return { artifact: await asSeenBy(viewOf(artifact, shown), artifact, asker), version: botVersionView(row, shown), content: await files.get(row.fileKey), hidden };
}

/**
 * The artifacts made in this chat (by any bot in it) that the person may open, plus the ones this bot made for them in other
 * chats, the most recently changed first: how a bot finds the one "make the buttons bigger" is about, in a later message or
 * after a restart. An artifact belongs to the person who asked, so what a bot may do with it is what that person may; but a
 * bot is shown only its own work (and this chat's), never what the person made with other bots (game #1781).
 */
export async function listArtifactsInChat(input: BotCall & ForEveryoneHere, ctx: Context = defaultContext()): Promise<{ artifacts: ArtifactView[]; hidden: boolean }> {
  const { now } = ctx;
  const { hidden } = await passBotGate(input);
  // For a reply everyone here reads (game #1993): only this chat's, and of those only what all of them may open
  const who = readerOf(await resolvePerson(input.person, true), input);
  pruneSometimes(ctx);
  // What was made in this chat, and what this bot made for the asking person in any other chat, so a bot in a direct message
  // finds what they started in nearby chat and the other way round. Only theirs, and only this bot's: nobody else's artifact
  // is listed outside its chat, and another bot's work is not this bot's context.
  // This chat's come first, so a person with many artifacts elsewhere never pushes the chat's own out of the list.
  const include = ARTIFACT_INCLUDE;
  const orderBy = { updatedAt: 'desc' } as const;
  const take = LIST_IN_CHAT_LIMIT;
  // Expired guest artifacts and copies (which are in no chat) are left out here, not after the limit, so they never crowd out
  // the ones that are still there
  const notExpired = { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
  // Someone else's "Just you" is not theirs to open (game #1994). Left out here too, as in listChatArtifacts, so a chat
  // where other people keep many private ones still lists what this person can open
  const opens: Prisma.ArtifactWhereInput = shownInItsChatTo(who.userId);
  const inChat = await prisma.artifact.findMany({ where: { chatKind: input.chat.kind, chatRef: input.chat.ref, AND: [notExpired, opens] }, include, orderBy, take });
  const own = who.userId ? await prisma.artifact.findMany({ where: { ownerId: who.userId, makerBotId: input.botId, chatRef: { not: null }, ...notExpired }, include, orderBy, take }) : [];
  const seen = new Set(inChat.map((row) => row.id));
  const rows = [...inChat, ...own.filter((row) => !seen.has(row.id))];
  return { artifacts: rows.filter((row) => canOpen(row, who, now)).slice(0, LIST_IN_CHAT_LIMIT).map((row) => viewOf(row)), hidden };
}

async function findVersion(artifact: ArtifactRow, number?: number | null) {
  const wanted = number ?? artifact.latestVersion;
  const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: artifact.id, number: wanted } } });
  if (!row) throw new ArtifactError('version_not_found', 404, 'No such version.');
  return row;
}

// ---- The game: open, versions, share, restore, copy -------------------------------------------------------------

/** Who is looking, as the game names them, and whether they are in the artifact's chat right now (the game vouches). */
export interface Viewer {
  person: Person;
  inChat: boolean;
  /** The chat the game vouches for; `inChat` counts only when it is the chat the artifact was made in. */
  chat?: Chat;
}

/** In the artifact's own chat: the chat the game named is the one it was made in, and the person is in it. Otherwise no. */
function viewerIsInChat(artifact: { chatKind: string | null; chatRef: string | null }, viewer: Viewer): boolean {
  return viewer.inChat && viewer.chat !== undefined && inThisChat(artifact, viewer.chat);
}

/** The person looking at this artifact: their account, and whether they are in the chat it was made in. */
async function whoIsLooking(artifact: ArtifactRow, viewer: Viewer): Promise<Who> {
  return resolvePerson(viewer.person, viewerIsInChat(artifact, viewer));
}

export interface Opened {
  artifact: ArtifactView;
  /** The version the box opens on (the latest unless one was asked for). */
  version: VersionView;
  you: Rights;
}

export async function openArtifact(id: string, viewer: Viewer, version?: number | null, ctx: Context = defaultContext()): Promise<Opened> {
  const { files, now } = ctx;
  pruneSometimes(ctx);
  const artifact = await loadArtifact(id, now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, now);
  const shown = shownTo(artifact, who, version);
  const row = await findShown(artifact, shown);
  // Only its owner gets this far with a private one: the address is theirs, for this opening
  const pass = isJustYou(artifact) && who.userId ? await issuePass(artifact, who.userId, now) : null;
  const view = await asSeenBy(viewOf(artifact, shown), artifact, who);
  // Its owner is told whether the published version is still there, so Share can offer to publish again if it is not
  if (view.published && isOwner(artifact, who)) view.published.available = !!(await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: artifact.id, number: view.published.version } }, select: { id: true } }));
  return { artifact: view, version: versionView(row, addressOf(artifact, row, files, pass), pass, shown), you: rightsOf(artifact, who, now) };
}

/**
 * Throws the same not-found as everything else unless this viewer may open the artifact. Opens nothing: no version is read and no address is made.
 * Says whether the viewer is shown the latest version (its owner, the people in its chat, or a link never published) rather than what the
 * owner published, so a checkout is made only with terms on the version they see.
 */
export async function requireMayOpen(id: string, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ seesLatest: boolean }> {
  const artifact = await loadArtifact(id, ctx.now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, ctx.now);
  // Public with nothing published is not there for a visitor (game #2115), so nothing that asks "may they open it" says yes.
  // A published version that is gone is not there either, so it fails here too, before any checkout is made.
  const shown = shownTo(artifact, who);
  if (shown.pinned) await findShown(artifact, shown);
  return { seesLatest: !shown.pinned };
}

export async function listVersions(id: string, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ versions: VersionView[] }> {
  const { files, now } = ctx;
  const artifact = await loadArtifact(id, now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, now);
  // Someone who sees what was published sees that version in the list and no other (game #2115)
  const shown = shownTo(artifact, who);
  const rows = await prisma.artifactVersion.findMany({ where: { artifactId: artifact.id, ...(shown.pinned ? { number: shown.number } : {}) }, orderBy: { number: 'desc' } });
  if (shown.pinned && rows.length === 0) throw new ArtifactError('not_found', 404, 'No such artifact.');
  await stillShown(artifact, shown);
  return { versions: rows.map((row) => versionView(row, addressOf(artifact, row, files), undefined, shown)) };
}

/** The code of one version, for the Code view. */
export async function readVersionCode(id: string, number: number, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ version: VersionView; content: string }> {
  const { files, now } = ctx;
  const artifact = await loadArtifact(id, now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, now);
  const shown = shownTo(artifact, who, number);
  const row = await findShown(artifact, shown);
  return { version: versionView(row, addressOf(artifact, row, files), undefined, shown), content: await files.get(row.fileKey) };
}

/** An authorized read never waits for the renderer, including for an older card. */
export async function readVersionPicture(id: string, number: number, viewer: Viewer, ctx: Context = defaultContext(), locale?:string) {
  const { files, now } = ctx;
  const artifact = await loadArtifact(id, now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, now);
  const shown = shownTo(artifact, who, number);
  const row = await findShown(artifact, shown);
  await requestStill(row, artifact.ownerId ?? id);
  const owner = isOwner(artifact, who);
  const fields = await pictureFields(row, files, isJustYou(artifact), owner);
  await stillShown(artifact, shown);
  const byName = owner ? await nameShownByLink(artifact.ownerId) : null;
  const credit = !owner ? undefined : locale==='ar'
    ? `من ${byName ? byName+' مع ' : ''}${brickCalled(artifact.makerName)}`
    : 'By '+artifactCredit({makerName:artifact.makerName,byName});
  const title = number === artifact.publishedVersion ? artifact.publishedTitle ?? shown.title : row.title ?? shown.title;
  const offered = owner && !row.lineSuggestionSeen && row.lineSuggestion !== row.line ? row.lineSuggestion : null;
  return {createdAt:row.createdAt.toISOString(), picture:fields.pictures.card, ...fields, credit, title, ...(offered ? {suggestion:offered} : {})};
}

type PictureEdit = { locale?:string; line?: string | null; choice?: string; image?: string; seenSuggestion?: string };
export async function editVersionPicture(id:string, number:number, viewer:Viewer, edit:PictureEdit, ctx:Context=defaultContext()) {
  const artifact=await loadArtifact(id,ctx.now);
  const who=await whoIsLooking(artifact,viewer);
  requireOpen(artifact,who,ctx.now);
  requireOwner(artifact,who);
  const row=await findVersion(artifact,number);
  // Share showed the Brick's offer: it is not shown again, on any version that carries the same words
  const { seenSuggestion } = edit;
  if (seenSuggestion !== undefined) {
    await prisma.$transaction(async tx => {
      // A change or a restore being saved holds this row: waiting for it means its version is marked too
      await tx.$queryRaw`SELECT id FROM artifacts WHERE id=${id} FOR UPDATE`;
      await tx.artifactVersion.updateMany({where:{artifactId:id,artifact:{ownerId:who.userId},lineSuggestion:seenSuggestion},data:{lineSuggestionSeen:true}});
    });
  }
  if (edit.line === undefined && edit.choice === undefined && edit.image === undefined) return readVersionPicture(id,number,viewer,ctx,edit.locale);
  const invalid=() => new ArtifactError('invalid_picture',422,'Choose a picture of this version.');
  const choice=edit.choice ?? row.choice;
  const pictures=pictureKeys(row.pictures);
  if (choice.startsWith('moment') && (!pictures[choice+'card'] || !pictures[choice+'link'])) throw invalid();
  let added: Record<string,string>={};
  if (edit.image !== undefined) {
    const match=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(edit.image);
    if (choice!=='own'||!match) throw invalid();
    const bytes=Buffer.from(match[2],'base64');
    if (bytes.length>10*1024*1024) throw invalid();
    const meta=await sharp(bytes,{limitInputPixels:40_000_000}).metadata().catch(()=>null);
    if (!meta || meta.format!==match[1]) throw invalid();
    const [owncard,ownlink]=await Promise.all([encoded(bytes,'card'),encoded(bytes,'link')]).catch(()=>{throw invalid()});
    added=await stagePictures(ctx.files,row,{owncard,ownlink});
    Object.assign(pictures,added);
  }
  if (choice==='own' && !pictures.owncard) throw invalid();
  if (choice!=='own') {delete pictures.owncard;delete pictures.ownlink;}
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM artifacts WHERE id=${id} FOR UPDATE`;
    const changed=await tx.artifactVersion.updateMany({
      where:{id:row.id,fileKey:row.fileKey,artifact:{ownerId:who.userId},pictures:{equals:row.pictures as Prisma.InputJsonValue},choice:row.choice,line:row.line},
      data:{pictures,choice},
    });
    if (!changed.count) throw new ArtifactError('stale_version',409,'It changed. Open Share again.');
    if (edit.line!==undefined) await ownersLine(tx,id,edit.line,ctx.now);
    if (Object.keys(added).length) await settlePictures(tx,added);
  });
  nudgePreviews();
  return readVersionPicture(id,number,viewer,ctx,edit.locale);
}

/**
 * The owner's words, or their clearing them, stand for the whole creation: every version takes them, so publishing another one
 * (a newer draft, or an older version) never brings back words they replaced. Whatever the Brick had offered is answered by it.
 */
async function ownersLine(tx: Prisma.TransactionClient, id: string, line: string | null, now: Date): Promise<void> {
  const artifact = await tx.artifact.findUniqueOrThrow({ where: { id }, select: { publishedVersion: true, latestVersion: true } });
  const versions = await tx.artifactVersion.findMany({ where: { artifactId: id }, select: { id: true, number: true, line: true } });
  await tx.artifactVersion.updateMany({ where: { artifactId: id }, data: { line, lineEdited: true, lineSuggestionSeen: true } });
  const changed = versions.filter((version) => version.line !== line);
  if (!changed.length) return;
  // An answer Discover gave about the old words is no answer about these: the one it shows is checked again
  const shown = artifact.publishedVersion ?? artifact.latestVersion;
  await tx.discoverListing.updateMany({ where: { item: { artifactId: id }, versionNumber: { in: changed.map((version) => version.number) }, heldReason: { not: null } }, data: { heldReason: null } });
  if (changed.some((version) => version.number === shown)) await reconcileDiscover(tx, { kind: 'artifact', id }, { now, wordsChanged: shown });
  // A card drawn from words has the old line on it. It stays until the new one is there. A try still running may yet turn
  // out to be such a card, drawn with the old line, so it is asked again too. Which are such cards is read only now: one can
  // be saved while the line is being written, and the write holds these rows until this ends
  const drawn = await tx.artifactVersion.findMany({ where: { id: { in: changed.map((version) => version.id) } }, select: { id: true, blank: true } });
  for (const version of drawn) await retakePreviews(tx, version.id, ['still'], { onlyRunning: !version.blank });
}

const destinationOf = (artifact: { openScope: string }) => (artifact.openScope === 'public' ? 'discover' : 'link');

/**
 * The daily record of what an owner did with their page (lib/daily-publishing), written in the same step as the action, so
 * neither lands without the other. Only a publish can earn a day; the rest keep the record and the profile pins in step.
 */
async function recordOwnerAction(
  tx: Prisma.TransactionClient,
  userId: string | null,
  event: { artifactId: string; version: number; action: PublishEvent['action']; destination: 'link' | 'discover'; previouslyPublished: boolean; unsureOf?: string[]; succeededAt: Date; requestId?: string; timeZone?: string },
): Promise<void> {
  if (!userId) return;
  await recordPublish(tx, { ...event, userId, trigger: 'person', requestId: event.requestId ?? randomUUID() });
}

/** A link that showed every change has shown every version: once it stops, publishing one of them is still not new work. */
async function keepShown(tx: Prisma.TransactionClient, artifact: ArtifactRow): Promise<void> {
  if (linkFollowsLatest(artifact)) await tx.artifactVersion.updateMany({ where: { artifactId: artifact.id }, data: { shownBefore: true } });
}

export interface SharingInput {
  openScope?: unknown;
  changeScope?: unknown;
}

export async function setSharing(id: string, viewer: Viewer, input: SharingInput, ctx: Context = defaultContext()): Promise<{ artifact: ArtifactView }> {
  const { now } = ctx;
  for (let attempt = 0; attempt < 3; attempt++) {
    const artifact = await loadArtifact(id, now);
    const who = await whoIsLooking(artifact, viewer);
    requireOpen(artifact, who, now);
    requireOwner(artifact, who);
    const data: { openScope?: OpenScope; changeScope?: ChangeScope; followsLatest?: boolean; updatedAt?: Date } = {};
    if (input.openScope !== undefined) {
      if (!isOneOf(OPEN_SCOPES, input.openScope)) throw new ArtifactError('invalid_open_scope', 422, 'Who can open it is me, chat, link or public.');
      data.openScope = input.openScope;
      // Sharing any other way ends "Every change goes live" for good: when it is shared by link again, it starts as not published yet
      if (input.openScope !== artifact.openScope && artifact.followsLatest) data.followsLatest = false;
    }
    if (input.changeScope !== undefined) {
      if (!isOneOf(CHANGE_SCOPES, input.changeScope)) throw new ArtifactError('invalid_change_scope', 422, 'Who can ask for changes is owner or openers.');
      data.changeScope = input.changeScope;
    }
    if (Object.keys(data).length === 0) throw new ArtifactError('nothing_to_change', 422, 'Send who can open it, who can ask for changes, or both.');
    // What this request wrote, as read with the write's own condition (the write below lands only on the openScope read here)
    const wrote = () => observeCommit(artifact.id, {
      kind: 'share', version: artifact.latestVersion, fromScope: artifact.openScope, toScope: data.openScope ?? artifact.openScope,
      fromChange: artifact.changeScope, toChange: data.changeScope ?? artifact.changeScope,
    });
    // The daily record of it, in the same step. No longer shared by link, its profile pin goes too; shared by link again, what
    // was published is public again
    const openAfter = isOpenByLink({ openScope: data.openScope ?? artifact.openScope });
    const receipt = async (tx: Prisma.TransactionClient) => {
      if (data.followsLatest === false) await keepShown(tx, artifact);
      const event = { artifactId: artifact.id, previouslyPublished: true, succeededAt: now };
      if (isOpenByLink(artifact) && !openAfter) {
        await recordOwnerAction(tx, who.userId, { ...event, version: artifact.publishedVersion ?? artifact.latestVersion, action: 'share', destination: destinationOf(artifact) });
      } else if (!isOpenByLink(artifact) && openAfter && artifact.publishedVersion !== null) {
        await recordOwnerAction(tx, who.userId, { ...event, version: artifact.publishedVersion, action: 'relist', destination: destinationOf({ openScope: data.openScope! }) });
      }
    };
    // Becoming "Just you" is more than a word in a column: its files move first (see makeJustYou)
    if (data.openScope === 'me' && !isJustYou(artifact)) {
      try {
        await makeJustYou(artifact, data.changeScope, ctx, receipt);
      } catch (error) {
        // Only who may ask for changes or the published version moved between the read and the write: read it again, as the other ways of
        // sharing do. A new version or another sharing in that moment keeps the answer it always had (409, asked again by the person)
        if (error instanceof ArtifactError && error.code === 'stale_scope') continue;
        throw error;
      }
      wrote();
      return { artifact: viewOf(await loadArtifact(artifact.id, now)) };
    }
    // An older link that showed every change handed out direct file addresses to everyone with it. Sharing another way ends that, so
    // those addresses stop opening in the same step (as when it is unpublished)
    if (data.followsLatest === false) {
      try {
        await moveFiles(artifact, ctx, data, undefined, receipt);
      } catch (error) {
        if (error instanceof ArtifactError && (error.code === 'stale_version' || error.code === 'stale_scope')) continue;
        // The change was made; only the removal of the old files was refused, and they stay listed for the next tidy-up
        if (!(error instanceof ArtifactError && error.code === 'old_files_remain')) throw error;
      }
      wrote();
      return { artifact: viewOf(await loadArtifact(artifact.id, now)) };
    }
    // Only for who could open it when it was read. Its owner may have opened it to others from another window in this
    // moment: "Just you" written over that would leave its files at addresses that were just handed out, so it is read
    // again and the files move.
    const count = await prisma.$transaction(async (tx) => {
      // The published version too: the record names what this change takes away or brings back
      const where = { id: artifact.id, openScope: artifact.openScope, changeScope: artifact.changeScope, publishedVersion: artifact.publishedVersion };
      const { count: written } = await tx.artifact.updateMany({ where, data });
      // Narrower access takes the listing off in the same step (Discover, D13)
      if (written === 1) {
        await reconcileDiscover(tx, { kind: 'artifact', id: artifact.id }, { now });
        await receipt(tx);
      }
      return written;
    });
    if (count !== 1) continue;
    wrote();
    // "Just you" asked for again: it is not called done while the bucket still holds a file from before (see makeJustYou)
    if (data.openScope === 'me') await closeOldAddresses(artifact.id, ctx);
    return { artifact: viewOf(await loadArtifact(artifact.id, now)) };
  }
  throw new ArtifactError('stale_version', 409, 'It changed at the same moment; try again.');
}

export interface PublishInput {
  /** The version to publish: the one the owner was looking at when they pressed Publish. The latest when left out. */
  version?: number | null;
  /** The owner's IANA time zone, for the day this counts on. */
  timeZone?: string;
}

/**
 * The owner publishes a version (game #2115): from then on people who open the artifact only by its link see that version,
 * under the title it has now, until the owner publishes another. Its owner and the people in its chat still see the latest.
 * Only for an artifact shared by link or Public. It may be asked for again and again: the same version is a no-op that
 * only moves the time.
 */
export async function publishArtifact(id: string, viewer: Viewer, input: PublishInput = {}, ctx: Context = defaultContext()): Promise<{ artifact: ArtifactView }> {
  const { now } = ctx;
  for (let attempt = 0; attempt < 3; attempt++) {
    const artifact = await loadArtifact(id, now);
    const who = await whoIsLooking(artifact, viewer);
    requireOpen(artifact, who, now);
    // Public with nothing published is not there for someone outside, so it does not say it is there to them either
    shownTo(artifact, who);
    requireOwner(artifact, who);
    if (!isOpenByLink(artifact)) throw new ArtifactError('not_shared', 409, 'Share it with anyone with the link, or make it Public, before publishing.');
    const row = await findVersion(artifact, input.version ?? artifact.latestVersion);
    // Asked before the write. A link that showed every change has already shown this version
    if (who.userId !== null) await reconcileWork(who.userId, ctx.files, artifact.id);
    const seen = who.userId === null ? { shown: false, unsureOf: [] } : await wasShown(prisma, who.userId, artifact.id, row.number);
    const previouslyPublished = linkFollowsLatest(artifact) || seen.shown;
    const destination = destinationOf(artifact);
    const receipt = async (tx: Prisma.TransactionClient) => {
      await keepShown(tx, artifact);
      // The same publication asked for again keeps its first receipt. After a withdrawal or another version it is a new one
      const earlier = who.userId === null ? [] : await tx.dailyPublication.findMany({
        where: { userId: who.userId, artifactId: artifact.id, destination: { in: ['link', 'discover'] }, action: { in: ['publish', 'unpublish', 'share'] } },
        select: { action: true, version: true, destination: true },
      });
      const since = earlier.filter((one) => !(one.action === 'publish' && one.version === row.number && one.destination === destination)).length;
      await recordOwnerAction(tx, who.userId, {
        artifactId: artifact.id, version: row.number, action: 'publish', destination, previouslyPublished, unsureOf: seen.unsureOf, succeededAt: ctx.clock?.() ?? now,
        requestId: `publish:${artifact.id}:${row.number}:${destination}${since ? `:${since}` : ''}`, timeZone: zoneOf(input.timeZone),
      });
    };
    // An older link that showed every change handed out direct file addresses for every version. Publishing ends that, so those
    // addresses stop opening in the same step that publishes (the files move, as when it is unpublished)
    if (linkFollowsLatest(artifact)) {
      try {
        // The version remembers when it went live in the same step that publishes
        await moveFiles(artifact, ctx, { publishedVersion: row.number, publishedTitle: artifact.title, publishedAt: now, followsLatest: false, updatedAt: artifact.updatedAt }, async (tx) => {
          await tx.artifactVersion.updateMany({ where: { artifactId: artifact.id, number: row.number }, data: { publishedAt: now } });
        }, receipt);
      } catch (error) {
        if (error instanceof ArtifactError && (error.code === 'stale_version' || error.code === 'stale_scope')) continue;
        // It is published: only the removal of the old files was refused, and they stay listed for the next tidy-up
        if (!(error instanceof ArtifactError && error.code === 'old_files_remain')) throw error;
      }
      observeCommit(artifact.id, { kind: 'publish', version: row.number });
      return { artifact: viewOf(await loadArtifact(artifact.id, now)) };
    }
    // Only while it is still shared the way it was read: its owner may have made it "Just you" from another window in this
    // moment, and a published version must never be written onto an artifact that just went private
    const landed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.artifact.updateMany({
        // Only for the artifact as it was read: an edit made meanwhile keeps its own `updatedAt`, and Publish asks again
        where: { id: artifact.id, openScope: artifact.openScope, updatedAt: artifact.updatedAt },
        // `updatedAt` is written as it was: publishing is not an edit, so "Edited <time>" in the window's header stays the time of the last change
        data: { publishedVersion: row.number, publishedTitle: artifact.title, publishedAt: now, followsLatest: false, updatedAt: artifact.updatedAt },
      });
      if (count !== 1) return false;
      // The version remembers when it went live, for "Was published <time>" in Version history
      await tx.artifactVersion.updateMany({ where: { artifactId: artifact.id, number: row.number }, data: { publishedAt: now } });
      // D13 (Discover): the version that was on Discover leaves in this same step, and the new one waits to be checked
      await reconcileDiscover(tx, { kind: 'artifact', id: artifact.id }, { now });
      await receipt(tx);
      return true;
    });
    if (!landed) continue;
    observeCommit(artifact.id, { kind: 'publish', version: row.number });
    return { artifact: viewOf(await loadArtifact(artifact.id, now)) };
  }
  throw new ArtifactError('stale_version', 409, 'It changed at the same moment; try again.');
}

/**
 * The owner takes the page back from everyone who has its link (Publish round 2): visitors, those who have it open too, are told
 * it is not there at their next look, and nobody sees the latest in its place. The owner and the people in its chat still open it
 * as before, and it can be published again at any time. It stays shared by link: this only takes away what was published, and for
 * an older page ends "Every change goes live". It may be asked for again and again.
 */
export async function unpublishArtifact(id: string, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ artifact: ArtifactView }> {
  const { now } = ctx;
  for (let attempt = 0; attempt < 3; attempt++) {
    const artifact = await loadArtifact(id, now);
    const who = await whoIsLooking(artifact, viewer);
    requireOpen(artifact, who, now);
    // Not there for someone outside, so it does not say it is there to them either
    shownTo(artifact, who);
    requireOwner(artifact, who);
    if (!isOpenByLink(artifact)) throw new ArtifactError('not_shared', 409, 'It is not shared with anyone with the link, so there is nothing to unpublish.');
    // Asked again with nothing published (and no older link that shows every change): already as wanted, so no file is copied again.
    // The old files an earlier answer could not remove are tried again, and the answer stays "done" as it was then
    if (artifact.publishedVersion === null && !linkFollowsLatest(artifact)) {
      await closeOldAddresses(artifact.id, ctx).catch((error) => {
        // A bucket that refused is already logged (and kept for the next tidy-up); anything else is, so a database fault is not lost
        if (!(error instanceof ArtifactError && error.code === 'old_files_remain')) console.error('Could not retry the old files of an unpublished artifact:', error instanceof Error ? error.message : 'unknown');
      });
      return { artifact: viewOf(artifact) };
    }
    // Only while it is still shared the way it was read, and with no version made meanwhile, as when it becomes "Just you": the files
    // move to addresses nobody was given in the same step, so an address a visitor kept stops opening the page
    try {
      await moveFiles(artifact, ctx, { publishedVersion: null, publishedTitle: null, publishedAt: null, followsLatest: false, updatedAt: artifact.updatedAt },
        undefined, async (tx) => {
          await keepShown(tx, artifact);
          await recordOwnerAction(tx, who.userId, {
            artifactId: artifact.id, version: artifact.publishedVersion ?? artifact.latestVersion, action: 'unpublish', destination: destinationOf(artifact), previouslyPublished: true, succeededAt: now,
          });
        });
    } catch (error) {
      if (error instanceof ArtifactError && (error.code === 'stale_version' || error.code === 'stale_scope')) continue;
      // It is unpublished: only the removal of the old files was refused. They stay listed and every tidy-up tries again (and so does
      // asking again, above), so the owner is not told it failed
      if (!(error instanceof ArtifactError && error.code === 'old_files_remain')) throw error;
    }
    // Past the no-op check above, so either a version was published or the link showed every change (its latest)
    observeCommit(artifact.id, { kind: 'unpublish', version: artifact.publishedVersion ?? artifact.latestVersion });
    return { artifact: viewOf(await loadArtifact(artifact.id, now)) };
  }
  throw new ArtifactError('stale_version', 409, 'It changed at the same moment; try again.');
}

/**
 * "On Discover" and the shelf of an artifact, for its owner (Discover listing core). Setting it on sends nothing anywhere: the version that is
 * published now becomes a candidate and waits to be checked; a draft never is one. Only the owner; someone else who can open it gets 403,
 * someone who cannot gets 404.
 */
export async function setArtifactDiscover(id: string, viewer: Viewer, input: DiscoverInput, ctx: Context = defaultContext()): Promise<{ discover: DiscoverStatus }> {
  const { now } = ctx;
  const { artifact, userId } = await discoverOwner(id, viewer, now);
  return { discover: await setOnDiscover({ kind: 'artifact', id: artifact.id }, input, userId, now) };
}

/** The artifact as it stands, for its owner and nobody else: who can open it and what is published. */
export async function readOwnArtifact(id: string, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ artifact: ArtifactView; latestVersion: number }> {
  const { artifact } = await discoverOwner(id, viewer, ctx.now);
  return { artifact: viewOf(artifact), latestVersion: artifact.latestVersion };
}

/** Where an artifact stands on Discover, for its owner. */
export async function readArtifactDiscover(id: string, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ discover: DiscoverStatus }> {
  const { now } = ctx;
  const { artifact } = await discoverOwner(id, viewer, now);
  return { discover: await discoverStatus({ kind: 'artifact', id: artifact.id }, now) };
}

/**
 * Who may touch an artifact's Discover setting: its owner, and for anyone else the same answer as publishing gives (not there, until they
 * may see it), so the Discover routes tell an outsider nothing about a page that is unpublished or withdrawn.
 */
async function discoverOwner(id: string, viewer: Viewer, now: Date): Promise<{ artifact: ArtifactRow; userId: string }> {
  const artifact = await loadArtifact(id, now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, now);
  shownTo(artifact, who);
  requireOwner(artifact, who);
  // Only a person owns an artifact, and the owner check above has passed: there is always an id here
  return { artifact, userId: who.userId as string };
}

/** How many files are copied at once while an artifact's files move. */
const MOVE_AT_ONCE = 6;

/**
 * How long the one step that repoints every version may take. The database client gives a step five seconds unless told
 * otherwise, which an artifact with very many versions could outlast on a slow day; it would then never become private.
 */
const MOVE_STEP_MS = 15_000;
const MOVE_STEP_MS_PER_VERSION = 50;

export function moveStepMs(versions: number): number {
  return MOVE_STEP_MS + versions * MOVE_STEP_MS_PER_VERSION;
}

/**
 * Makes an artifact "Just you" (game #1994), so that the file itself is protected and not only its card.
 *
 * Until now its files were served from the bucket's own address, to everyone its owner let open it. Those addresses
 * open for anyone who kept one, so they have to stop working. Every version's page and media is copied to a new address
 * that nobody was given, the versions are pointed at the copies in the same step that sets "Just you", and the old files
 * are listed to be removed and removed straight away. From then on the files are only served by Orbit, to their owner
 * (lib/artifact-pass.ts).
 *
 * Nothing is half done: if a copy fails, or a new version lands or the files move meanwhile, the copies go and the
 * artifact stays as it was. A copy is only ever removed when no version names it, also when the database's answer to the
 * step itself was lost. If the bucket will not remove an old file, it stays listed and every tidy-up tries again
 * until it is gone; the owner is told it is not finished, and asking again finishes it (see closeOldAddresses). A copy
 * that a browser or a network cache already holds cannot be taken back; nothing new is ever served from the old address.
 */
async function makeJustYou(artifact: ArtifactRow, changeScope: ChangeScope | undefined, ctx: Context, record?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  // Asked first: without Orbit's own address its owner could not be shown it afterwards
  orbitAddress();
  await moveFiles(artifact, ctx, { openScope: 'me', followsLatest: false, ...(changeScope ? { changeScope } : {}) }, undefined, record);
}

/**
 * The step makeJustYou describes, for any change that must also take back the addresses already handed out: every file is copied
 * to an address nobody was given, and `data` is written to the artifact in the same step that points every version at its copy.
 * Unpublishing uses it too (Publish round 2), so a link or a saved address from before stops opening the page.
 */
async function moveFiles(
  artifact: ArtifactRow,
  ctx: Context,
  data: Prisma.ArtifactUpdateManyMutationInput,
  inStep?: (tx: Prisma.TransactionClient) => Promise<void>,
  /** The daily record of it. After the listing: that takes its hold rows, and every path takes them before the publisher's row. */
  record?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<void> {
  const { files } = ctx;
  const kind = artifact.kind as ArtifactKind;
  const versions = await prisma.artifactVersion.findMany({ where: { artifactId: artifact.id } });
  const moves = versions.map((version) => {
    const fileKey = newFileKey(artifact.id, version.number, kind);
    const media = mediaOf(version).map((file) => ({ ...file, key: mediaKeyFor(fileKey, file.name) }));
    const copies: {from:string;to:string; missing?:(error:unknown)=>void}[] = [{ from: version.fileKey, to: fileKey }, ...mediaOf(version).map((file) => ({ from: file.key, to: mediaKeyFor(fileKey, file.name) }))];
    const pictures: Record<string,string> = {};
    const lost: string[] = [];
    for (const [slot,from] of Object.entries(pictureKeys(version.pictures))) {
      const to = previewKey(fileKey,slot);
      copies.push({from,to,missing:(error)=>{
        // Nobody can draw the owner's own picture again: only one that has really gone is left out, anything else stops the move
        if (slot.startsWith('own') && !isNoSuchFile(error)) throw error;
        lost.push(slot);
        delete pictures[slot];
      }});
      pictures[slot]=to;
    }
    return { id: version.id, from: version.fileKey, fileKey, media, copies, pictures, lost, before: version.pictures };
  });
  const copies = moves.flatMap((move) => move.copies);
  const incomplete: string[] = [];
  // Every line of the step below was written, so only its own end is left
  let written = false;
  try {
    for (let start = 0; start < copies.length; start += MOVE_AT_ONCE) {
      // Every copy of a batch settles before anything is cleared: one that lands after the clean-up would stay for good
      const done = await Promise.allSettled(copies.slice(start, start + MOVE_AT_ONCE).map(async (copy) => {
        try { await files.copy(copy.from, copy.to); }
        catch (error) {
          if (!copy.missing) throw error;
          copy.missing(error);
          incomplete.push(copy.to);
        }
      }));
      const failed = done.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
    await prisma.$transaction(async (tx) => {
      // Only for the artifact as it was read: a version made meanwhile would be left at an address that was handed out
      const moved = await tx.artifact.updateMany({
        // `updatedAt` is only ever written as it was read (publishing and unpublishing are not edits): an edit made meanwhile must keep its own time
        // What this write names as before (the published version, who may ask for changes) is checked too: a request that lands over another's change
        // would otherwise report as its own what the other one did, and the answer is read again
        where: { id: artifact.id, latestVersion: artifact.latestVersion, openScope: artifact.openScope, changeScope: artifact.changeScope, publishedVersion: artifact.publishedVersion, ...(data.updatedAt ? { updatedAt: data.updatedAt as Date } : {}) },
        data,
      });
      if (moved.count !== 1) {
        // Nothing but who may ask for changes or the published version differs from what was read: the caller may simply read again
        const otherwiseSame = await tx.artifact.count({
          where: { id: artifact.id, latestVersion: artifact.latestVersion, openScope: artifact.openScope, ...(data.updatedAt ? { updatedAt: data.updatedAt as Date } : {}) },
        });
        throw new ArtifactError(otherwiseSame === 1 ? 'stale_scope' : 'stale_version', 409, 'It changed at the same moment; try again.');
      }
      if (inStep) await inStep(tx);
      // Whatever `data` changed (unpublishing, "Just you", sharing another way, publishing over an older link) moves its Discover listing in the same step
      await reconcileDiscover(tx, { kind: 'artifact', id: artifact.id }, { now: ctx.now });
      if (record) await record(tx);
      for (const move of moves) {
        // Half of the owner's own picture is none: the card goes back to the automatic one
        const ownGone = move.lost.some((slot) => slot.startsWith('own'));
        for (const slot of ownGone ? ['owncard', 'ownlink'] : []) {
          if (move.pictures[slot]) incomplete.push(move.pictures[slot]);
          delete move.pictures[slot];
        }
        // Only a version whose file is still where it was copied from. The same version number and the same sharing can
        // come round again with the files somewhere else (made "Just you" and opened to the chat again from another
        // window meanwhile): pointing it at these copies would leave those files in the bucket with nothing naming them
        const pointed = await tx.artifactVersion.updateMany({ where: { id: move.id, fileKey: move.from, ...(move.before ? {pictures:{equals:move.before as Prisma.InputJsonValue}} : {}) }, data: { fileKey: move.fileKey, pictures:move.pictures, ...(ownGone ? { choice: 'auto' } : {}), media: move.media as unknown as Prisma.InputJsonValue } });
        if (pointed.count !== 1) throw new ArtifactError('stale_version', 409, 'It changed at the same moment; try again.');
        // What was drawn here and did not come along is drawn again
        const drawn = move.lost.filter((slot) => !slot.startsWith('own'));
        const ofClip = (slot: string) => slot === 'clip' || slot.startsWith('moment');
        if (drawn.length > 0) await retakePreviews(tx, move.id, [...(drawn.some(ofClip) ? ['clip' as const] : []), ...(drawn.every(ofClip) ? [] : ['still' as const])]);
      }
      // The pictures taken at the old addresses go with them
      const old = [...incomplete, ...copies.map((copy) => copy.from), ...moves.map((move) => pictureKeyFor(move.from))];
      await tx.artifactRetiredFile.createMany({ data: old.map((key) => ({ key })), skipDuplicates: true });
      written = true;
    }, { timeout: moveStepMs(moves.length) });
  } catch (error) {
    // Almost always nothing was changed, and the copies go. But a step can land while its answer is lost (the connection
    // drops as it ends). The versions then name the copies, and the old files are listed to go: removing the copies would
    // lose every version for good. So once the whole step was written, a copy goes only when the database says that no
    // version names it. When the database cannot say, every copy stays: a file nobody names costs a little room in the
    // bucket, at an address nobody was given.
    const made = copies.map((copy) => copy.to);
    let named: Set<string>;
    try {
      named = written ? await namedNow(artifact.id, made) : new Set();
    } catch {
      console.error('Could not tell whether an artifact became private, so the files copied for it are kept:', artifact.id);
      throw error;
    }
    const unnamed = made.filter((key) => !named.has(key));
    if (unnamed.length > 0) await files.remove(unnamed).catch(() => undefined);
    // It did not land (or what landed was moved on since): as it was
    if (named.size === 0) throw error;
    // It landed: the rest goes on as if the answer had come
  }
  nudgePreviews();
  await closeOldAddresses(artifact.id, ctx);
  // And whatever the bucket would not let go of before, for other artifacts
  await retireFiles(ctx).catch((error) => console.error('Could not remove old files of private artifacts:', error instanceof Error ? error.message : 'unknown'));
}

/**
 * Which of these files a version of the artifact names now. It is read with the artifact's row held: every step that
 * changes where an artifact's files are starts by writing to that row, so one that was still landing has landed or gone
 * before this reads.
 */
async function namedNow(artifactId: string, keys: string[]): Promise<Set<string>> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "artifacts" WHERE "id" = ${artifactId} FOR UPDATE`;
    const named = new Set(keysOf(await tx.artifactVersion.findMany({ where: { artifactId } })));
    return new Set(keys.filter((key) => named.has(key)));
  });
}

/**
 * Removes the files this artifact had before it became "Just you": the ones whose addresses were handed out. They are
 * asked for by name, first, so a long list of other artifacts' old files never keeps these waiting.
 *
 * While the bucket still holds one, the artifact is private everywhere Orbit answers, but that old address still opens.
 * Its owner is not told it is done: the answer says so, the files stay listed, every tidy-up tries again, and so does
 * picking "Just you" again.
 */
async function closeOldAddresses(artifactId: string, ctx: Context): Promise<void> {
  // Every file of an artifact sits under its own folder (newFileKey)
  const rows = await prisma.artifactRetiredFile.findMany({ where: { key: { startsWith: `artifacts/${artifactId}/` } } });
  if (rows.length === 0) return;
  const keys = rows.map((row) => row.key);
  try {
    await ctx.files.remove(keys);
  } catch (error) {
    console.error('Could not remove the old files of a private artifact, will try again:', error instanceof Error ? error.message : 'unknown');
    throw new ArtifactError('old_files_remain', 503, 'It is private now, but an address it had before could not be closed yet. Try again in a moment.');
  }
  await prisma.artifactRetiredFile.deleteMany({ where: { key: { in: keys } } });
}

/** How many old files one pass removes at once, and how many batches it runs. */
const RETIRE_BATCH = 500;
/** How long files whose write may or may not have landed are left before the list looks at them (an hour: far past any commit still in flight). */
export const UNKNOWN_OUTCOME_WAIT_MS = 60 * 60_000;
/** What is kept of that hour for the write itself (waiting for the Library's lock and the transaction): uploads that ate more than the rest of it are refused. */
export const WRITE_ROOM_MS = 5 * 60_000;
const RETIRE_MAX_BATCHES = 8;

/** Which of these keys a team copy's version names, as its page or as one of its media (both by index: file_key, and the GIN list media_keys). */
async function namedByTeamCopies(keys: string[]): Promise<Set<string>> {
  const library = keys.filter((key) => key.startsWith('library/'));
  if (library.length === 0) return new Set();
  const rows = await prisma.$queryRaw<{ key: string }[]>`
    SELECT file_key AS key FROM library_item_versions WHERE file_key = ANY(${library}::text[])
    UNION
    SELECT file AS key FROM library_item_versions, unnest(media_keys) AS file WHERE media_keys && ${library}::text[] AND file = ANY(${library}::text[])`;
  return new Set(rows.map((row) => row.key));
}

/**
 * Which of these keys are the pictures of pages as they are now. One whose keeping was never settled is still listed as
 * pending, and it stays. (A picture's name is worked out from its version's file, so the versions say which these are.)
 */
async function picturesOfPages(keys: string[]): Promise<Set<string>> {
  const pictures = keys.filter((key) => PICTURE_KEY.test(key));
  if (pictures.length === 0) return new Set();
  const artifactIds = [...new Set(pictures.map((key) => key.split('/')[1]))];
  const versions = await prisma.artifactVersion.findMany({ where: { artifactId: { in: artifactIds } }, select: { fileKey: true, pictures: true } });
  const teams = pictures.filter(key=>key.startsWith('library/')).map(key=>key.split('/')[2]);
  const copies = teams.length ? await prisma.libraryItemVersion.findMany({where:{itemId:{in:teams}},select:{pictures:true}}) : [];
  const current = new Set([...versions.map(version => pictureKeyFor(version.fileKey)), ...[...versions,...copies].flatMap(row=>Object.values(pictureKeys(row.pictures)))]);
  return new Set(pictures.filter((key) => current.has(key)));
}

/** Drops the shared list's rows for these keys, only those a team copy's version still names when the statement runs. */
export async function forgetNamedRows(keys: string[]): Promise<void> {
  await prisma.$executeRaw`
    DELETE FROM artifact_retired_files AS r
    WHERE r.key = ANY(${keys}::text[])
      AND (EXISTS (SELECT 1 FROM library_item_versions v WHERE v.file_key = r.key)
        OR EXISTS (SELECT 1 FROM library_item_versions v WHERE v.media_keys @> ARRAY[r.key::text]))`;
}

/**
 * Removes the files whose addresses were handed out before their artifact became "Just you", those of deleted team copies (the
 * database lists them as the version rows go, library_retire_version_files) and those of team copies whose write never landed
 * (library_pending_files, once their time is up and only when no version names them). They are listed in the database, not in
 * memory, so a restart never forgets one: a file stays listed until the bucket has removed it.
 */
export async function retireFiles(ctx: Context, maxBatches: number = RETIRE_MAX_BATCHES): Promise<void> {
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await prisma.artifactRetiredFile.findMany({ orderBy: { createdAt: 'asc' }, take: RETIRE_BATCH });
    // A file that a team copy's version names is not removed, whatever listed it (and its row is left alone: only what the bucket let go of is forgotten)
    const named = await namedByTeamCopies(rows.map((row) => row.key));
    // Its row is of no use while a version names it (the file must stay): dropped, so rows like these can never fill the front of the queue.
    // Checked again by the statement itself: a version deleted a moment ago has had its row renewed by the trigger, and that one stays
    if (named.size > 0) await forgetNamedRows([...named]).catch((error: unknown) => console.error('Could not drop the rows of files a team copy still names:', failureCode(error)));
    const keys = rows.map((row) => row.key).filter((key) => !named.has(key));
    const pending = await prisma.libraryPendingFile.findMany({ where: { notBefore: { lte: ctx.now } }, orderBy: { notBefore: 'asc' }, take: RETIRE_BATCH });
    const pendingNamed = await namedByTeamCopies(pending.map((row) => row.key));
    const pictured = await picturesOfPages(pending.map((row) => row.key));
    const pendingKeys = pending.map((row) => row.key).filter((key) => !pendingNamed.has(key) && !pictured.has(key));
    if (rows.length === 0 && pending.length === 0) return;
    try {
      const gone = [...keys, ...pendingKeys];
      if (gone.length > 0) await ctx.files.remove(gone);
    } catch (error) {
      // Never the bucket's own words: it names the first file it refused, and a deleted team copy's key is the public address of its file
      console.error('Could not remove the old files of a private artifact, will try again:', failureCode(error), `${keys.length + pendingKeys.length} file(s)`);
      return;
    }
    if (keys.length > 0) await prisma.artifactRetiredFile.deleteMany({ where: { key: { in: keys } } });
    // Removed, or named by a version after all (its write landed): either way there is nothing left to wait for
    if (pending.length > 0) await prisma.libraryPendingFile.deleteMany({ where: { key: { in: pending.map((row) => row.key) } } });
    if (rows.length < RETIRE_BATCH && pending.length < RETIRE_BATCH) return;
  }
}

/** Restore makes a new version out of an older one; nothing is deleted, so restoring can itself be undone. */
export async function restoreVersion(id: string, number: number, viewer: Viewer, ctx: Context = defaultContext()): Promise<Opened> {
  const { files, now } = ctx;
  const artifact = await loadArtifact(id, now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, now);
  requireOwner(artifact, who);
  const { maxBytes, maxVersions, maxMediaBytes } = await limitsOf(ctx);
  checkVersionRoom(artifact.latestVersion, maxVersions);
  // Before the version is read: a restore carries the identity of what it was restored from
  if (who.userId !== null) await reconcileWork(who.userId, files, artifact.id);
  const source = await findVersion(artifact, number);
  if (source.number === artifact.latestVersion) throw new ArtifactError('already_latest', 409, 'That is the latest version already.');
  const kind = artifact.kind as ArtifactKind;
  const content = await files.get(source.fileKey);
  // The size limit may have been lowered since this version was saved: a restore is a new version like any other
  checkContent(content, maxBytes);
  const next = artifact.latestVersion + 1;
  const fileKey = newFileKey(artifact.id, next, kind);
  const media = placeMedia(fileKey, mergeMedia(mediaOf(source), [], [], kind, maxMediaBytes));
  // The version comes back with the title it had; one from before titles were kept (null) leaves the title as it is
  const title = source.title ?? artifact.title;
  const latest=await findVersion(artifact,artifact.latestVersion);
  const own=await carryUpload(files,latest,fileKey,media);
  const row = await storing(files, fileKey, kind, content, media, () =>
    prisma.$transaction(async (tx) => {
      const moved = await tx.artifact.updateMany({ where: { id: artifact.id, latestVersion: artifact.latestVersion }, data: { latestVersion: next, title } });
      if (moved.count !== 1) throw new ArtifactError('stale_version', 409, 'It changed at the same moment; try again.');
      const kept = await lineToKeep(tx, latest);
      const made = await tx.artifactVersion.create({
        data: {
          artifactId: artifact.id,
          number: next,
          title,
          ...own, line: kept.lineEdited ? kept.line : source.line, lineEdited: kept.lineEdited || source.lineEdited, play: source.play as Prisma.InputJsonValue,
          // What the Brick offered stays with the words it was offered beside, seen or not
          lineSuggestion: kept.lineSuggestion, lineSuggestionSeen: kept.lineSuggestionSeen,
          summary: `Restored version ${source.number}`,
          workId: source.workId ?? source.id,
          askedById: who.userId,
          askedByName: who.name,
          fileKey,
          sizeBytes: source.sizeBytes,
          media: media.files as unknown as Prisma.InputJsonValue,
        },
      });
      // After the version is written: the record names the work it holds. How it is shared is read with the row held, so
      // sharing changed a moment ago is what is recorded
      const current = (await tx.artifact.findUnique({ where: { id: artifact.id } })) ?? artifact;
      if (isOpenByLink(current)) {
        await recordOwnerAction(tx, who.userId, { artifactId: artifact.id, version: next, action: 'restore', destination: destinationOf(current), previouslyPublished: true, succeededAt: now });
      }
      return made;
    }),
  );
  const fresh = await loadArtifact(artifact.id, now);
  return { artifact: viewOf(fresh), version: versionView(row, addressOf(fresh, row, files)), you: rightsOf(fresh, who, now) };
}

/**
 * The owner takes it back: the rows go first (every version with them), then the files, with the same retry for files the
 * bucket would not remove as the guest clean-up. A copy someone made keeps its own files.
 *
 * Where its files are is read in the same step that takes the rows, with the artifact's row held from the first line of
 * that step. A new version, and its files moving as it becomes "Just you" (makeJustYou), both start by writing to that
 * row, so neither can land in between: whatever landed before is read here and goes too, and whatever comes after finds
 * no artifact. Comparing the version number and the sharing with what was read earlier is not enough for that: both can
 * come round to the same values with the files somewhere else.
 */
export async function deleteArtifact(id: string, viewer: Viewer, ctx: Context = defaultContext()): Promise<{ deleted: true }> {
  const artifact = await loadArtifact(id, ctx.now);
  const who = await whoIsLooking(artifact, viewer);
  requireOpen(artifact, who, ctx.now);
  requireOwner(artifact, who);
  // While this page is still there to compare with: a copy of it is not new work because it is gone
  if (who.userId !== null) await reconcileWork(who.userId, ctx.files, artifact.id, true);
  // The deletion holds the page's row and its item's lock, then updates the pages that are copies of it; a collection that selects the page and
  // one of those copies takes their rows in the other order. The database ends one of the two in a deadlock: when it is this one, nothing was
  // written, and the whole deletion is made again (a few times at most).
  const keys = await retryOnDeadlock(() => prisma.$transaction(async (tx) => {
    const held = await tx.artifact.updateMany({ where: { id: artifact.id }, data: { updatedAt: ctx.now } });
    if (held.count !== 1) throw new ArtifactError('not_found', 404, 'No such artifact.');
    const versions = await tx.artifactVersion.findMany({ where: { artifactId: artifact.id } });
    // Its Discover listings go with it: the last line of their story is written first, since the rows and their events' links go
    await retireDiscoverOf(tx, { kind: 'artifact', id: artifact.id }, ctx.now);
    // Deleting what was public takes it back; no pin of it, with the owner's words on it, stays behind. Read with the row
    // held, so a publish that landed a moment ago is seen
    const current = await tx.artifact.findUnique({ where: { id: artifact.id } });
    if (current && isOpenByLink(current) && (current.publishedVersion !== null || linkFollowsLatest(current))) {
      await recordOwnerAction(tx, who.userId, {
        artifactId: current.id, version: current.publishedVersion ?? current.latestVersion, action: 'unpublish', destination: destinationOf(current), previouslyPublished: true, succeededAt: ctx.now,
      });
    }
    await tx.dailyProfilePin.deleteMany({ where: { artifactId: artifact.id } });
    await tx.artifact.deleteMany({ where: { id: artifact.id } });
    // Last, after every other lock this takes: the publisher's row is only read by the key
    if (who.userId !== null) await keepTies(tx, who.userId, versions);
    return keysOf(versions);
  }));
  await removeFiles(ctx, keys);
  return { deleted: true };
}

/** Make a copy: the viewer's own artifact, from the version they pick (the latest by default), in no chat. */
export async function copyArtifact(id: string, viewer: Viewer, version?: number | null, ctx: Context = defaultContext()): Promise<Opened> {
  const { files, now } = ctx;
  // Signing in comes first, so the answer for a guest does not tell whether the artifact is there
  if (!(await resolvePerson(viewer.person, false)).userId) throw new ArtifactError('sign_in_required', 403, 'Sign in to make a copy.');
  const source = await loadArtifact(id, now);
  const who = await whoIsLooking(source, viewer);
  requireOpen(source, who, now);
  // A copy of what the owner published is what a visitor may copy, under the title it had then (game #2115)
  const shown = shownTo(source, who, version);
  const own = who.userId !== null && source.ownerId === who.userId;
  // Before the version is read: a copy of one's own page carries its identity
  if (own) await reconcileWork(who.userId!, files, source.id);
  const row = await findShown(source, shown);
  const kind = source.kind as ArtifactKind;
  const content = await files.get(row.fileKey);
  const { maxBytes, maxMediaBytes } = await limitsOf(ctx);
  checkContent(content, maxBytes);

  // A copy of one's own page is the same work: publishing it is not new work once either has been public. What was public is
  // also kept on the copy, since the page it came from can be deleted
  const shownBefore = own && (linkFollowsLatest(source) || (await wasShown(prisma, who.userId!, source.id, row.number)).shown);
  const copyId = randomUUID();
  const fileKey = newFileKey(copyId, 1, kind);
  const media = placeMedia(fileKey, mergeMedia(mediaOf(row), [], [], kind, maxMediaBytes));
  const created = await storing(files, fileKey, kind, content, media, () =>
    prisma.$transaction(async (tx) => {
      // The ancestors are read in the transaction that saves the copy, with the source's row held (see ancestorsOfLocked)
      const ancestors = await ancestorsOfLocked(tx, source.id);
      if (!ancestors) throw new ArtifactError('not_found', 404, 'No such artifact.');
      return tx.artifact.create({
      data: {
        id: copyId,
        ownerId: who.userId,
        makerBotId: source.makerBotId,
        makerName: source.makerName,
        title: shown.title,
        kind,
        copiedFromId: source.id,
        copyAncestors: ancestors,
        // A copy of a "Just you" artifact starts as "Just you": copying never shows it to anyone else
        ...(isJustYou(source) ? { openScope: 'me' } : {}),
        versions: {
          create: {
            number: 1,
            title: shown.title,
            line: row.line, play: row.play as Prisma.InputJsonValue,
            summary: `Copy of version ${row.number}`,
            ...(own ? { workId: row.workId ?? row.id } : {}),
            shownBefore,
            askedById: who.userId,
            askedByName: who.name,
            fileKey,
            sizeBytes: row.sizeBytes,
            media: media.files as unknown as Prisma.InputJsonValue,
          },
        },
      },
      include: { ...ARTIFACT_INCLUDE, versions: true },
      });
    }),
  );
  return { artifact: viewOf(created), version: versionView(created.versions[0], addressOf(created, created.versions[0], files)), you: rightsOf(created, who, now) };
}

// ---- The public link page ---------------------------------------------------------------------------------------

/** What the page for "anyone with the link" shows: the published version, or the latest of a link never published; nothing about who may do what. */
export interface PublicView {
  line?: string | null;
  pictureId?: string;
  title: string;
  kind: ArtifactKind;
  makerName: string;
  /** The owner's name, shown beside the Brick's; null when there is none to show, or the owner keeps it off the link. */
  byName: string | null;
  version: number;
  /** Where the file is served from, for the locked box. Null for a "Just you" document, which is drawn from `content`. */
  url: string | null;
  /** A document is drawn from its text (the page cannot show a Markdown file itself). */
  content: string | null;
}

/**
 * Opens an artifact for anyone who has its address, without an account: only when the owner shared it by link, and
 * only the version the owner published (game #2115), or the latest while nothing was ever published for a link. Public
 * with nothing published is not available. One answer for every other case (not there, run out, shared only with its
 * chat, a published version that is gone), so the page tells nobody which of them it is.
 */
export async function openByLink(id: string, ctx: Context = defaultContext(), version: number | null = null): Promise<PublicView> {
  const { files, now } = ctx;
  pruneSometimes(ctx);
  const artifact = await loadArtifact(id, now);
  if (!isOpenByLink(artifact)) throw new ArtifactError('not_found', 404, 'No such artifact.');
  const shown = shownTo(artifact, { userId: null, inChat: false });
  // A link that names a version (a Discover card, which was approved at that version) opens that version or nothing: the version the link shows
  // is never swapped for it, and no other version is ever reachable this way. The same answer as any other link that is not available.
  if (version !== null && version !== shown.number) throw new ArtifactError('not_found', 404, 'No such artifact.');
  const row = await findShown(artifact,shown);
  await requestStill(row,artifact.ownerId ?? id);
  return viewOfVersion(artifact, shown, row, files);
}

/**
 * Opens one of your own artifacts on You in Orbit, however it is shared (game #1474): its owner may open it from
 * anywhere, as in the game. Anyone else's, or one that is gone, gets the same answer as one that was never there.
 */
export async function openOwned(id: string, userId: string, ctx: Context = defaultContext()): Promise<PublicView> {
  const { files, now } = ctx;
  const artifact = await loadArtifact(id, now);
  if (artifact.ownerId !== userId) throw new ArtifactError('not_found', 404, 'No such artifact.');
  const shown = shownTo(artifact, { userId, inChat: false });
  return viewOfVersion(artifact, shown, await findShown(artifact, shown), files, isJustYou(artifact) ? await issuePass(artifact, userId, now) : null);
}

/** The owner's name as the link may show it, by the credit rule (lib/discover-credit), or null when there is none to show. */
async function nameShownByLink(ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  return (await pageOwners(prisma, [ownerId])).get(ownerId) ?? null;
}

async function viewOfVersion(artifact: ArtifactRow, shown: Shown, row: VersionRow, files: Context['files'], pass: Pass | null = null): Promise<PublicView> {
  const kind = artifact.kind as ArtifactKind;
  return {
    title: shown.title,
    kind,
    makerName: artifact.makerName,
    byName: await nameShownByLink(artifact.ownerId),
    line: row.line ?? null,
    pictureId: hashOf(selected(row,'link') ?? 'pending').slice(0,16),
    version: row.number,
    url: addressOf(artifact, row, files, pass),
    content: kind === 'markdown' ? await files.get(row.fileKey) : null,
  };
}

// ---- A private artifact's files (game #1994) --------------------------------------------------------------------

/** One request for a file of a private artifact, as it came to /af/<pass>/<version>/<name>. */
export interface PrivateFileRequest {
  token: string;
  number: string;
  name: string;
  /** The Cookie header, as sent. */
  cookies: string | null;
  /** Sec-Fetch-Dest: what the browser wants it for. */
  fetchDest: string | null;
  /** Range: the part of a song or video a player asks for. */
  range: string | null;
}

export interface PrivateFile {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  body: string | Uint8Array | ReadableStream<Uint8Array> | null;
}

/** What every private file is sent with: kept by nobody but the browser that asked, never listed, never guessed at. */
export const PRIVATE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' } as const;

export type PassRow = { id: string; cookieHash: string | null; redeemedAt: Date | null; expiresAt: Date };

/**
 * The two reads of a pass row that tying it to a browser needs. The artifact passes (game #1994) and the team Library's member
 * passes (lib/library-service.ts) are served the same way, from /af/<pass>/..., and differ only in the table they are kept in.
 */
export interface PassStore {
  /** What a browser that is not the one the pass is tied to is told. */
  refusal?: string;
  /** No second chance for a request without the cookie: once tied, only the browser that holds the cookie opens the page. */
  noRetry?: boolean;
  /** Ties the pass to the first browser: true for the one request that did it, false when the pass was tied before. */
  claim(id: string, now: Date, cookieHash: string): Promise<boolean>;
  /** The pass as it is now. */
  reload(tokenHash: string): Promise<PassRow | null>;
}

const artifactPassStore: PassStore = {
  async claim(id, now, cookieHash) {
    const taken = await prisma.artifactPass.updateMany({ where: { id, redeemedAt: null }, data: { redeemedAt: now, cookieHash } });
    return taken.count === 1;
  },
  reload: (tokenHash) => prisma.artifactPass.findUnique({ where: { tokenHash } }),
};

/**
 * Ties a pass to the browser that asks for its page, or checks that this is the browser it is tied to. Answers with the
 * cookie to set, or null when the request already carries it.
 *
 * The first request ties it. Its answer may never arrive (a dropped connection, a frame taken away while it loaded, a
 * request the browser sent twice), and that browser would then hold no cookie. So for a few seconds after the first
 * request the same address may ask again and is given the cookie again (passRetryMs). It is the same cookie every time
 * (passCookieValue), never a new one: two answers can reach a browser in either order, and whichever it keeps must be
 * the one that opens the page. Those seconds count from the first request and are never moved, so asking again does not
 * buy more of them. After that only the cookie opens the page: an address passed on to someone else opens nothing.
 */
export async function tieToBrowser(pass: PassRow, request: PrivateFileRequest, tokenHash: string, now: Date, store: PassStore = artifactPassStore): Promise<string | null> {
  const refused = () => new ArtifactError('opened_elsewhere', 403, store.refusal ?? 'This private page opens only where its owner opened it.');
  const cookie = passCookieValue(request.token, pass.id);
  const toSet = () => passCookie(request.token, tokenHash, cookie, (pass.expiresAt.getTime() - now.getTime()) / 1000);
  let current: PassRow | null = pass;
  if (current.redeemedAt === null) {
    // Only for a pass nobody asked for yet, so of two requests at the same moment one ties it and the other reads it again
    if (await store.claim(pass.id, now, hashOf(cookie))) return toSet();
    current = await store.reload(tokenHash);
  }
  if (!current || current.redeemedAt === null || current.cookieHash === null) throw refused();
  const sent = readCookie(request.cookies, passCookieName(tokenHash));
  if (sent && sameHash(hashOf(sent), current.cookieHash)) return null;
  if (store.noRetry) throw refused();
  // How far apart the two moments are, not which came first: the first request may have read its clock a little after
  // this one read its own, or on a server whose clock runs a little ahead
  if (Math.abs(now.getTime() - current.redeemedAt.getTime()) >= passRetryMs()) throw refused();
  // Never a cookie the page would not open with afterwards
  if (!sameHash(hashOf(cookie), current.cookieHash)) throw refused();
  return toSet();
}

/**
 * Serves one file of a "Just you" artifact for a pass (lib/artifact-pass.ts tells the whole of it). Checked on every
 * request, nothing remembered between two: the pass is known and has time left, its artifact is still there, and the
 * person the pass was made for still owns it. So a pass stops the moment its artifact is deleted, with no delay.
 *
 * The page or drawing: the first request is answered with a cookie only this pass's addresses read; every later one
 * needs it, except in the first few seconds, in case that answer never arrived (tieToBrowser). The media beside a page:
 * served once the page has been. One answer for everything else, so an address tells nothing about what is behind it.
 */
export async function servePrivateFile(request: PrivateFileRequest, ctx: Context = defaultContext()): Promise<PrivateFile> {
  const { files, now } = ctx;
  const gone = () => new ArtifactError('not_found', 404, 'Not found.');
  const number = Number(request.number);
  if (!looksLikeSecret(request.token) || !Number.isInteger(number) || number < 1 || number > 2147483647) throw gone();
  const tokenHash = hashOf(request.token);
  const pass = await prisma.artifactPass.findUnique({ where: { tokenHash } });
  if (!pass || pass.expiresAt.getTime() <= now.getTime()) throw gone();
  const artifact = await prisma.artifact.findUnique({ where: { id: pass.artifactId } });
  if (!artifact || hasExpired(artifact, now) || artifact.ownerId === null || artifact.ownerId !== pass.userId) throw gone();
  const row = await prisma.artifactVersion.findUnique({ where: { artifactId_number: { artifactId: artifact.id, number } } });
  if (!row) throw gone();
  const kind = artifact.kind as ArtifactKind;

  if (request.name === `index.${fileTypeOf(kind).extension}`) {
    // A document is drawn from its text, which the routes send to its owner: it has no address at all
    if (kind === 'markdown') throw gone();
    if (kind !== 'svg' && !mayShowPage(request.fetchDest)) throw new ArtifactError('frame_only', 403, 'This page opens only inside Universe.');
    const headers: Record<string, string> = {
      ...PRIVATE_HEADERS,
      'Cache-Control': 'private, no-store',
      'Content-Type': fileTypeOf(kind).contentType,
      'Content-Security-Policy': kind === 'svg' ? drawingPolicy() : pagePolicy(passFolderAddress(request.token, number)),
    };
    const cookie = await tieToBrowser(pass, request, tokenHash, now);
    if (cookie) headers['Set-Cookie'] = cookie;
    const text = await files.get(row.fileKey);
    // Added here too, so a page stored before has it as well
    return { status: 200, headers, body: kind === 'svg' ? text : withLinkOpener(text) };
  }

  const media = mediaOf(row).find((file) => file.name === request.name);
  // Nothing beside a page is served before the page itself has been
  if (!media || pass.redeemedAt === null) throw gone();
  return serveMedia(media, request.range, files, 'private, max-age=3600');
}

/**
 * One song, picture or video beside a private page, or the part of it a player asks for. The one place that answers `*`
 * (MEDIA_READ_HEADERS, kept to this function by __tests__/lib/cors.test.ts): the team Library serves its media through it too,
 * with its own cache rule, so there is still only one.
 */
export async function serveMedia(media: MediaFile, rangeHeader: string | null, files: ArtifactFiles, cacheControl: string): Promise<PrivateFile> {
  const headers: Record<string, string> = {
    ...PRIVATE_HEADERS,
    'Cache-Control': cacheControl,
    'Content-Type': media.contentType,
    'Content-Security-Policy': MEDIA_POLICY,
    'Accept-Ranges': 'bytes',
    ...MEDIA_READ_HEADERS,
  };
  const range = parseRange(rangeHeader, media.sizeBytes);
  if (range === 'unsatisfiable') return { status: 416, headers: { ...headers, 'Content-Range': `bytes */${media.sizeBytes}` }, body: null };
  const body = await files.read(media.key, range ?? undefined);
  if (range) {
    return { status: 206, headers: { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${media.sizeBytes}`, 'Content-Length': String(range.end - range.start + 1) }, body };
  }
  return { status: 200, headers: { ...headers, 'Content-Length': String(media.sizeBytes) }, body };
}

// ---- Housekeeping -----------------------------------------------------------------------------------------------

/** How many expired guest artifacts one batch clears, and how many batches one pass runs. */
const PRUNE_BATCH = 25;
const PRUNE_MAX_BATCHES = 8;
/** Reading an artifact also tidies up, but not more often than this. */
const PRUNE_EVERY_MS = 60_000;
/** How many files a pass keeps to try again, so a bucket that is down for long cannot fill the memory. */
const MAX_UNREMOVED_KEYS = 5000;
let lastPruneAt = 0;

/** For tests: forget when the last tidy-up ran. */
export function resetPruneClock(): void {
  lastPruneAt = 0;
  unremovedKeys = [];
}

/** Files whose rows are already gone but that the bucket would not remove; the next pass tries them again. */
let unremovedKeys: string[] = [];

export async function removeFiles(ctx: Context, keys: string[]): Promise<void> {
  const all = [...unremovedKeys, ...keys];
  unremovedKeys = [];
  try {
    await ctx.files.remove(all);
  } catch (error) {
    // Another pass may have failed meanwhile and left its own files here: keep both
    unremovedKeys = [...new Set([...unremovedKeys, ...all])].slice(0, MAX_UNREMOVED_KEYS);
    console.error('Could not remove the files of expired artifacts, will try again:', error);
  }
}

/** Clears what guests asked for and the day is over for, with its files. Runs whenever something is made. */
export async function pruneExpired(ctx: Context = defaultContext()): Promise<number> {
  let cleared = 0;
  if (unremovedKeys.length > 0) await removeFiles(ctx, []);
  // "Just you" (game #1994): old files the bucket would not remove before, and passes that ran out
  await retireFiles(ctx);
  await prisma.artifactPass.deleteMany({ where: { expiresAt: { lte: ctx.now } } });
  for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch++) {
    const expired = await prisma.artifact.findMany({
      where: { expiresAt: { lte: ctx.now } },
      take: PRUNE_BATCH,
      select: { id: true, versions: { select: { fileKey: true, media: true } } },
    });
    if (expired.length === 0) break;
    const ids = expired.map((artifact) => artifact.id);
    // The rows go first, and only while they are still expired: a guest who asked for a change a moment ago has pushed
    // the end further, and that artifact stays with all of its files
    const { count } = await prisma.artifact.deleteMany({ where: { id: { in: ids }, expiresAt: { lte: ctx.now } } });
    const kept = new Set(count === ids.length ? [] : (await prisma.artifact.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((row) => row.id));
    const keys = expired.filter((artifact) => !kept.has(artifact.id)).flatMap((artifact) => keysOf(artifact.versions));
    await removeFiles(ctx, keys);
    cleared += count;
    if (expired.length < PRUNE_BATCH) break;
  }
  return cleared;
}

/** The same tidy-up from the read paths, so guest files go even when nobody makes anything new; once a minute at most. */
function pruneSometimes(ctx: Context): void {
  const at = ctx.now.getTime();
  if (at - lastPruneAt < PRUNE_EVERY_MS) return;
  lastPruneAt = at;
  void pruneExpired(ctx).catch((error) => console.error('Could not clear expired artifacts:', error));
}

/** The artifacts a signed-in person owns, the most recently changed first. A guest owns none. */
export async function listMine(person: Person): Promise<{ artifacts: ArtifactView[] }> {
  const who = await resolvePerson(person, false);
  if (!who.userId) return { artifacts: [] };
  const rows = await prisma.artifact.findMany({ where: { ownerId: who.userId }, include: ARTIFACT_INCLUDE, orderBy: { updatedAt: 'desc' }, take: 200 });
  return { artifacts: rows.map((row) => viewOf(row)) };
}

// ---- Lists for people (#1474): a chat's artifacts in the game, and all yours on You in Orbit ----------------------

/** How many artifacts a list hands over at once; the next ones come as the person scrolls. */
export const ARTIFACT_PAGE_SIZE = 50;

/** One page of a list: `total` is how many there are in all, `next` where the next page starts (null at the end). */
export interface ArtifactPage<View = ArtifactView> {
  artifacts: View[];
  total: number;
  next: number | null;
}

/** A row of a chat's list: also whether it is the asking person's own, so the game names the owner only when it isn't. */
export type ChatArtifactView = ArtifactView & { yours: boolean };

/** The most recently changed first; the id keeps the order fixed between pages when two changed at the same moment. */
const PAGE_ORDER = [{ updatedAt: 'desc' }, { id: 'desc' }] as const;

async function pageOf<View = ArtifactView>(
  where: Prisma.ArtifactWhereInput,
  offset: number,
  view: (artifact: ArtifactRow) => View = (artifact) => viewOf(artifact) as View,
): Promise<ArtifactPage<View>> {
  const [total, rows] = await Promise.all([
    prisma.artifact.count({ where }),
    prisma.artifact.findMany({ where, include: ARTIFACT_INCLUDE, orderBy: [...PAGE_ORDER], skip: offset, take: ARTIFACT_PAGE_SIZE }),
  ]);
  const end = offset + rows.length;
  return { artifacts: rows.map(view), total, next: end < total && rows.length > 0 ? end : null };
}

const notExpiredAt = (now: Date): Prisma.ArtifactWhereInput => ({ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });

/**
 * The artifacts made in one chat that this person may open, for the chat's profile or details in the game: the same
 * rule as opening one. Someone the game vouches is in a nearby chat sees what was made in it, as its cards open for
 * them; anyone else sees only their own and those shared by link. Nothing they could not open is ever listed.
 *
 * A direct chat with a bot (`botId`) also lists what that bot made for this person in any other chat, such as a page
 * asked for in nearby chat and sent again here: the same set the bot itself finds and can send (listArtifactsInChat).
 * Only their own and only this bot's, so another bot's work never shows up.
 */
export async function listChatArtifacts(viewer: Viewer, offset = 0, botId?: string, ctx: Context = defaultContext()): Promise<ArtifactPage<ChatArtifactView>> {
  const { now } = ctx;
  const chat = viewer.chat;
  if (!chat) return { artifacts: [], total: 0, next: null };
  pruneSometimes(ctx);
  // Every artifact here was made in this chat, so the game's word counts for all of them (see viewerIsInChat)
  const who = await resolvePerson(viewer.person, viewer.inChat);
  const own: Prisma.ArtifactWhereInput[] = who.userId ? [{ ownerId: who.userId }] : [];
  // In the chat: everything made in it, but someone else's "Just you" is not theirs to open (game #1994). Outside it: only
  // their own and those shared by link.
  // Public with nothing published is not there for someone outside the chat (game #2115), and neither is a page shared by link that
  // was never published or was unpublished (Publish round 2); only an older page whose link shows every change is listed unpublished
  const opens: Prisma.ArtifactWhereInput = who.inChat ? shownInItsChatTo(who.userId) : { OR: [...own, { openScope: { in: ['link', 'public'] }, publishedVersion: { not: null } }, { openScope: 'link', followsLatest: true }] };
  const here: Prisma.ArtifactWhereInput = { chatKind: chat.kind, chatRef: chat.ref, AND: [notExpiredAt(now), opens] };
  // Copies are in no chat (chatRef null) and stay out, as they do for the bot. These are the person's own, so they see the latest.
  const madeByThisBot: Prisma.ArtifactWhereInput[] =
    chat.kind === 'dm' && botId && who.userId ? [{ ownerId: who.userId, makerBotId: botId, chatRef: { not: null }, AND: [notExpiredAt(now)] }] : [];
  const where: Prisma.ArtifactWhereInput = madeByThisBot.length ? { OR: [here, ...madeByThisBot] } : here;
  const row = (artifact: ArtifactRow): ChatArtifactView => ({
    // Someone outside the chat reads a shared one by what was published: its title and its version, never the latest
    ...viewOf(artifact, who.inChat || isOwner(artifact, who) ? undefined : shownTo(artifact, who)),
    yours: who.userId !== null && artifact.ownerId === who.userId,
  });
  // Outside the chat, some are shown as published: they are listed by when they were published, so where one sits never tells that its draft changed
  if (who.inChat) return pageOf(where, offset, row);
  const page = await pageOfAsShown(where, offset, who, (artifact) => ({ artifact, view: row(artifact) }));
  return { ...page, artifacts: await allAsSeenBy(page.artifacts, who) };
}

/**
 * One page of a list for someone outside the chat, most recently changed first by what THEY are shown: an artifact shown as published goes
 * by its publish time, and one they see the latest of (their own, or a link never published) by its own change time. Each of the two kinds
 * is ordered and cut by the database on its own column (with the id after it, as in `pageOf`), and only the first `offset + page` keys of
 * each are read and merged here, so a list never reads every match; then only that page is read whole.
 */
async function pageOfAsShown<View>(where: Prisma.ArtifactWhereInput, offset: number, who: Asker, view: (artifact: ArtifactRow) => View): Promise<ArtifactPage<View>> {
  const take = offset + ARTIFACT_PAGE_SIZE;
  const key = { id: true, publishedAt: true, createdAt: true, updatedAt: true } as const;
  // Outside the chat, every artifact that is not theirs is open by its link (see `opens`), so it is shown as published once it was published
  const notTheirs: Prisma.ArtifactWhereInput = who.userId ? { OR: [{ ownerId: null }, { ownerId: { not: who.userId } }] } : {};
  const seesLatest: Prisma.ArtifactWhereInput = { OR: [...(who.userId ? [{ ownerId: who.userId }] : []), { publishedVersion: null }] };
  const [total, pinned, latest] = await Promise.all([
    prisma.artifact.count({ where }),
    prisma.artifact.findMany({ where: { AND: [where, notTheirs, { publishedVersion: { not: null } }] }, select: key, orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }], take }),
    prisma.artifact.findMany({ where: { AND: [where, seesLatest] }, select: key, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take }),
  ]);
  // The two orders merged: each list keeps the database's own order, and the newer head goes first
  const ids: string[] = [];
  let p = 0;
  let l = 0;
  while (ids.length < take && (p < pinned.length || l < latest.length)) {
    const a = pinned[p];
    const b = latest[l];
    const pinnedFirst = b === undefined || (a !== undefined && (changedAsShown(a, true).getTime() > changedAsShown(b, false).getTime() || (changedAsShown(a, true).getTime() === changedAsShown(b, false).getTime() && a.id > b.id)));
    ids.push(pinnedFirst ? pinned[p++].id : latest[l++].id);
  }
  const wanted = ids.slice(offset);
  const rows = wanted.length ? await prisma.artifact.findMany({ where: { AND: [where, { id: { in: wanted } }] }, include: ARTIFACT_INCLUDE }) : [];
  const byId = new Map(rows.map((one) => [one.id, one]));
  const page = wanted.flatMap((id) => (byId.has(id) ? [byId.get(id) as ArtifactRow] : []));
  const end = offset + wanted.length;
  return { artifacts: page.map(view), total, next: end < total && wanted.length > 0 ? end : null };
}

/** Every artifact this account owns, from every chat and bot, copies too, a page at a time (Your artifacts in Orbit). */
export async function listOwned(userId: string, offset = 0): Promise<ArtifactPage> {
  return pageOf({ ownerId: userId }, offset);
}

/** The same list for the game's window (game #1609), named by the game's server. A guest owns none. */
export async function listOwnedBy(person: Person, offset = 0): Promise<ArtifactPage> {
  const who = await resolvePerson(person, false);
  if (!who.userId) return { artifacts: [], total: 0, next: null };
  return listOwned(who.userId, offset);
}
