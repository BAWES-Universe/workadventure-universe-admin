/** A backup's problem in plain words, in English and Arabic. Used by the Server page and the Issues page. */
import type { BackupProblem } from './server-types';

/** "orbit" → "Orbit", "old-uploads" → "Old uploads". */
export const titled = (name: string) => {
  const words = name.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** What a copied thing is called: "App database", "Uploads". */
export function itemName(item: { name: string; database: boolean }, ar = false): string {
  const name = titled(item.name);
  if (!item.database || /database$/i.test(name)) return name;
  return ar ? `قاعدة بيانات ${name}` : `${name} database`;
}

const daysAr = (n: number) => (n === 1 ? 'يوم' : n === 2 ? 'يومين' : n <= 10 ? `${n} أيام` : `${n} يومًا`);
const hoursAr = (n: number) => (n === 1 ? 'ساعة' : n === 2 ? 'ساعتين' : n <= 10 ? `${n} ساعات` : `${n} ساعة`);

const UNITS: Record<NonNullable<BackupProblem['unit']>, string> = { rows: 'صف', files: 'ملف', keys: 'مفتاح' };

/** "48,200 rows" */
export function heldCount(count: number, unit: NonNullable<BackupProblem['unit']>, ar = false): string {
  return ar ? `${count.toLocaleString('en-US')} ${UNITS[unit]}` : `${count.toLocaleString('en-US')} ${count === 1 ? unit.slice(0, -1) : unit}`;
}

export function backupSentence({ code, item, days = 0, hours = 0, before, now, unit }: BackupProblem, ar = false): string {
  const thing = item ? itemName(item, ar) : null;
  const the = thing ? (item!.database ? `The ${item!.name} database` : thing) : 'A part';
  const say = (en: string, arabic: string) => (ar ? arabic : en);
  switch (code) {
    case 'database_unreachable':
      return say(`${the} didn’t answer, so it was not copied.`, `لم ترد ${thing ?? 'قاعدة البيانات'}، فلم تُنسخ.`);
    case 'store_unreachable':
      return say('The place that keeps the copies didn’t answer.', 'المكان الذي يحفظ النسخ لم يرد.');
    case 'unreachable':
      return say(`${the} was not copied: a server didn’t answer.`, `لم يُنسخ ${thing ?? 'جزء'}: لم يرد أحد الخوادم.`);
    case 'no_room':
      return say('There was no room left to make the copy.', 'لم يبق مكان لإنشاء النسخة.');
    case 'password':
      return say('The password for the stored copies was turned down.', 'رُفضت كلمة مرور النسخ المحفوظة.');
    case 'restore_test':
      return say(`${the} was copied, but its restore test failed.`, `نُسخت ${thing ?? 'البيانات'}، لكن اختبار الاسترجاع فشل.`);
    case 'copies_check':
      return say('The stored copies did not pass their check.', 'لم تجتز النسخ المحفوظة الفحص.');
    case 'old_copies':
      return say('The new copy was made, but old copies could not be removed.', 'أُنشئت النسخة الجديدة، لكن تعذر حذف النسخ القديمة.');
    case 'deletion_list':
      return say('The hourly list of deleted items was not saved.', 'لم تُحفظ قائمة المحذوفات لكل ساعة.');
    case 'no_work_disk':
      return say('The backup did not run: its working space needs a disk of its own.', 'لم يعمل النسخ الاحتياطي: مساحة عمله تحتاج إلى قرص خاص بها.');
    case 'stopped':
      return say('The backup stopped before it finished. No known cause was sent.', 'توقف النسخ الاحتياطي قبل أن يكتمل. لم يُرسل سبب معروف.');
    case 'sign_in':
      return say(`${thing ? `${the} was not copied` : 'The backup did not finish'}: a sign-in was turned down.`, `${thing ? `لم يُنسخ ${thing}` : 'لم يكتمل النسخ'}: رُفض تسجيل الدخول.`);
    case 'no_permission':
      return say(`${thing ? `${the} was not copied` : 'The backup did not finish'}: it was not allowed to read something.`, `${thing ? `لم يُنسخ ${thing}` : 'لم يكتمل النسخ'}: لم يُسمح بقراءة شيء.`);
    case 'timed_out':
      return say(`${the} was not copied: it took too long.`, `لم يُنسخ ${thing ?? 'جزء'}: استغرق وقتًا أطول من اللازم.`);
    case 'version':
      return say(`${the} was not copied: the backup tool and the database are different versions.`, `لم يُنسخ ${thing ?? 'جزء'}: إصدار أداة النسخ يختلف عن إصدار قاعدة البيانات.`);
    case 'busy':
      return say('Another backup was still running on the stored copies.', 'كان نسخ آخر يعمل على النسخ المحفوظة.');
    case 'stepped_aside':
      return say('The backup stepped aside for a change to the database.', 'تنحى النسخ الاحتياطي لتغيير في قاعدة البيانات.');
    case 'cannot_open':
      return say('The stored copies could not be opened.', 'تعذر فتح النسخ المحفوظة.');
    case 'held': {
      const counts = before === undefined || now === undefined || !unit ? '' : ar ? ` (كان ${before} ${UNITS[unit]} وصار ${now})` : ` (${before.toLocaleString('en-US')} ${unit} then, ${now.toLocaleString('en-US')} now)`;
      return say(`${the} suddenly has far less than before${counts}. Its older copies are kept.`, `${thing ?? 'جزء'} صار أقل بكثير من قبل فجأة${counts}. النسخ الأقدم محفوظة.`);
    }
    case 'silent':
      return say('Nothing has been heard from this backup since it was accepted.', 'لم يصل شيء من هذا النسخ منذ القبول.');
    case 'quiet':
      return say(`No backup for ${days} ${days === 1 ? 'day' : 'days'}, and no reason was sent.`, `لا نسخة احتياطية منذ ${daysAr(days)}، ولم يُرسل سبب.`);
    case 'never':
      return say('No full backup has finished yet.', 'لم تكتمل أي نسخة كاملة بعد.');
    case 'list_quiet':
      return say(`The hourly list of deleted items has not arrived for ${hours} hours.`, `لم تصل قائمة المحذوفات منذ ${hoursAr(hours)}.`);
    default:
      return say(`${the} was not copied. No known cause was sent.`, `لم يُنسخ ${thing ?? 'جزء'}. لم يُرسل سبب معروف.`);
  }
}
