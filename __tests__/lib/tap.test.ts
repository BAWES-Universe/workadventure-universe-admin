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
    'DELETE_FILE', 'GMAIL_DELETE_MESSAGE', 'deleteProject', 'purge_cache', 'wipe_device', 'DRIVE_EMPTY_TRASH', 'ERASE_DISK', 'destroyServer', 'REMOVE_MEMBER',
    'STRIPE_CREATE_CHARGE', 'charge_customer', 'CREATE_ORDER', 'PLACE_ORDER', 'BUY_DOMAIN', 'purchase_credits', 'SEND_PAYMENT', 'CREATE_PAYOUT', 'CREATE_REFUND', 'TRANSFER_FUNDS', 'UPGRADE_PLAN', 'CREATE_SUBSCRIPTION',
  ])('%s is a tap', (name) => {
    expect(paysOrDeletes({ name })).toBe(true);
  });

  it.each([
    'SEND_EMAIL', 'REPLY_TO_THREAD', 'PUBLISH_POST', 'SHARE_FILE', 'INVITE_USER', 'SEND_INVOICE',
    'GET_PAYMENT', 'LIST_DELETED_FILES', 'SEARCH_ORDERS', 'MONEYAPP_AB12_GET_CHARGE', 'LIST_PURCHASES',
    'GMAIL_MOVE_TO_TRASH', 'TRASH_MESSAGE', 'DELETE_LABEL', 'REMOVE_LABEL_FROM_THREAD', 'UPDATE_ORDER', 'CREATE_PAYMENT_LINK', 'CREATE_CHECKOUT_SESSION', 'CREATE_DOCUMENT', 'makepaymentlink',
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

  it('shows the trash and labels under Change things', () => {
    for (const name of ['TRASH_MESSAGE', 'DELETE_LABEL', 'REMOVE_LABEL']) expect(showsAsChange(name)).toBe(true);
    for (const name of ['SEND_EMAIL', 'DELETE_FILE', 'EMPTY_TRASH', 'SHARE_LABEL']) expect(showsAsChange(name)).toBe(false);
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
            const view = viewOf(row, settings, null, false);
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
