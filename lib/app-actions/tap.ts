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

const DELETES = words('DELETE DELETES DESTROY DESTROYS PURGE PURGES ERASE ERASES WIPE WIPES REMOVE REMOVES');
const PAYS = words(
  'PAY PAYS BUY BUYS PURCHASE PURCHASES PAYMENT PAYMENTS PAYOUT PAYOUTS REFUND REFUNDS WITHDRAW WITHDRAWS WITHDRAWAL WITHDRAWALS TRANSFER TRANSFERS CHECKOUT CHECKOUTS SUBSCRIBE SUBSCRIBES TOPUP TOPUPS CHARGE',
);
/** These pay only with a word for making one: "CREATE_ORDER" buys, "UPDATE_ORDER" does not. */
const BUYING_VERBS = words('CREATE CREATES PLACE PLACES SUBMIT SUBMITS CONFIRM CONFIRMS CAPTURE CAPTURES UPGRADE UPGRADES');
const BOUGHT = words('ORDER ORDERS CHARGE CHARGES SUBSCRIPTION SUBSCRIPTIONS PLAN CREDITS');
const READS = words('GET GETS LIST LISTS SEARCH FETCH FIND RETRIEVE READ VIEW DESCRIBE CHECK QUERY COUNT LOOKUP SHOW DOWNLOAD EXPORT');
const SENDS = words('SEND SENDS REPLY REPLIES FORWARD FORWARDS PUBLISH PUBLISHES SHARE SHARES INVITE INVITES POST TWEET');

/** Words of a tool's name, camelCase split ("deleteFile" is DELETE, FILE). */
export const nameWords = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

/** A look-up by its name ("LIST_DELETED_FILES", "GOOGLE_CALENDAR_GET_PAYMENT"): the read verb comes before any paying or deleting word. */
function readsByName(list: readonly string[]): boolean {
  if (list.includes('AND') || list.includes('THEN')) return false;
  for (const word of list) {
    if (READS.has(word)) return true;
    if (DELETES.has(word) || PAYS.has(word) || BUYING_VERBS.has(word)) return false;
  }
  return false;
}

/** A link or page someone else pays on ("CREATE_PAYMENT_LINK"): asking to be paid, not paying. */
const asksToBePaid = (list: readonly string[]): boolean =>
  list.some((word) => word === 'PAYMENT' || word === 'CHECKOUT') && list.some((word) => word === 'LINK' || word === 'PAGE' || word === 'SESSION' || word === 'URL') && !list.some((word) => DELETES.has(word));

/** Trash and labels can be brought back: "Change things", not deleting for good. */
function takesBack(list: readonly string[]): boolean {
  if (list.some((word) => SENDS.has(word) || PAYS.has(word))) return false;
  if (list.includes('LABEL') || list.includes('LABELS')) return true;
  return list.includes('TRASH') && !list.some((word) => word === 'EMPTY' || word === 'DELETE' || word === 'DELETES' || word === 'PURGE' || word === 'PERMANENTLY');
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
  /** The App itself says it destroys: the server's own destructive label, or a key App's DELETE request. */
  destructive?: boolean;
}

/** Whether a tool pays or deletes for good: it only ever runs on a tap. */
export function paysOrDeletes(tool: ToolFacts): boolean {
  const list = nameWords(tool.name);
  if (list.includes('TRASH') && list.includes('EMPTY')) return true;
  if (readsByName(list)) return false;
  if (takesBack(list) || asksToBePaid(list)) return false;
  if (list.some((word) => DELETES.has(word) || PAYS.has(word) || word === 'DELETEPERMANENTLY')) return true;
  if (list.some((word) => BUYING_VERBS.has(word)) && list.some((word) => BOUGHT.has(word))) return true;
  if (list.some((word) => SENDS.has(word))) return false;
  return !!tool.destructive || (!!tool.description && STRONG_WORDS.some((pattern) => pattern.test(tool.description!)));
}

/** Whether a tool under Deletes or sends shows under "Change things": it moves to the trash or changes a label. */
export const showsAsChange = (name: string): boolean => takesBack(nameWords(name));

/**
 * What a tool that pays or deletes does: the person's own choice for it, else their choice for the row, else what it did before the rows
 * were split. Never Right away: that becomes Tap (`asksFirst`). Never stays Never.
 */
export function tapSetting(own: string | null | undefined, row: string | null | undefined, before: string): PayDeleteSetting {
  return (own ?? row ?? before) === 'off' ? 'off' : 'asksFirst';
}
