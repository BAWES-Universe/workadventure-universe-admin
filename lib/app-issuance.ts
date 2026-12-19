import { PLATFORM_ACCOUNT_ID } from './credit-funding';
import { plansFor } from './credit-issue';
import { currentRules, peopleFacts, lotBalances, type Tx } from './credit-store';
import { claimOpen, monthStart, monthEnd, planLot, subjectKeyFor, type PersonFacts, type RuleFacts } from './credit-values';

type Lot = { slotKey: string; periodKey: string; subjectKey: string; programId: string | null; personId: string | null; amountMicros: bigint };
export const buckets = () => ({ instant: 0, computers: 0, flexible: 0 });
export const totalCredit = (g: ReturnType<typeof buckets>) => g.instant + g.computers + g.flexible;
function add(g: ReturnType<typeof buckets>, covers: readonly string[], value: number) {
  if (covers.includes('instant_apps')) {
    if (covers.includes('computers')) g.flexible += value;
    else g.instant += value;
  } else if (covers.includes('computers')) g.computers += value;
}

// Simulate the same award slots, precedence, caps, eligible recipients and
// shared pools as issueOne. The preview never issues a lot or creates a skip.
export function dueCredit(rules: RuleFacts[], people: PersonFacts[], existing: Lot[], now: Date) {
  const amounts = buckets();
  const slots = new Set<string>();
  const spend = new Map<string, number>();
  const reached = new Map<string, Set<string>>();
  const key = (slot: string, subject: string, period: string) => JSON.stringify([slot, subject, period]);
  for (const lot of existing) {
    slots.add(key(lot.slotKey, lot.subjectKey, lot.periodKey));
    if (!lot.programId) continue;
    spend.set(lot.programId, (spend.get(lot.programId) ?? 0) + Number(lot.amountMicros));
    if (lot.personId) {
      const ids = reached.get(lot.programId) ?? new Set<string>();
      ids.add(lot.personId);
      reached.set(lot.programId, ids);
    }
  }
  const dates = new Set([now.getTime()]);
  for (const rule of rules) {
    for (const at of [rule.claimStartsAt, rule.claimEndsAt]) {
      if (at && at > now && at < monthEnd(now)) dates.add(at.getTime());
    }
  }
  for (const time of [...dates].sort((a,b) => a - b)) {
    const at = new Date(time);
    const open = rules.filter(rule => claimOpen(rule, at));
    for (const person of people) {
      for (const { rule } of plansFor(open, person, [])) {
        if (rule.fundingAccountId !== PLATFORM_ACCOUNT_ID) continue;
        const plan = planLot(rule, at);
        if (!plan) continue;
        const slot = key(plan.slotKey, subjectKeyFor(rule, person.id), plan.periodKey);
        if (slots.has(slot)) continue;
        const given = (spend.get(rule.programId) ?? 0) + plan.amountMicros;
        if (rule.totalCapMicros !== null && given > rule.totalCapMicros) continue;
        const ids = reached.get(rule.programId) ?? new Set<string>();
        if (rule.share === 'each' && rule.joinerCap !== null && !ids.has(person.id) && ids.size >= rule.joinerCap) continue;
        ids.add(person.id);
        reached.set(rule.programId, ids);
        spend.set(rule.programId, given);
        slots.add(slot);
        add(amounts, rule.covers, plan.amountMicros);
      }
    }
  }
  return amounts;
}

export async function issuancePlan(tx: Tx, now: Date, monthly?: number) {
  const users = await tx.user.findMany({ where: { isGuest: false }, select: { id: true }, orderBy: { id: 'asc' } });
  const people: PersonFacts[] = [];
  const batch = 1000;
  for (let i = 0; i < users.length; i += batch) {
    people.push(...(await peopleFacts(tx, users.slice(i,i + batch).map(u => u.id))).values());
  }
  let rules = await currentRules(tx, { waitingAfter: now });
  if (monthly !== undefined) {
    rules = rules.filter(r => r.categoryId !== 'instant_apps' || r.programKind !== 'default');
    rules.push({ id: 'preview', programId: 'preview', categoryId: 'instant_apps', version: 1,
      programKind: 'default', benefitKind: 'replace', amount: monthly, schedule: 'monthly', share: 'each',
      recipient: { kind: 'all' }, recipientIds: new Set(), covers: ['instant_apps'], fundingAccountId: PLATFORM_ACCOUNT_ID,
      totalCapMicros: null, joinerCap: null, claimStartsAt: now, claimEndsAt: null, lotExpiresAt: null, lotExpiresInDays: null, settlement: 'free' });
  }
  const lots = await tx.creditLot.findMany({ where: { OR: [{ fundingAccountId: PLATFORM_ACCOUNT_ID }, { periodKey: { in: ['once', now.toISOString().slice(0,7)] } }] },
    select: { id:true, slotKey:true, periodKey:true, programId:true, personId:true, subjectKey:true, amountMicros:true, fundingAccountId:true,
      issuedAt:true, expiresAt:true, covers:true, source:true } });
  const ours = lots.filter(l => l.fundingAccountId === PLATFORM_ACCOUNT_ID);
  const thisMonth = ours.filter(l => l.issuedAt >= monthStart(now) && l.issuedAt < monthEnd(now));
  const issued = thisMonth.reduce((sum,l) => sum + Number(l.amountMicros), 0);
  const replacements = thisMonth.filter(l => l.source === 'replacement').reduce((sum,l) => sum + Number(l.amountMicros), 0);
  const due = dueCredit(rules, people, lots, now);
  const outstanding = buckets();
  for (let i = 0; i < ours.length; i += batch) {
    const slice = ours.slice(i,i + batch);
    const balances = await lotBalances(tx, slice.map(l => l.id));
    for (const lot of slice) {
      const b = balances.get(lot.id);
      if (!b) throw new Error('Balance unavailable');
      add(outstanding, lot.covers, b.heldMicros + (lot.expiresAt && lot.expiresAt <= now ? 0 : b.availableMicros));
    }
  }
  return { issued, replacements, outstanding, due, eligible: people.length, budget: issued + totalCredit(due) };
}
