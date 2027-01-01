/**
 * "Send or post" and "Pay or delete for good" (one App page, Khalid 27 Dec 2026: "for paying and deleting tap is required").
 *
 * The heading `deletesOrSends` stays what it is, so everything that already asks every time for it (a card, no "allow more", goals) still
 * does. What is new is that some of its tools are only ever run on a tap: they pay (money leaves a card, or credits or a plan are bought)
 * or they delete for good (the App can't bring it back). Their choice is Tap or Never, never Right away.
 *
 * Worked out from the name, the words and the App's own labels on every read, so a rule that gets better applies at once and no stored
 * heading has to move. The bot server reads the answer (`tap` on a tool) and never works it out itself except for an action with no row.
 * Unclear cases tap: a tap too many is a nuisance, a delete or a payment too many can't be taken back.
 */

export type PayDeleteSetting = 'asksFirst' | 'off';

/** Where a tool shows on the App page: the five rows. */
export type Row = 'looksUp' | 'makesNew' | 'changesThings' | 'sendOrPost' | 'payOrDelete';

const words = (text: string): Set<string> => new Set(text.split(' '));

const DELETES = words('DELETE DELETES DESTROY DESTROYS PURGE PURGES ERASE ERASES WIPE WIPES REMOVE REMOVES TRUNCATE TRUNCATES DELETEPERMANENTLY');
const PAYS = words(
  'PAY PAYS BUY BUYS PURCHASE PURCHASES PAYMENT PAYMENTS PAYOUT PAYOUTS REFUND REFUNDS WITHDRAW WITHDRAWS WITHDRAWAL WITHDRAWALS TRANSFER TRANSFERS CHECKOUT CHECKOUTS SUBSCRIBE SUBSCRIBES TOPUP TOPUPS CHARGE TRADE TRADES SWAP SWAPS DEPOSIT DEPOSITS DONATE',
);
/** Paying however the App labels it: a name with one of these is never taken for a look-up on the App's word alone. */
const PAYS_FOR_SURE = words('PAY PAYS BUY BUYS PURCHASE TOPUP WITHDRAW DONATE');
/** These pay only with a word for making one: "CREATE_ORDER" buys, "UPDATE_ORDER" does not. */
const BUYING_VERBS = words('CREATE CREATES PLACE PLACES SUBMIT SUBMITS CONFIRM CONFIRMS CAPTURE CAPTURES UPGRADE UPGRADES');
const BOUGHT = words('ORDER ORDERS CHARGE CHARGES SUBSCRIPTION SUBSCRIPTIONS CREDITS');
const READS = words('GET GETS LIST LISTS SEARCH FETCH FIND RETRIEVE READ VIEW DESCRIBE CHECK QUERY COUNT LOOKUP SHOW DOWNLOAD EXPORT');
const SENDS = words('SEND SENDS REPLY REPLIES FORWARD FORWARDS PUBLISH PUBLISHES SHARE SHARES INVITE INVITES POST TWEET');

