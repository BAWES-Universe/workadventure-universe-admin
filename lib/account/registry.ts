import { Prisma } from '@prisma/client';
import { hashOf as appAskHash } from '@/lib/app-demand';
import { accountBuyerKey } from '@/lib/app-direct/pay';
import { reportPersonHash } from '@/lib/brick-reports';
import { GONE, type Person } from '@/lib/account/ids';

/**
 * Every table, and what "Download my data" and "Delete my account" do with a person's rows in it (Orbit #508, #509).
 *
 * A new table, or a new column that can hold a person's id or email, fails __tests__/account/registry.test.ts until it is
 * written down here: in `parts` (their rows) or in `names_nobody` (columns that look like they could, and why they do not).
 */

export type Where = Record<string, unknown>;

export type Erase =
  /** Their rows are deleted. */
  | 'delete'
  /** They go with the account row (a cascading relation; the test proves it). */
  | 'cascade'
  /** They go with the row they belong to (a Brick, a job, an artifact of theirs). */
  | 'with'
  /** lib/account/erase.ts has a step of its own for them. */
  | 'step'
  /** A timer of their own drops them shortly after. */
  | 'expires'
  /** The row stays (totals, other people's records) with the person cut out of it. */
  | ((p: Person) => Record<string, unknown>);

export interface Part {
  mine: (p: Person) => Where;
  erase: Erase;
  /** False: not in their file (it is about somebody else, or a key). Absent: in the file. */
  file?: false;
}

export interface Entry {
  parts?: Part[];
  /** Columns left out of the file, over and above SECRETS. */
  omit?: string[];
  /** Columns that look like they name a person but do not, or are covered by another rule. */
  names_nobody?: string[];
  /** Why nothing of a person's is here, or why it stays. */
  why?: string;
}

/** Never written into a file, whatever table they are in: keys, sign-ins, one-time codes, and ways to reach other people. */
export const SECRETS = [
  'keyCipher', 'apiKeyEncrypted', 'authConfig', 'headers', 'signInNonce', 'tokenHash', 'cookieHash', 'digest', 'codeVerifier', 'nonce',
  'proofHash', 'session', 'p256dh', 'auth', 'gatewaySecret', 'endpoint', 'serverUrl', 'takeBackHash', 'takeBackSealed', 'checkoutUrl',
  'providerRef', 'providerAccountId', 'providerUserId', 'providerSessionId', 'reservationKey', 'startKey', 'createRequestKey', 'requestKey',
  'signInCode', 'gitHubRepoKey', 'repoKey',
];

export { GONE };

const id = (column: string) => (p: Person): Where => ({ [column]: p.userId });
const ref = (column: string) => (p: Person): Where => ({ [column]: { in: p.refs } });
const key = (column: string) => (p: Person): Where => ({ [column]: { in: p.keys } });
const token = (column: string) => (p: Person): Record<string, unknown> => ({ [column]: p.token });
const nulled = (...columns: string[]) => (): Record<string, unknown> => Object.fromEntries(columns.map((column) => [column, null]));

const nothing = (why: string, names_nobody?: string[]): Entry => ({ why, ...(names_nobody ? { names_nobody } : {}) });
const own = (column: string, erase: Erase = 'cascade', extra: Partial<Entry> = {}): Entry => ({ parts: [{ mine: id(column), erase }], ...extra });
/** Children of something of theirs: they go with it, and are in the file. */
const inside = (mine: (p: Person) => Where, extra: Partial<Entry> = {}): Entry => ({ parts: [{ mine, erase: 'with' }], ...extra });
const theirBrick = (p: Person): Where => ({ bot: { ownerId: p.userId } });
const theirJob = (p: Person): Where => ({ job: { personId: p.userId } });
/** A moderator or admin action of theirs: it stays, without saying who. */
const acted = (column: string, value: (p: Person) => Record<string, unknown> = nulled(column)): Part => ({ mine: id(column), erase: value, file: false });

