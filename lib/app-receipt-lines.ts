import type { ReceiptLine, LineEvent } from './task-receipts-values';
import type { AppPayer } from './app-fees';

type Component = { payer?: AppPayer; micros?: number | null; basis?: string };
type Details = { fees?: Record<string,Component>; capExempt?: boolean; memberHoldMicros?: number; customerState?: string };
export const collisionNote = 'Given back, now being checked again. The same receipt matched more than one call. Universe covers the difference.';

function payer(component: Component, readerId: string) {
  const who = component.payer;
  if (who?.kind === 'person') return who.personId === readerId ? 'Your account' : 'Connection owner';
  if (who?.kind === 'universe') return who.universeId ? 'Sponsoring universe' : 'Universe';
  if (who?.kind === 'none') return 'no one';
  return 'unknown';
}

// These lines describe distinct payers. Their amounts are never added to the
// reader's debit or used in place of the task's existing settlement.
export function feeLines(event: LineEvent, readerId: string, hasModel = false): ReceiptLine[] {
  const facts = event.detail as Details | null;
  const fees = facts?.fees;
  const lines: ReceiptLine[] = [];
  const status = event.action === 'settle' ? 'Confirmed' : event.action === 'release' ? 'Failed' : 'Pending';
  if (event.heldAgain) lines.push({ label:'Allowance back on hold', paidBy:'Universe', status:'Pending', note:collisionNote });
  if (event.route === 'app' && !facts?.capExempt) {
    const label = event.action === 'release' ? 'Allowance returned' : event.action === 'settle' ? 'Allowance used' : 'Allowance reserved';
    const amount = facts?.memberHoldMicros ?? event.costMicros;
    lines.push({ label, status, paidBy:'Universe', ...(amount == null ? {note:'Price not known yet'} : {amountMicros:amount}) });
  }
  // A use recorded before fees were kept says nothing about them: no line is made up for it
  if (!fees) return lines;
  for (const [part,label] of [['connector','Universe connector'],['app','App account'],['provider','App service'],['model','Model use']]) {
    if (part === 'model' && hasModel) continue;
    if (part === 'connector' && !fees?.connector) continue;
    if (part === 'app' && event.route === 'instant') continue;
    const c = fees?.[part] ?? {};
    const known = typeof c.micros === 'number' && c.basis !== 'unknown';
    const basis = c.basis === 'estimated' ? 'Estimated' : c.basis === 'paid_by_other' ? 'Billed by the App' :
      part === 'connector' ? 'No Universe connector fee' : known ? 'Recorded' : 'Unknown';
    lines.push({label, paidBy:payer(c,readerId), status:basis,
      ...(known ? {amountMicros:c.micros!} : {note:part === 'model' ? 'Part of normal Brick use. Separate amount unknown.' : 'Price not known yet'})});
  }
  return lines;
}

/** The same charge said once: several uses in one task give one line each for what is alike, with the amounts added up. */
export function sameLinesOnce(lines: ReceiptLine[]): ReceiptLine[] {
  const seen = new Map<string, ReceiptLine>();
  for (const line of lines) {
    const key = JSON.stringify([line.label, line.paidBy, line.status, line.note, line.amountMicros === undefined]);
    const earlier = seen.get(key);
    if (!earlier) seen.set(key, { ...line });
    else if (line.amountMicros !== undefined) earlier.amountMicros = (earlier.amountMicros ?? 0) + line.amountMicros;
  }
  return [...seen.values()];
}

export function warningLevels(used:number, total:number|null, warning:number) {
  if (total === null || total <= 0) return total === 0 ? ['used'] : [];
  return [...(used * 100 >= total * warning ? ['low'] : []), ...(used >= total ? ['used'] : [])];
}