/** What "DROP" loses for good when it is one of these. */
const DATA = words('TABLE TABLES DATABASE DATABASES DB SCHEMA SCHEMAS COLLECTION COLLECTIONS INDEX INDEXES COLUMN COLUMNS VIEW BUCKET KEYSPACE PARTITION NAMESPACE');
/** Money, and things that are money: sending or adding one is paying. */
const MONEY = words('MONEY FUNDS CRYPTO ETH BTC SOL USDC USDT SATS COINS TOKENS TOKEN TRANSACTION GIFT BALANCE CREDITS');
const NOT_MONEY_TOKEN = words('VERIFICATION ACCESS AUTH RESET PUSH DEVICE API REFRESH');
const RENEWABLE = words('DOMAIN DOMAINS SUBSCRIPTION SUBSCRIPTIONS PLAN LICENSE LICENCE MEMBERSHIP');
const BOOKED = words('FLIGHT FLIGHTS HOTEL HOTELS RIDE');
/** Following something is not paying for it. */
const FOLLOWED = words('WEBHOOK WEBHOOKS TOPIC TOPICS THREAD THREADS CHANNEL CHANNELS EVENT EVENTS ISSUE ISSUES NOTIFICATION NOTIFICATIONS FEED MAILING LIST STREAM REPOSITORY REPO CALENDAR');
/** What "remove" takes off and can put back: a tag, a member, a reaction, a picture's background. Delete is never one of these. */
const PUT_BACK = words(
  'BACKGROUND BG TAG TAGS MEMBER MEMBERS REACTION REACTIONS LABEL LABELS ASSIGNEE ASSIGNEES COLLABORATOR COLLABORATORS FOLLOWER FOLLOWERS SUBSCRIBER SUBSCRIBERS WATCHER WATCHERS STAR VOTE BOOKMARK PIN FAVORITE FAVORITES FAVOURITE LIKE FILTER FILTERS PARTICIPANT PARTICIPANTS',
);
/** Ordinary changes an App often labels destructive because they overwrite. */
const PLAIN_VERBS = words('ADD ADDS UPDATE UPDATES EDIT EDITS SAVE SAVES UPLOAD UPLOADS RESTORE RESTORES RUN RUNS SET SETS CREATE CREATES INSERT APPEND PATCH MODIFY WRITE PUT RENAME MOVE COPY IMPORT SYNC ENABLE UPSERT');
const DELETING_TEXT = /\b(delet|remov|eras|destroy|purg|wip(e|es|ed|ing)\b|truncat|drop(s|ped)?\b)/i;

/** What lives on once taken from where it was: a person from a team, a task from a list. Anything else taken "from" somewhere may be gone. */
const LIVES_ON = words('USER USERS PERSON PEOPLE CONTACT CONTACTS GUEST GUESTS ATTENDEE ATTENDEES INVITEE INVITEES REVIEWER REVIEWERS ADMIN ADMINS OWNER OWNERS TASK TASKS ISSUE ISSUES PRODUCT PRODUCTS TRACK TRACKS SONG SONGS VIDEO VIDEOS PROJECT PROJECTS');
/** Places that only point at things: taken out of one, the thing is still there. */
const POINTS_AT = words('CART PLAYLIST QUEUE WATCHLIST COLLECTION FAVORITES FAVOURITES');
/** What is kept nowhere else: taken from anywhere, it is gone. */
const KEPT_HERE = words('ROW ROWS RECORD RECORDS OBJECT OBJECTS FILE FILES MESSAGE MESSAGES COMMENT COMMENTS ENTRY ENTRIES DOCUMENT DOCUMENTS DATA VECTOR VECTORS KEY KEYS');
const HOLDS_DATA = words('TABLE TABLES DATABASE DATABASES DB BUCKET STORAGE');
const PAYROLL = words('PAYROLL PAYROLLS');
const PAYROLL_VERBS = words('RUN RUNS CREATE CREATES SUBMIT SUBMITS APPROVE PROCESS EXECUTE START');
/** A word before "MCP" that says what is done: then nothing before it is only the App's name. */
const DOING = words('REFUND TRANSFER CHECKOUT SUBSCRIBE CHARGE TRADE SWAP DEPOSIT DROP SEND SENDS WIRE ADD LOAD FUND RENEW BOOK UPGRADE EMPTY RUN');

/** Whether "remove" only takes something off that can be put back. `rest` is what follows the word, or what is before it when nothing does. */
function putBack(rest: readonly string[]): boolean {
  const from = rest.indexOf('FROM');
  const what = (from < 0 ? rest : rest.slice(0, from)).filter((word) => word !== 'ID' && word !== 'IDS');
  const by = what.findIndex((word) => word === 'BY' || word === 'FOR' || word === 'WITH' || word === 'WHERE' || word === 'MATCHING');
  const head = (by < 0 ? what : what.slice(0, by)).at(-1);
  if (head && PUT_BACK.has(head)) return true;
  if (from < 0) return false;
  const place = rest.slice(from + 1);
  if (place.some((word) => HOLDS_DATA.has(word)) || (head && KEPT_HERE.has(head))) return false;
  return (!!head && LIVES_ON.has(head)) || place.some((word) => POINTS_AT.has(word));
}

/** Words of a tool's name, camelCase split ("deleteFile" is DELETE, FILE). */
export const nameWords = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

