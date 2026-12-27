/** How the People page says a moment: in the reader's own time, the way the picture words it. */

const day = (date: Date) => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const time = (date: Date) => date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export const dayWords = (iso: string) => day(new Date(iso));

/**
 * The day something ends. An end at a UTC day's last second (a month-end, or a day picked on this page) is named by that day,
 * not by the next one a reader east of UTC is already in. Any other end is a moment, named by the reader's own day.
 */
export const endDayWords = (iso: string) => {
  const end = new Date(iso);
  return end.toISOString().slice(11, 19) === '23:59:59' ? end.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : day(end);
};

/** "Today, 1:20 PM", "Yesterday, 6:12 PM", "Monday, 11:30 AM", or the day for anything a week old or more. */
export function momentWords(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const midnight = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(date)) / 86_400_000);
  if (days >= 7) return `${day(date)}, ${time(date)}`;
  const name = days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : date.toLocaleDateString('en-US', { weekday: 'long' });
  return `${name}, ${time(date)}`;
}

export function askedWords(iso: string, now: Date = new Date()): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return 'Asked just now';
  const [count, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return `Asked ${count} ${unit}${count === 1 ? '' : 's'} ago`;
}
