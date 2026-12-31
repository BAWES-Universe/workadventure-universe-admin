/**
 * What the asking bot server says it can do (the `X-Brick-Accepts` header). One from before says nothing: it would run a picked
 * reminder on a model, and word "no usage" as a wait that ends, so it is given neither. Reminders wait, unspent, for one that can.
 */
export interface BotServerAccepts {
  itemReminder: boolean;
  noUsageNotice: boolean;
  /** It can say that Universe AI's monthly total slowed a watch or task. */
  slowNotice: boolean;
}
export const ACCEPTS_ALL: BotServerAccepts = { itemReminder: true, noUsageNotice: true, slowNotice: true };

export function botServerAccepts(header: string | null): BotServerAccepts {
  const names = new Set((header ?? '').split(',').map((name) => name.trim()));
  return { itemReminder: names.has('item_reminder'), noUsageNotice: names.has('no_usage_notice'), slowNotice: names.has('slow_notice') };
}
