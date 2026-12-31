/** How the People page says a moment: in the reader's own time, the way the picture words it. */

// Show the same Gregorian day in Arabic, including the month-end of a grant.
const calendar = (ar: boolean) => ar ? 'ar-SA-u-ca-gregory' : 'en-GB';
const day = (date: Date, ar: boolean) => date.toLocaleDateString(calendar(ar), { day: 'numeric', month: 'short' });
const time = (date: Date, ar: boolean) => date.toLocaleTimeString(ar ? 'ar-SA' : 'en-US', { hour: 'numeric', minute: '2-digit' });

export const dayWords = (iso: string, ar = false) => day(new Date(iso), ar);

/**
 * The day something ends. An end at a UTC day's last second (a month-end, or a day picked on this page) is named by that day,
 * not by the next one a reader east of UTC is already in. Any other end is a moment, named by the reader's own day.
 */
export const endDayWords = (iso: string, ar = false) => {
  const end = new Date(iso);
  return end.toISOString().slice(11, 19) === '23:59:59' ? end.toLocaleDateString(calendar(ar), { day: 'numeric', month: 'short', timeZone: 'UTC' }) : day(end, ar);
};

/** "Today, 1:20 PM", "Yesterday, 6:12 PM", "Monday, 11:30 AM", or the day for anything a week old or more. */
export function momentWords(iso: string, now: Date = new Date(), ar = false): string {
  const date = new Date(iso);
  const midnight = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(date)) / 86_400_000);
  if (ar) {
    const name = days >= 7 ? day(date, true) : days <= 0 ? 'اليوم' : days === 1 ? 'أمس' : date.toLocaleDateString('ar-SA', { weekday: 'long' });
    return `${name}، ${time(date, true)}`;
  }
  if (days >= 7) return `${day(date, false)}, ${time(date, false)}`;
  const name = days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : date.toLocaleDateString('en-US', { weekday: 'long' });
  return `${name}, ${time(date, false)}`;
}

export function askedWords(iso: string, now: Date = new Date(), ar = false): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return ar ? 'طلب للتو' : 'Asked just now';
  const [count, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  if (ar) return `طلب ${new Intl.RelativeTimeFormat('ar-SA').format(-count, unit as Intl.RelativeTimeFormatUnit)}`;
  return `Asked ${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

const errors: Record<string, string> = {
  'Type an amount above 0': 'اكتب مقدارًا أكبر من صفر.',
  'Pick a day in the future, up to a year from now': 'اختر يومًا قادمًا خلال سنة من الآن.',
  'Person not found': 'لم يتم العثور على الشخص.',
  'That was already given with other figures.': 'مُنحت هذه الإضافة من قبل بأرقام مختلفة.',
  'That was already given with a different day. Nothing changed.': 'مُنحت هذه الإضافة من قبل بتاريخ مختلف. لم يتغيّر شيء.',
  'That extra has already ended.': 'انتهت هذه الإضافة بالفعل.',
  'Not given. Set “Gifts and extra” on the Limits page first.': 'لم تُمنح الإضافة. حدّد «الهدايا والإضافات» في صفحة الحدود أولًا.',
  'Not given. This month’s budget for “Gifts and extra” is used up.': 'لم تُمنح الإضافة. نفدت ميزانية «الهدايا والإضافات» لهذا الشهر.',
  'Not given. The money couldn’t be added. Nothing changed.': 'لم تُمنح الإضافة. تعذّرت إضافة المال. لم يتغيّر شيء.',
  'That didn’t save. Check your connection and try again.': 'تعذّر الحفظ. تحقّق من اتصالك وحاول مرة أخرى.',
};

export const saveProblem = (error: string | null, ar: boolean) =>
  ar ? errors[error ?? ''] ?? 'تعذّر الحفظ.' : error ?? 'That didn’t save.';