/**
 * The words of what the tool does: the App's own name left out ("CASHFREE_PAYMENTS_MCP_GET_ORDER" gets an order), and two-word ways of
 * saying a thing read as the one word the lists know.
 */
export function actionWords(name: string, app?: string | null): string[] {
  let list = nameWords(name);
  const own = app ? nameWords(app) : [];
  if (own.length > 0 && own.length < list.length && own.every((word, at) => list[at] === word)) list = list.slice(own.length);

  const joined: string[] = [];
  for (let at = 0; at < list.length; at += 1) {
    const two = `${list[at]} ${list[at + 1]}`;
    if (two === 'TOP UP') joined.push('TOPUP');
    else if (two === 'CHECK OUT') joined.push('CHECKOUT');
    else {
      joined.push(list[at]!);
      continue;
    }
    at += 1;
  }

  const mcp = joined.indexOf('MCP');
  const does = (word: string) => [DELETES, PAYS_FOR_SURE, BUYING_VERBS, READS, DOING].some((set) => set.has(word));
  if (mcp >= 0 && mcp < joined.length - 1 && !joined.slice(0, mcp).some(does)) joined.splice(0, mcp + 1);
  const has = (set: ReadonlySet<string>) => joined.some((word) => set.has(word));
  return joined.map((word, at) => {
    const rest = joined.slice(at + 1);
    const then = (set: ReadonlySet<string>) => rest.some((next) => set.has(next));
    if (word === 'DROP' && then(DATA)) return 'DELETE';
    // Checking out a branch is not a purchase
    if (word === 'CHECKOUT' && then(words('BRANCH REF COMMIT TAG FILE FILES'))) return 'SWITCH';
    if ((word === 'SEND' || word === 'SENDS' || word === 'WIRE') && then(MONEY) && !(then(words('TOKEN TOKENS')) && has(NOT_MONEY_TOKEN))) return 'PAY';
    if ((word === 'ADD' || word === 'LOAD' || (word === 'FUND' && at === 0)) && (word === 'FUND' || then(words('CREDITS FUNDS BALANCE MONEY')))) return 'PAY';
    if (word === 'RENEW' && then(RENEWABLE)) return 'PAY';
    if (PAYROLL_VERBS.has(word) && has(PAYROLL) && !has(words('IMPORT IMPORTS REPORT REPORTS'))) return 'PAY';
    if (word === 'BOOK' && then(BOOKED)) return 'PAY';
    if (word === 'UPGRADE' && then(words('PLAN'))) return 'PAY';
    if ((word === 'SUBSCRIBE' || word === 'SUBSCRIBES' || word === 'SUBSCRIPTION' || word === 'SUBSCRIPTIONS') && has(FOLLOWED)) return 'FOLLOW';
    if ((word === 'SWAP' || word === 'SWAPS') && then(words('COLUMN COLUMNS ROW ROWS SLIDE SLIDES PAGE PAGES'))) return 'MOVE';
    // "Remove a tag", "remove a file from a folder": it can be put back. Out of the trash, it can't
    if ((word === 'REMOVE' || word === 'REMOVES') && !has(words('TRASH')) && putBack(rest.length > 0 ? rest : joined.slice(Math.max(0, at - 1), at))) return 'TAKE';
    return word;
  });
}

/** A look-up by its name ("LIST_DELETED_FILES", "GOOGLE_CALENDAR_GET_PAYMENT"): the read verb comes before any paying or deleting word. */
function readsByName(list: readonly string[]): boolean {
  if (list.includes('AND') || list.includes('THEN')) return false;
  for (const word of list) {
    if (READS.has(word)) return true;
    if (DELETES.has(word) || PAYS.has(word) || BUYING_VERBS.has(word)) return false;
  }
  return false;
}

/** A link or page someone else pays on ("CREATE_PAYMENT_LINK"): asking to be paid, not paying. Completing a checkout session is paying. */
const asksToBePaid = (list: readonly string[]): boolean =>
  list.some((word) => word === 'PAYMENT' || word === 'CHECKOUT') &&
  list.some((word) => word === 'LINK' || word === 'PAGE' || word === 'SESSION' || word === 'URL') &&
  !list.some((word) => DELETES.has(word) || /^(COMPLETE|CONFIRM|CAPTURE|SUBMIT|EXECUTE|PROCESS|APPROVE|FINALI[SZ]E|PAY|PAYS)$/.test(word));

