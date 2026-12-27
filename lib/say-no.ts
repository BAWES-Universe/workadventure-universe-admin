import { memberUsage } from '@/lib/meter-usage';
import { monthOf } from '@/lib/meter-values';
import { dayAndMonth, orbitButton } from '@/lib/assistance';
import type { TellButton } from '@/lib/brick-tell';

/**
 * What a person's Brick says when the answer to "Ask for more" is no: once, with when it is back where that is known, and their own
 * AI account as a way on only where it really helps. No reason is asked of the admin, so none is given.
 */

/** "at 7:00 PM", with the day when it isn't today, in the person's own time. */
export function backAt(at: Date, now: Date, timeZone: string): string {
  const day = (value: Date) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(at).replace(/\s/g, ' ');
  if (day(at) === day(now)) return `at ${time}`;
  if (day(at) === day(new Date(now.getTime() + 24 * 60 * 60_000))) return `at ${time} tomorrow`;
  return `at ${time} on ${new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(at)}`;
}

export async function noWords(personId: string, what: string, timeZone: string | null, now: Date = new Date()): Promise<{ text: string; buttons: TellButton[] }> {
  const no = 'No extra this time.';
  const nextMonth = dayAndMonth(monthOf(now).end);
  if (what === 'replies') {
    const fullAgainAt = timeZone ? await memberUsage(personId, now).then((usage) => usage.chat.fullAgainAt, () => null) : null;
    const back = fullAgainAt && timeZone && new Date(fullAgainAt) > now ? ` Your Universe AI replies are back ${backAt(new Date(fullAgainAt), now, timeZone)}.` : '';
    return { text: `${no}${back}`, buttons: orbitButton('Use my own AI account', '/admin/you/ai-keys') };
  }
  if (what === 'computer') return { text: `${no} I can use the computer again on ${nextMonth}. You can still chat with me.`, buttons: [] };
  // Instant Apps credit: when more comes isn't known here, so no day is promised
  if (what === 'apps') return { text: `${no} You can still chat with me.`, buttons: [] };
  return { text: `${no} I can use your Apps again on ${nextMonth}. You can still chat with me.`, buttons: [] };
}
