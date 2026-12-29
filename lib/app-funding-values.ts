import { HOBBY_INSTANT_MICROS, PRO_PLAN_CREDIT_MICROS } from './composio-rates';
type Amounts = { instant: number; computers: number; flexible: number };
const nonnegative = (v: number) => Math.max(0, v);

export function headroom(credit: number, other: number, quick: number, limit: number) {
  const allocation = nonnegative(credit - other);
  const beforeMoney = nonnegative(allocation - quick);
  const underLimit = nonnegative(limit - quick);
  return { allocation, beforeMoney, underLimit, remaining: nonnegative(credit - other - quick),
    extra: nonnegative(limit + other - credit), spendable: Math.min(beforeMoney, underLimit) };
}

// Each source may have to cover the entire flexible amount. These maxima
// describe different possible choices and are never added together.
export function sources(due: Amounts, unspent: Amounts, appsRoom: number, computerRoom: number) {
  const instant = due.instant + unspent.instant;
  const computers = due.computers + unspent.computers;
  const flexible = due.flexible + unspent.flexible;
  return { instant, computers, flexible, combined: instant + computers + flexible,
    appsMax: instant + flexible, computersMax: computers + flexible,
    appsGap: nonnegative(instant + flexible - appsRoom),
    computerGap: nonnegative(computers + flexible - computerRoom) };
}

export function sharedView(plan: 'pro' | 'hobby', limit: number, quick: number, instant: number, keyed: number, accounts: number) {
  const hobby = plan === 'hobby';
  const included = hobby ? 0 : PRO_PLAN_CREDIT_MICROS;
  const other = instant + keyed + accounts;
  const view = headroom(included, other, quick, limit);
  const appsRoom = hobby ? nonnegative(HOBBY_INSTANT_MICROS - instant)
    : nonnegative(included - other - Math.max(quick, limit));
  return { ...view, hobby, included, appsRoom, other,
    extra: hobby ? 0 : view.extra, spendable: hobby ? 0 : view.spendable };
}

export function crossedLevels(used: number, included: number, levels: number[]) {
  return included <= 0 ? [] : levels.filter(level => used * 100 >= included * level);
}
