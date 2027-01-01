/**
 * "Send or post" and "Pay or delete for good" (lib/app-actions/tap.ts): what pays or deletes, and that every choice people made before the
 * two were split is kept, except Right away on paying or deleting, which becomes Tap.
 */
import { paysOrDeletes, showsAsChange, tapSetting } from '@/lib/app-actions/tap';
import { viewOf, type TapTool } from '@/lib/app-actions/tap-facts';
import type { Heading, Setting } from '@/lib/mcp-tool-policy';

const HEADINGS: Heading[] = ['looksUp', 'makesNew', 'changesThings', 'deletesOrSends'];
const SETTINGS: Setting[] = ['rightAway', 'asksFirst', 'off'];

describe('what pays or deletes for good', () => {
  it.each([
    'DELETE_FILE', 'GMAIL_DELETE_MESSAGE', 'deleteProject', 'purge_cache', 'wipe_device', 'DRIVE_EMPTY_TRASH', 'ERASE_DISK', 'destroyServer', 'REMOVE_USER', 'drop_table', 'truncate_table', 'REMOVE_FILE_FROM_TRASH',
    'send_money', 'top_up_wallet', 'topUp', 'checkOut', 'check_out', 'complete_checkout_session', 'execute_trade', 'trade', 'swap', 'add_credits', 'renew_domain',
    'DATAGALACTICA_MCP_TOP_UP_WALLET', 'COINBASE_WALLET_MCP_SWAP', 'AGENT37_CREATE_BILLING_TOP_UP', 'BOOK_FLIGHT',
    'STRIPE_CREATE_CHARGE', 'charge_customer', 'CREATE_ORDER', 'PLACE_ORDER', 'BUY_DOMAIN', 'purchase_credits', 'SEND_PAYMENT', 'CREATE_PAYOUT', 'CREATE_REFUND', 'TRANSFER_FUNDS', 'UPGRADE_PLAN', 'CREATE_SUBSCRIPTION',
  ])('%s is a tap', (name) => {
    expect(paysOrDeletes({ name })).toBe(true);
  });

  it.each([
    'SEND_EMAIL', 'REPLY_TO_THREAD', 'PUBLISH_POST', 'SHARE_FILE', 'INVITE_USER', 'SEND_INVOICE',
    'GET_PAYMENT', 'LIST_DELETED_FILES', 'SEARCH_ORDERS', 'MONEYAPP_AB12_GET_CHARGE', 'LIST_PURCHASES',
    'GMAIL_MOVE_TO_TRASH', 'TRASH_MESSAGE', 'DELETE_LABEL', 'REMOVE_LABEL_FROM_THREAD', 'UPDATE_ORDER', 'CREATE_PAYMENT_LINK', 'CREATE_CHECKOUT_SESSION', 'CREATE_DOCUMENT', 'makepaymentlink',
    'REMOVE_MEMBER', 'remove_background', 'REMOVE_TAG', 'REMOVE_REACTION', 'CREATE_PLAN', 'CREATE_TEST_PLAN', 'SUBSCRIBE_WEBHOOK', 'CREATE_WEBHOOK_SUBSCRIPTION', 'subscribe_to_topic', 'SUBSCRIBE_TO_THREAD', 'git_checkout_branch', 'SEND_VERIFICATION_TOKEN',
  ])('%s is not', (name) => {
    expect(paysOrDeletes({ name })).toBe(false);
  });

  it('takes the App’s own word for it where the name says nothing, and a strong phrase in its description', () => {
    expect(paysOrDeletes({ name: 'cleanup', destructive: true })).toBe(true);
    expect(paysOrDeletes({ name: 'cleanup', description: 'Permanently deletes old builds.' })).toBe(true);
    expect(paysOrDeletes({ name: 'cleanup', description: 'This cannot be undone.' })).toBe(true);
    expect(paysOrDeletes({ name: 'run', description: 'Makes a payment from your card.' })).toBe(true);
    // A send stays a send, and a look-up stays a look-up, whatever the label says
    expect(paysOrDeletes({ name: 'SEND_EMAIL', destructive: true, description: 'This cannot be undone.' })).toBe(false);
    expect(paysOrDeletes({ name: 'LIST_FILES', destructive: true })).toBe(false);
    expect(paysOrDeletes({ name: 'cleanup', description: 'Lists what you may want to delete.' })).toBe(false);
    expect(paysOrDeletes({ name: 'tidy_up' })).toBe(false);
  });

  it('leaves the App’s own name out, and takes its word that something only reads', () => {
    expect(paysOrDeletes({ name: 'CASHFREE_PAYMENTS_MCP_GET_ORDER', app: 'cashfree_payments_mcp' })).toBe(false);
    expect(paysOrDeletes({ name: 'CASHFREE_PAYMENTS_MCP_LIST_REFUNDS' })).toBe(false);
    expect(paysOrDeletes({ name: 'STRIPE_PAYMENTS_BALANCE', app: 'stripe_payments' })).toBe(false);
    expect(paysOrDeletes({ name: 'ETHEREUM_USDC_TRANSFERS_IN', readOnly: true })).toBe(false);
    expect(paysOrDeletes({ name: 'ETHEREUM_USDC_TRANSFERS_IN' })).toBe(true);
    // A label never turns paying or deleting into a look-up
    expect(paysOrDeletes({ name: 'DELETE_FILE', readOnly: true })).toBe(true);
    expect(paysOrDeletes({ name: 'PAY_INVOICE', readOnly: true })).toBe(true);
  });

  it('takes "destructive" on a plain change to mean it overwrites, unless a word says it deletes', () => {
    for (const name of ['notion-update-page', 'UPDATE_ROW', 'ADD_COMMENT', 'SAVE_FILE', 'UPLOAD_FILE', 'RESTORE_PAGE', 'RUN_QUERY']) {
      expect(paysOrDeletes({ name, destructive: true })).toBe(false);
    }
    expect(paysOrDeletes({ name: 'UPDATE_PAGE', destructive: true, description: 'Updates a page, removing blocks that are not sent.' })).toBe(true);
    // A key App's DELETE request is deleting, whatever it is called
    expect(paysOrDeletes({ name: 'update_record', deleteRequest: true })).toBe(true);
  });

  it('shows the trash and labels under Change things', () => {
    for (const name of ['TRASH_MESSAGE', 'DELETE_LABEL', 'REMOVE_LABEL', 'REMOVE_MEMBER']) expect(showsAsChange(name)).toBe(true);
    for (const name of ['SEND_EMAIL', 'DELETE_FILE', 'EMPTY_TRASH', 'SHARE_LABEL']) expect(showsAsChange(name)).toBe(false);
  });

  it('uses the operation method even when the name describes a lookup', () => {
    for (const name of ['LIST_FILES', 'getPayment', 'SEARCH_LABELS']) {
      expect(paysOrDeletes({ name, deleteRequest: true })).toBe(true);
      expect(paysOrDeletes({ name, readOnly: true })).toBe(false);
    }
  });

  it('distinguishes a label change from a label filter', () => {
    for (const name of ['DELETE_FILES_BY_LABEL', 'DELETE_MESSAGES_WITH_LABELS', 'PURGE_THREADS_MATCHING_LABEL', 'REMOVE_FILES_BY_LABEL']) {
      expect(paysOrDeletes({ name })).toBe(true);
      expect(showsAsChange(name)).toBe(false);
    }
    for (const name of ['DELETE_LABEL_BY_ID', 'REMOVE_LABEL_FROM_THREAD', 'ADD_LABEL_TO_EMAIL']) {
      expect(paysOrDeletes({ name, destructive: true })).toBe(false);
      expect(showsAsChange(name)).toBe(true);
    }
  });
});