export const ACCOUNT_DATA: Record<Prisma.ModelName, Entry> = {
  // ---------------------------------------------------------------- the account and its own settings
  User: { parts: [{ mine: id('id'), erase: 'step' }], names_nobody: ['uuid', 'email', 'name', 'matrixChatId', 'lastIpAddress'] },
  UserPreference: own('userId'),
  UserNotice: own('userId'),
  PushDevice: own('userId'),
  PushActivity: own('userId'),
  UserAvatar: own('userId'),
  UserOutfit: own('userId'),
  UserAvatarGrant: own('userId'),
  VisitCard: own('userId'),
  DailyPublisher: own('userId'),
  DailyPublication: { parts: [{ mine: id('userId'), erase: 'cascade' }], names_nobody: ['personalWaits'] },
  DailyLearningNote: { parts: [{ mine: id('userId'), erase: 'cascade' }] },
  DailyProfilePin: { parts: [{ mine: id('userId'), erase: 'cascade' }] },
  DailyWorkTie: inside(id('userId')),
  AccountConfirmation: { parts: [{ mine: id('userId'), erase: 'cascade', file: false }] },
  AccountDeletion: own('userId'),
  AccountFile: { parts: [{ mine: id('userId'), erase: 'step', file: false }] },
  ErasedAccount: nothing('One-way codes of erased accounts, kept so a restored backup can erase them again.'),
  AccountCleanup: nothing('What is still to delete outside Orbit. Removed once it is done.'),

  // ---------------------------------------------------------------- linked devices: disconnected when deletion is asked for, gone with the account
  BrickDevice: own('ownerId', 'cascade', { omit: ['publicKey', 'secretDigest', 'previousSecretDigest'] }),
  BrickDeviceSeat: inside((p) => ({ device: { ownerId: p.userId } }), { omit: ['id'] }),
  BrickDeviceEvent: inside((p) => ({ byUserId: p.userId })),
  // A link being made lasts ten minutes and holds only what would let someone act: not in the file
  BrickDevicePairing: { parts: [{ mine: id('claimedById'), erase: 'cascade', file: false }] },
  BrickDeviceToken: { parts: [{ mine: (p) => ({ device: { ownerId: p.userId } }), erase: 'with', file: false }] },
  BrickDeviceChallenge: nothing('A device’s key and a number to sign, for two minutes.'),
  BrickDeviceLimit: nothing('Counts per one-way code, for a short window.'),

  // ---------------------------------------------------------------- friends, places and memberships
  Follow: { parts: [{ mine: (p) => ({ OR: [{ followerId: p.userId }, { followingId: p.userId }] }), erase: 'cascade' }], names_nobody: ['followerId', 'followingId'] },
  Friendship: { parts: [{ mine: (p) => ({ OR: [{ user1Id: p.userId }, { user2Id: p.userId }, { requestedById: p.userId }] }), erase: 'delete' }] },
  // Only the Blocks they made are in their file: who blocked them is never said
  PlayerBlock: {
    parts: [
      { mine: id('blockerId'), erase: 'cascade' },
      { mine: id('blockedId'), erase: 'cascade', file: false },
    ],
    names_nobody: ['blockerId'],
  },
  // That a Block was lifted, kept so an older choice cannot bring it back. Never in a file
  PlayerBlockLift: {
    parts: [
      { mine: id('blockerId'), erase: 'cascade', file: false },
      { mine: id('blockedId'), erase: 'cascade', file: false },
    ],
    names_nobody: ['blockerId'],
  },
  // A request held back by a Block reads to its sender like any other sent one (lib/account/friend-rows.ts), never as what it is
  HeldFriendRequest: { parts: [{ mine: id('fromId'), erase: 'cascade', file: false }, { mine: id('toId'), erase: 'cascade', file: false }] },
  Favorite: own('userId'),
  WorldMember: own('userId'),
  UniverseMember: own('userId'),
  UniverseMemberRole: nothing('Goes with the membership.', ['memberId']),
  MembershipInvitation: { parts: [{ mine: (p) => ({ OR: [{ invitedUserId: p.userId }, { invitedByUserId: p.userId }] }), erase: 'cascade' }] },
  OwnershipOffer: { parts: [{ mine: (p) => ({ OR: [{ toUserId: p.userId }, { offeredById: p.userId }] }), erase: 'cascade' }] },
  // A visit that names an account is that account's, whatever address or sign-in id it also carries: an address can change hands.
  // By id or address only for a visit that names no account
  RoomAccess: { parts: [{ mine: (p) => ({ OR: [{ userId: p.userId }, { userId: null, OR: [{ userUuid: { in: p.refs } }, ...(p.email ? [{ userEmail: { equals: p.email, mode: 'insensitive' } }] : [])] }] }), erase: 'delete' }], names_nobody: ['userName', 'ipAddress', 'membershipTags'] },
  RoomAccessRelink: { parts: [{ mine: (p) => ({ OR: [{ userId: p.userId }, { oldUserId: p.userId }, { oldUserUuid: { in: p.refs } }] }), erase: 'delete', file: false }], names_nobody: ['oldUserName', 'oldUserEmail'] },
  NearbySharedItem: {
    // Their own saved list goes with the account. Rows of other people that name them are cleaned by a step
    parts: [{ mine: id('userId'), erase: 'cascade' }],
    omit: ['senderChatId', 'withChatIds'],
    names_nobody: ['senderName', 'senderChatId', 'withChatIds'],
  },

  // ---------------------------------------------------------------- universes, worlds and rooms
  Universe: { parts: [{ mine: id('ownerId'), erase: 'step' }, acted('previousOwnerId')] },
  World: nothing('Goes with its universe.'),
  Room: nothing('Goes with its world.'),
  Role: nothing('Goes with its universe.'),
  RoomTemplateCategory: nothing('Catalogue of room templates.'),
  RoomTemplate: { parts: [{ mine: ref('authorId'), erase: nulled('authorId') }] },
  RoomTemplateMap: { parts: [{ mine: ref('authorId'), erase: nulled('authorId') }] },
  AppSetting: { parts: [acted('updatedById')] },
  DecisionConnection: { parts: [acted('createdById')] },
  DecisionMonth: nothing('Money spent per month, no person.'),
  DecisionSpend: nothing('Money spent per kind of check, no person.'),
  DecisionReceipt: nothing('Which check was answered, by the id of what was checked.', ['subjectRef']),
  VoiceDecisionLog: nothing('What a voice check decided, no person and no words.'),
  VoiceCallCount: nothing('A count of voice checks.'),

  // ---------------------------------------------------------------- bans and reports: they stay
  Ban: {
    // A ban of theirs stays under a one-way code of the sign-in (the step), so deleting an account is not a way around it
    parts: [{ mine: id('userId'), erase: 'step' }, acted('bannedById'), acted('liftedById'), acted('appealDecidedById')],
    omit: ['bannedById', 'liftedById', 'appealDecidedById'],
    names_nobody: ['ipAddress'],
  },
  Report: {
    parts: [
      { mine: (p) => ({ reporterUserId: p.userId }), erase: (p) => ({ reporterUserId: null, reporterUuid: p.token }) },
      { mine: (p) => ({ reporterUuid: { in: p.refs } }), erase: token('reporterUuid'), file: false },
      // Reports about them are never in their file: they would say who reported
      { mine: (p) => ({ reportedUserId: p.userId }), erase: (p) => ({ reportedUserId: null, reportedUuid: p.token }), file: false },
      { mine: (p) => ({ reportedUuid: { in: p.refs } }), erase: token('reportedUuid'), file: false },
      acted('handledById'),
    ],
    omit: ['reportedUserId', 'reportedUuid', 'handledById'],
  },

  // ---------------------------------------------------------------- Bricks
  Bot: {
    // Their Bricks are purged like a deleted Brick; bots of theirs in a universe go with their data (the step)
    parts: [{ mine: id('ownerId'), erase: 'step' }, acted('createdById'), acted('updatedById'), acted('instructionsChangedById')],
    omit: ['instructionsChangedById'],
    names_nobody: ['createRequestName'],
  },
  // A Brick a team shares: their place in one goes with the account; who added or invited whom stays without them
  BrickMember: { parts: [{ mine: id('userId'), erase: 'cascade' }, acted('invitedById')], omit: ['invitedById'] },
  BrickTeam: { parts: [acted('addedById')] },
  // A request one of their Bricks sent another of them, with its answer
  BrickWorkCard: { parts: [{ mine: id('ownerId'), erase: 'delete' }], omit: ['claim', 'admitted'], names_nobody: ['matrixUserId', 'toName'] },
  BrickWorkCardLeftover: nothing('Ids of cards waiting to be removed.'),
  DefaultBrick: own('userId'),
  BrickVisit: own('userId'),
  BrickMet: own('userId'),
  BrickHome: own('placedById'),
  BrickOffer: own('userId'),
  GuestBrickReply: { parts: [{ mine: ref('guestKey'), erase: 'delete' }] },
  GuestBrickHandover: { parts: [{ mine: id('userId'), erase: 'cascade' }], names_nobody: ['guestKey'] },
  GuestBrickPendingHandover: { parts: [{ mine: id('userId'), erase: 'cascade' }], names_nobody: ['guestKey'] },
  BrickItem: own('ownerId', 'cascade', { names_nobody: ['setBy', 'pausedBy'] }),
  BrickItemRun: inside((p) => ({ item: { ownerId: p.userId } })),
  BrickCheckRecord: own('ownerId'),
  BrickCheckAction: { parts: [{ mine: id('actorId'), erase: token('actorId') }] },
  BrickTemplate: { parts: [{ mine: id('makerId'), erase: 'cascade' }, acted('pickedById')], omit: ['pickedById'] },
  BrickTemplateVersion: inside((p) => ({ template: { makerId: p.userId } })),
  BrickTemplateUse: { parts: [{ mine: id('makerId'), erase: () => ({ makerId: null, makerName: GONE }), file: false }] },
  BrickTemplateStar: own('userId'),
  BotAccessRule: own('userId'),
  BotMcpServer: { parts: [{ mine: theirBrick, erase: 'with' }, acted('connectedById')], omit: ['connectedById'] },
  BotMcpTool: { parts: [acted('confirmedById'), acted('movedById')], names_nobody: ['personHeading'] },
  BotReplyLimitHit: { parts: [{ mine: ref('talkedUserId'), erase: 'delete' }] },
  ReplyWindow: { parts: [{ mine: (p) => ({ OR: p.keys.map((k) => ({ key: { endsWith: `:${k}` } })) }), erase: 'delete', file: false }] },
  BotActionRequest: { parts: [{ mine: (p) => ({ requesterKey: { in: [...p.refs, ...p.keys] } }), erase: 'delete' }], names_nobody: ['conversationKey', 'rememberScope'] },
  BotActionDecision: { parts: [{ mine: (p) => ({ actorKey: { in: [...p.refs, ...p.keys] } }), erase: nulled('actorKey') }] },
  BotActionGrant: { parts: [{ mine: (p) => ({ requesterKey: { in: [...p.refs, ...p.keys] } }), erase: 'delete' }], names_nobody: ['conversationKey'] },
  BotActionAttempt: nothing('Goes with its request.'),
  BotVoiceDraft: { parts: [acted('updatedById')] },
  BotVoiceRevision: { parts: [acted('publishedById')] },
  BrickReportProblem: nothing('Counted problems, no person.'),
  BrickReportNote: {
    // The note stays as a count without the person: their words and what stood for them are emptied, as "Take it back" does
    parts: [{ mine: (p) => ({ personKey: { in: p.refs.map((r) => reportPersonHash(`person:${r}`)) } }), erase: () => ({ words: '', wordsAt: null, context: Prisma.JsonNull, personKey: null, ownerHash: null, eventKey: null }) }],
    omit: ['personKey', 'ownerHash', 'eventKey', 'eventLease'],
  },
  BrickReportNotice: nothing('That a fix notice went out once, under a one-way code.'),

  // ---------------------------------------------------------------- chats and memory with Bricks
  BotsConversation: { parts: [{ mine: (p) => ({ OR: [{ userId: p.userId }, { userUuid: { in: p.refs }, userId: null }] }), erase: 'step' }], names_nobody: ['userName'] },
  BotsMemory: { parts: [{ mine: (p) => ({ OR: [{ userId: p.userId }, { userUuid: { in: p.refs }, userId: null }] }), erase: 'step' }], names_nobody: ['userName'] },
  // Marks the bot server reads so it cannot save the memory back. It removes each one once it has dropped the person
  BotMemoryForget: { parts: [{ mine: ref('userUuid'), erase: 'step', file: false }] },
  // The note that one was reported. A save from before the report may still be running, and the note holds it back. A timer
  // drops it within the hour (lib/forget-notes-sweep.ts). Deletion only drops the notes under an id that holds the address
  BotMemoryForgetDone: { parts: [{ mine: ref('userUuid'), erase: 'expires', file: false }] },
  BotMemoryItemForget: { parts: [{ mine: ref('userUuid'), erase: 'delete', file: false }] },
  BotsMetric: nothing('Numbers per Brick.'),
  BotsTestResult: nothing('Test results per Brick.'),
  BotFile: {
    parts: [{ mine: (p) => ({ OR: [{ ownerId: p.userId }, { personRef: { in: p.refs }, ownerId: null }] }), erase: 'step' }],
    omit: ['seenBy', 'personRef', 'bucket', 'fileId'],
    names_nobody: ['seenBy', 'name', 'chatKind', 'chatRef'],
  },
  BotFilePart: inside((p) => ({ file: { ownerId: p.userId } })),
  BotFileCounter: nothing('A number per Brick.'),
  // Files they deleted, kept 30 days. Deleting the account clears them for good (lib/account/erase.ts)
  DriveTrash: { parts: [{ mine: id('ownerId'), erase: 'step' }], omit: ['row', 'bucket', 'fileId'] },
  BotFileRemoval: nothing('Stored files waiting to be removed.'),
  BotFileRemovalEarlier: nothing('Stored files listed by the release before, waiting to be removed.'),
  BrickRemoval: nothing('Ids of removed Bricks.'),
  FileReview: { parts: [{ mine: id('personId'), erase: 'delete' }], names_nobody: ['fileName'] },
  FileReviewItem: inside((p) => ({ review: { personId: p.userId } }), { names_nobody: ['name'] }),

  // ---------------------------------------------------------------- artifacts, the team library and Discover
  Artifact: { parts: [{ mine: id('ownerId'), erase: 'step' }], omit: ['chatRef'], names_nobody: ['makerName', 'chatKind', 'chatRef', 'copiedFromId'] },
  ArtifactVersion: {
    parts: [
      { mine: (p) => ({ artifact: { ownerId: p.userId } }), erase: 'with' },
      { mine: id('askedById'), erase: () => ({ askedById: null, askedByName: null }), file: false },
    ],
    omit: ['askedById', 'askedByName', 'fileKey'],
    names_nobody: ['askedByName'],
  },
  ArtifactPass: own('userId'),
  ArtifactRetiredFile: nothing('Stored files waiting to be removed.'),
  ArtifactFact: { parts: [{ mine: id('userId'), erase: 'step' }], names_nobody: ['fromScope', 'fromChange'] },
  ArtifactRender: nothing('One opening, no person.'),
  ArtifactStar: { parts: [{ mine: id('userId'), erase: 'delete' }] },
  // A copy put in a team's library belongs to the team: it stays, without the person's name
  LibraryItem: { parts: [{ mine: id('addedById'), erase: () => ({ addedById: null, addedByName: GONE }) }, acted('withdrawnById'), acted('platformRemovedById')], omit: ['withdrawnById', 'platformRemovedById'], names_nobody: ['makerName', 'addedByName'] },
  LibraryItemVersion: { parts: [{ mine: id('addedById'), erase: () => ({ addedById: null, addedByName: GONE }) }], omit: ['fileKey', 'mediaKeys'], names_nobody: ['addedByName'] },
  LibraryShelf: nothing('A team’s shelves.'),
  LibraryShelfItem: nothing('What is on a shelf.'),
  LibraryPass: own('userId'),
  LibraryPendingFile: nothing('Stored files waiting to be removed.'),
  LibraryReport: own('reporterId'),
  LibraryPlatformReport: { parts: [{ mine: id('reporterId'), erase: 'cascade' }, acted('closedBy')], omit: ['closedBy'] },
  LibraryPlatformRemoval: { parts: [acted('removedById', token('removedById')), acted('putBackById')] },
  // The database removes their gallery with the account and keeps its name reserved, so nobody else can take it
  // (trigger user_discover_galleries). lib/account/erase.ts then takes their id off what stays
  DiscoverMaker: own('userId', 'step'),
  DiscoverHandleReservation: own('userId', 'step'),
  DiscoverCollection: own('ownerId', 'step'),
  DiscoverCollectionEntry: inside((p) => ({ collection: { ownerId: p.userId } }), { names_nobody: ['subjectId'] }),
  DiscoverShelf: nothing('Shelves of Discover.'),
  DiscoverItem: { parts: [acted('lockedById')] },
  DiscoverListing: nothing('Goes with its item.'),
  DiscoverHold: nothing('Holds on content.'),
  DiscoverGate: nothing('Generations of content.', ['subjectId']),
  DiscoverClock: nothing('A counter.'),
  DiscoverEvent: { parts: [acted('actorId')] },
  DiscoverCase: { parts: [{ mine: id('reporterId'), erase: nulled('reporterId') }, acted('handledBy')], omit: ['handledBy', 'reporterId'] },

  // ---------------------------------------------------------------- Apps
  AppConnection: { parts: [{ mine: id('ownerId'), erase: 'cascade' }, acted('connectedById')], omit: ['definition', 'connectedById'], names_nobody: ['name'] },
  GitHubRepoKey: nothing('Keys. Go with their connection.'),
  AppLend: { parts: [acted('lentById')] },
  AppKeyRequest: own('ownerId', 'cascade', { omit: ['definition'] }),
  AppKeyCall: { parts: [{ mine: id('ownerId'), erase: 'delete' }] },
  AppPageJob: own('ownerId'),
  AppPageOrder: {
    // A seller's record of a sale stays, without the buyer's account and without saying whose it was
    parts: [
      { mine: id('ownerId'), erase: (p) => ({ ownerId: p.token, checkoutUrl: null }) },
      { mine: (p) => ({ buyerKey: accountBuyerKey(p.userId) }), erase: (p) => ({ buyerKey: p.token, visitorHash: p.token, checkoutUrl: null }) },
    ],
    omit: ['visitorHash', 'buyerKey'],
    names_nobody: ['visitorHash'],
  },
  AppPageOrderEvent: nothing('Goes with its order.'),
  AppConnectionManager: { parts: [{ mine: id('userId'), erase: 'cascade' }, acted('addedById')], omit: ['addedById'] },
  AppUse: nothing('Counts per App and universe.'),
  AppRoute: { parts: [acted('changedById')] },
  AppUseOutcome: nothing('Outcomes per App.'),
  AppAsk: { parts: [{ mine: (p) => ({ personKey: { in: [...p.keys, ...p.keys.map(appAskHash)] } }), erase: 'delete' }], omit: ['personKey'], names_nobody: ['name', 'nameKey'] },
  AppShare: { parts: [acted('sharedById')] },
  AppShareJob: nothing('Goes with its share.', ['toolName']),
  AppShareUse: { parts: [{ mine: key('askerKey'), erase: (p) => ({ askerKey: `person:${p.token}` }) }], names_nobody: ['toolName'] },
  AppCatalogEntry: nothing('The App catalogue.'),
  AppAction: nothing('The App catalogue.'),
  AppActionCatalog: nothing('The App catalogue.'),
  AppSetupAsk: own('personId'),
  AppSetupAudit: { parts: [{ mine: id('userId'), erase: token('userId') }] },
  ProviderApp: nothing('The App catalogue.', ['name', 'nameKey']),
  ProviderAppSync: nothing('The App catalogue.'),

  // ---------------------------------------------------------------- AI and voice keys, usage
  BotsAiProvider: own('ownerId', 'cascade', { omit: ['settings', 'refusedBricks'], names_nobody: ['name'] }),
  AiKeyLend: nothing('Goes with its key.'),
  VoiceProvider: { parts: [{ mine: id('ownerId'), erase: 'cascade' }, acted('createdById')], omit: ['createdById'], names_nobody: ['name', 'defaultVoiceName'] },
  VoiceKeyLend: nothing('Goes with its key.'),
  VoiceKeyUsage: nothing('Counts per key and Brick.'),
  BotsAiUsage: {
    parts: [
      { mine: ref('talkedUserId'), erase: token('talkedUserId') },
      { mine: id('talkedPersonId'), erase: nulled('talkedPersonId'), file: false },
      { mine: id('keyOwnerId'), erase: token('keyOwnerId'), file: false },
    ],
    omit: ['keyOwnerId', 'talkedUserId', 'talkedPersonId', 'reportKey'],
  },
  VoiceReplyUse: { parts: [{ mine: key('personKey'), erase: (p) => ({ personKey: `person:${p.token}` }) }] },
  VoiceListenUse: nothing('Seconds per Brick and day.'),
  // A turn's row only guards one voice note; what it cost is in the meter's books, which stay
  VoiceNoteTurn: { parts: [{ mine: key('personKey'), erase: 'delete' }], omit: ['buffer', 'providerRefs'], names_nobody: ['target', 'payer'] },
  VoiceNoteCleanup: nothing('Voice files waiting to be removed.'),

  // ---------------------------------------------------------------- money: the totals stay, the person is cut out
  MeterEvent: {
    parts: [
      { mine: key('personKey'), erase: (p) => ({ personKey: `person:${p.token}`, detail: Prisma.DbNull }) },
      { mine: id('personId'), erase: token('personId') },
      { mine: id('payerPersonId'), erase: token('payerPersonId'), file: false },
    ],
    names_nobody: ['payerKind'],
  },
  MeterReservation: {
    parts: [
      { mine: key('personKey'), erase: (p) => ({ personKey: `person:${p.token}`, terms: Prisma.DbNull }) },
      { mine: id('personId'), erase: token('personId') },
    ],
  },
  MeterGrant: { parts: [{ mine: id('personId'), erase: (p) => ({ personId: p.token, note: null }) }, acted('givenById', token('givenById'))], omit: ['givenById'] },
  MeterGrantClosedKey: nothing('Keys of grants.'),
  MeterRequest: { parts: [{ mine: id('personId'), erase: token('personId') }] },
  MeterAllowanceChange: { parts: [acted('createdById', token('createdById'))] },
  SpendRule: { parts: [{ mine: id('ownerPersonId'), erase: 'delete' }, acted('createdById', token('createdById')), acted('endedById', token('endedById'))] },
  TaskReceipt: {
    parts: [
      { mine: id('personId'), erase: (p) => ({ personId: p.token, title: 'A task', actions: Prisma.DbNull }) },
      { mine: id('payerPersonId'), erase: (p) => ({ payerPersonId: p.token, payerName: null }), file: false },
    ],
    omit: ['payerPersonId', 'payerName'],
    names_nobody: ['payerName', 'payerKind'],
  },
  CreditCategory: nothing('Kinds of credit.'),
  FundingAccount: { parts: [{ mine: id('ownerKey'), erase: (p) => ({ ownerKey: p.token, name: 'Deleted account' }) }], names_nobody: ['name'] },
  FundingAccountAdmin: { parts: [{ mine: id('userId'), erase: 'delete' }, acted('addedById', token('addedById'))], omit: ['addedById'] },
  GrantProgram: { parts: [acted('createdById', token('createdById'))] },
  GrantRule: { parts: [acted('createdById', token('createdById'))], names_nobody: ['recipientType', 'recipientUniverseId', 'recipientMode'] },
  GrantRecipient: { parts: [{ mine: id('userId'), erase: 'delete' }] },
  CreditLot: {
    parts: [
      { mine: id('personId'), erase: (p) => ({ personId: p.token, note: null }) },
      { mine: (p) => ({ subjectKey: `person:${p.userId}` }), erase: (p) => ({ subjectKey: `person:${p.token}`, note: null }) },
    ],
  },
  CreditIssueSkip: { parts: [{ mine: id('personId'), erase: 'delete' }] },
  CreditHold: {
    parts: [
      { mine: id('personId'), erase: (p) => ({ personId: p.token, askerKey: null, detail: Prisma.DbNull }) },
      { mine: (p) => ({ askerKey: { in: [...p.refs, ...p.keys] } }), erase: nulled('askerKey'), file: false },
    ],
    omit: ['askerKey'],
  },
  CreditAllocation: nothing('Parts of a hold.'),
  CreditRefund: nothing('Refunds of holds.'),
  CreditRefundRequest: nothing('Refund asks of holds.'),
  CreditClosedKey: nothing('Keys of holds.'),
  InstantRun: { parts: [{ mine: id('personId'), erase: (p) => ({ personId: p.token, providerUserId: p.token, detail: Prisma.DbNull }) }] },
  InstantRefund: { parts: [{ mine: id('personId'), erase: token('personId') }] },
  InstantSessionCheck: nothing('Checks of provider sessions.'),
  CodeJob: { parts: [{ mine: id('personId'), erase: (p) => ({ personId: p.token, providerUserId: p.token, result: Prisma.DbNull, connectionId: null }) }] },
  OwnedResult: { parts: [{ mine: id('ownerId'), erase: 'step' }], omit: ['storageKey'], names_nobody: ['makerName', 'name'] },

  // ---------------------------------------------------------------- computers
  BrickComputer: { parts: [{ mine: theirBrick, erase: 'with' }], omit: ['providerRef', 'markParts', 'markRunners'] },
  BrickInputSocket: nothing('Open screens of a Brick.'),
  ComputerArchive: nothing('Saved copies of a Brick’s computer; the Brick’s purge deletes them.'),
  ComputerColdRun: nothing('Seconds of a Brick’s computer.'),
  BrickPurge: { parts: [{ mine: id('ownerId'), erase: token('ownerId'), file: false }] },
  SavedCopyWrite: nothing('A save under way.'),
  ComputerReconcile: nothing('Checks with the computer provider.'),
  // Jobs they started, also on other people's Bricks
  ComputerJob: { parts: [{ mine: id('personId'), erase: 'step' }], omit: ['agentSessionId', 'agentResponseId', 'ownerRun', 'startKey'], names_nobody: ['endedBy', 'ownerRun'] },
  ComputerJobNote: inside(theirJob),
  ComputerJobStep: inside(theirJob),
  ComputerJobPause: nothing('Goes with its job.'),
  ComputerJobTelling: nothing('Goes with its job.'),
  ComputerJobVisit: inside(theirJob, { names_nobody: ['by'] }),
  ComputerJobFile: { parts: [{ mine: id('ownerId'), erase: 'step' }], names_nobody: ['makerName', 'name'] },
  ComputerStartMark: nothing('Marks of a start.'),
  ComputerJobFault: nothing('Goes with its job.'),
  ComputerGiveBackDecision: { parts: [{ mine: id('personId'), erase: token('personId') }] },
  ComputerRefundObligation: { parts: [{ mine: id('personId'), erase: token('personId') }] },
  ComputerEffect: nothing('Goes with its job.'),
  ComputerJobToken: nothing('Sign-ins of a job. Go with it.'),
  ComputerJobInput: inside(theirJob, { names_nobody: ['name'] }),
  ComputerJobCommand: { parts: [{ mine: id('personId'), erase: 'delete', file: false }] },
  ComputerPowerOp: nothing('Power changes of a computer.'),
  ComputerStartAttempt: { parts: [{ mine: id('personId'), erase: 'delete', file: false }] },
  ComputerFinishIntent: nothing('Goes with its job.'),

  // ---------------------------------------------------------------- avatar catalogue, decision model
  AvatarSet: nothing('The avatar catalogue.', ['name', 'sourceOwnerType']),
  AvatarLayer: nothing('The avatar catalogue.', ['name']),
  AvatarCompanion: nothing('The avatar catalogue.', ['name']),
  AvatarSetScope: nothing('The avatar catalogue.'),
  AvatarEntitlementPolicy: { parts: [{ mine: ref('subjectValue'), erase: 'delete', file: false }], names_nobody: ['subjectType'] },
  AvatarSetAuditLog: { parts: [acted('actorId')] },
  DecisionSlot: nothing('Settings of the decision model.'),
  DecisionRevision: { parts: [acted('createdById')] },
  DecisionEvent: { parts: [acted('actorId')] },
  DecisionJob: nothing('About content, not people.', ['subjectRef']),
  DecisionLog: nothing('About content, not people.', ['subjectRef']),
};