/** Trash and labels can be brought back: "Change things", not deleting for good. */
function takesBack(list: readonly string[]): boolean {
  if (list.some((word) => SENDS.has(word) || PAYS.has(word))) return false;
  // The action changes a label itself. A label used to select files or messages says nothing about what happens to them.
  const action = list.findIndex((word) => DELETES.has(word) || PLAIN_VERBS.has(word) || word === 'TAKE');
  if (action >= 0 && /^LABELS?$/.test(list[action + 1] ?? '') &&
      !list.slice(action + 2).some((word) => DELETES.has(word) || word === 'AND' || word === 'THEN')) return true;
  return list.includes('TRASH') && !list.some((word) => word === 'EMPTY' || word === 'DELETE' || word === 'DELETES' || word === 'PURGE' || word === 'PERMANENTLY' || word === 'REMOVE' || word === 'REMOVES');
}

/** A description that says it deletes for good or takes money. Only strong phrases: a passing "delete" in a sentence is not one. */
const STRONG_WORDS: readonly RegExp[] = [
  /\bpermanent(ly)?\s+(delet|remov|eras|destroy)/i,
  /\b(cannot|can't|can not|can’t)\s+be\s+(undone|recovered|restored)\b/i,
  /\birreversibl/i,
  /^\s*(deletes?|destroys?|purges?|erases?|wipes?)\b/i,
  /\bcharges?\s+(the|your|a)\s+(card|customer|account|payment method)\b/i,
  /\b(makes?|creates?|submits?|places?)\s+(a\s+|an\s+)?(payment|purchase|charge)\b(?!\s+(link|page|request|session))/i,
];

export interface ToolFacts {
  name: string;
  description?: string | null;
  /** The App itself says it destroys: the server's own destructive label, or its list's tag. It may only mean "overwrites". */
  destructive?: boolean;
  /** A key App's DELETE request. */
  deleteRequest?: boolean;
  /** The App itself says it only reads. */
  readOnly?: boolean;
  /** The App's own name as its actions start with it, left out before the words are read. */
  app?: string | null;
}

/** Whether a tool pays or deletes for good: it only ever runs on a tap. */
export function paysOrDeletes(tool: ToolFacts): boolean {
  if (tool.deleteRequest) return true;
  const list = actionWords(tool.name, tool.app);
  if (list.includes('TRASH') && list.includes('EMPTY')) return true;
  if (readsByName(list)) return false;
  if (tool.readOnly && !list.some((word) => DELETES.has(word) || PAYS_FOR_SURE.has(word))) return false;
  if (takesBack(list) || asksToBePaid(list)) return false;
  if (list.some((word) => DELETES.has(word) || PAYS.has(word))) return true;
  if (list.some((word) => BUYING_VERBS.has(word)) && list.some((word) => BOUGHT.has(word))) return true;
  if (list.some((word) => SENDS.has(word))) return false;
  if (!!tool.description && STRONG_WORDS.some((pattern) => pattern.test(tool.description!))) return true;
  // "Update page", labelled destructive because it overwrites, is not deleting: the person keeps what they chose for it
  return !!tool.destructive && !(list.some((word) => PLAIN_VERBS.has(word)) && !DELETING_TEXT.test(`${list.join(' ').toLowerCase()} ${tool.description ?? ''}`));
}

/** Whether a tool under Deletes or sends shows under "Change things": it moves to the trash, changes a label or takes something off that can be put back. */
export const showsAsChange = (name: string, app?: string | null): boolean => {
  const list = actionWords(name, app);
  return takesBack(list) || list.includes('TAKE');
};

/**
 * What a tool that pays or deletes does: the person's own choice for it, else their choice for the row, else what it did before the rows
 * were split. Never Right away: that becomes Tap (`asksFirst`). Never stays Never.
 */
export function tapSetting(own: string | null | undefined, row: string | null | undefined, before: string): PayDeleteSetting {
  return (own ?? row ?? before) === 'off' ? 'off' : 'asksFirst';
}