describe('every choice made before, on every heading', () => {
  const tool = (name: string, heading: Heading, own: Setting | null): TapTool => ({ name, description: null, heading, suggestedHeading: heading, suggestionSource: 'builtIn', setting: own, settingByPerson: own !== null });
  // What each did before: its own choice, else its heading's
  const before = (row: TapTool, settings: Record<Heading, Setting>) => row.setting ?? settings[row.heading as Heading];
  const all: Record<Heading, Setting>[] = [];
  for (const a of SETTINGS) for (const b of SETTINGS) for (const c of SETTINGS) for (const d of SETTINGS) all.push({ looksUp: a, makesNew: b, changesThings: c, deletesOrSends: d });

  it('is what it was, except that Right away on paying or deleting is Tap', () => {
    let checked = 0;
    for (const settings of all) {
      for (const heading of HEADINGS) {
        for (const own of [null, ...SETTINGS]) {
          for (const name of ['SEND_EMAIL', 'TRASH_MESSAGE', 'UPDATE_PAGE', 'DELETE_FILE', 'CREATE_CHARGE']) {
            const row = tool(name, heading, own as Setting | null);
            const view = viewOf(row, settings, null, {});
            const was = before(row, settings);
            const now = view.setting ?? settings[view.heading!];
            const paysOrDeletesIt = name === 'DELETE_FILE' || name === 'CREATE_CHARGE';
            expect(view.tap).toBe(paysOrDeletesIt);
            expect(now).toBe(paysOrDeletesIt && was === 'rightAway' ? 'asksFirst' : was);
            // Nothing is told under a looser heading than it had: what asks every time for Deletes or sends still does
            if (paysOrDeletesIt) expect(view.heading).toBe('deletesOrSends');
            else expect(view.heading).toBe(heading);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(81 * 4 * 4 * 5);
  });

  it('follows the row once someone picks one, keeps a tool’s own choice, and never runs right away', () => {
    expect(tapSetting(null, 'off', 'rightAway')).toBe('off');
    expect(tapSetting(null, 'asksFirst', 'off')).toBe('asksFirst');
    expect(tapSetting('off', 'asksFirst', 'rightAway')).toBe('off');
    expect(tapSetting('asksFirst', 'off', 'off')).toBe('asksFirst');
    expect(tapSetting('rightAway', null, 'rightAway')).toBe('asksFirst');
  });
});

describe('names that say what is done before "MCP", and what "remove from" can put back', () => {
  it.each(['delete_mcp_server', 'remove_mcp_server', 'buy_mcp_credits', 'remove_rows_from_table', 'removeObjectFromBucket', 'remove_message_from_channel', 'TABLE_ROWS_REMOVE', 'FILE_REMOVE', 'REMOVE', 'REMOVE_FILE_FROM_FOLDER', 'remove_documents_from_collection', 'remove_entries_from_database', 'DEEL_CREATE_ON_DEMAND_PAYROLL', 'run_payroll', 'submit_payroll'])('%s is a tap', (name) => {
    expect(paysOrDeletes({ name })).toBe(true);
  });

  it.each(['remove_user_from_team', 'remove_task_from_list', 'remove_page_from_collection', 'REMOVE_ITEM_FROM_CART', 'remove_reaction_from_message', 'remove_tags_from_contact', 'CLAID_AI_BACKGROUND_REMOVE', 'TEAM_MEMBERS_REMOVE', 'ISSUE_TAG_REMOVE', 'ASANA_REMOVE_FOLLOWERS_FOR_PROJECT', 'create_mcp_server', 'list_payroll_runs', 'GET_PAYROLL', 'import_payroll', 'COINBASE_WALLET_MCP_GET_BALANCE'])('%s is not', (name) => {
    expect(paysOrDeletes({ name })).toBe(false);
  });
});
