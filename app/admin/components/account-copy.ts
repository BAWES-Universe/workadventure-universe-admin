/**
 * The words of "Download my data" and "Delete my account" (Orbit #508, #509), in English and Arabic. Arabic is used when the
 * language the person plays in is Arabic, or with none saved, when their browser is.
 */

const arabicRules = new Intl.PluralRules('ar');

/** Arabic counts its nouns four ways: one, two, a few, many. */
function arabic(n: number, one: string, two: string, few: string, many: string): string {
  if (n === 1) return one;
  if (n === 2) return two;
  return `${n} ${arabicRules.select(n) === 'few' ? few : many}`;
}

const EN = {
  section: 'Your account',
  file: 'Download my data',
  fileNone: 'One file with everything Universe keeps about you',
  fileMaking: 'Getting your file ready. We’ll tell you on Orbit.',
  fileFailed: 'Your file could not be made. Try again.',
  fileReady: (until: string, size: string) => `Ready until ${until} · ${size}`,
  get: 'Download',
  getting: 'Downloading…',
  del: 'Delete my account',
  delLine: (days: number) => `You can change your mind for ${days === 1 ? '1 day' : `${days} days`}`,
  again: 'Sign in again first',
  againFile: 'This file holds your private chats, so we check it’s you.',
  againDel: 'Deleting an account is serious, so we check it’s you.',
  signIn: 'Sign in again',
  waiting: 'Waiting for you to sign in…',
  popups: 'Allow pop-ups for Orbit, then try again.',
  failed: 'That didn’t work. Try again.',
  cancel: 'Cancel',
  close: 'Close',
  fileDescription: 'One file with everything Universe keeps about you:',
  fileItems: ['Your profile, friends and the rooms you visited', 'Your chats with Bricks, and messages you sent', 'What each Brick remembers about you', 'Your files and artifacts'],
  fileNote: 'We’ll tell you on Orbit when it’s ready. Only you can open it.',
  make: 'Make my file',
  sharedTitle: 'Hand these over first',
  sharedText: 'Other people use them. Pass each one to somebody, or delete it.',
  universe: (n: number) => `Universe · ${n === 1 ? '1 other member' : `${n} other members`}`,
  brick: (n: number) => (n === 0 ? 'Brick · shared with a team' : `Brick · ${n === 1 ? '1 other person uses it' : `${n} other people use it`}`),
  brickComputer: 'It has a computer with your sign-ins and files, so it can only be deleted.',
  done: 'Not now',
  adminTitle: 'This account is an Orbit administrator',
  adminText: 'Take its email off the administrator list first. Then you can delete the account.',
  title: 'Delete your account?',
  gone: (on: string) => `Everything stops now. This is gone for good on ${on}:`,
  goneItems: ['Your profile, friends and room visits', 'Your universes and Bricks, with their computers and files', 'Your chats with Bricks, and what they remember about you', 'Your artifacts, Apps and AI keys'],
  messages: 'Messages you sent to other people',
  keep: 'Keep them, without my name',
  keepLine: 'What you wrote may still show it was you.',
  erase: 'Erase them',
  eraseLine: 'They also go from other people’s chats.',
  stays: (signIn: string | null) => `What stays: your sign-in account${signIn ? ` at ${signIn}` : ''}, totals of what was used, and any ban or report about you.`,
  older: 'Some older files Bricks made in direct chats may stay stored.',
  address: 'Either way, people you chatted with can still see your chat address, which has the first part of your email.',
  first: 'Download my data first',
  pick: 'Choose what happens to your messages to go on.',
  undo: (on: string) => `Changed your mind? Sign in before ${on} and tap Keep my account.`,
  keepAccount: 'Keep my account',
  leaving: (on: string) => `Your account will be deleted on ${on}`,
  leavingText: 'Your Bricks and Apps are off until then. Keep your account and it all comes back. Some Apps may ask you to sign in again, and a linked device has to be linked again.',
  heldShared: 'It is waiting, because other people use something of yours. Keep your account to hand it over.',
  heldAdmin: 'It is waiting, because this account is an Orbit administrator.',
  signOut: 'Sign out',
};

const AR: typeof EN = {
  section: 'حسابك',
  file: 'تنزيل بياناتي',
  fileNone: 'ملف واحد فيه كل ما يحتفظ به Universe عنك',
  fileMaking: 'نجهّز ملفك. سنخبرك في Orbit.',
  fileFailed: 'تعذّر تجهيز ملفك. حاول مرة أخرى.',
  fileReady: (until, size) => `جاهز حتى ${until} · ${size}`,
  get: 'تنزيل',
  getting: 'جارٍ التنزيل…',
  del: 'حذف حسابي',
  delLine: (days) => `يمكنك التراجع خلال ${arabic(days, 'يوم واحد', 'يومين', 'أيام', 'يومًا')}`,
  again: 'سجّل الدخول مرة أخرى أولًا',
  againFile: 'في هذا الملف محادثاتك الخاصة، لذلك نتأكد أنه أنت.',
  againDel: 'حذف الحساب خطوة كبيرة، لذلك نتأكد أنه أنت.',
  signIn: 'تسجيل الدخول مرة أخرى',
  waiting: 'بانتظار تسجيل دخولك…',
  popups: 'اسمح بالنوافذ المنبثقة في Orbit، ثم حاول مرة أخرى.',
  failed: 'لم ينجح ذلك. حاول مرة أخرى.',
  cancel: 'إلغاء',
  close: 'إغلاق',
  fileDescription: 'ملف واحد فيه كل ما يحتفظ به Universe عنك:',
  fileItems: ['ملفك الشخصي وأصدقاؤك والغرف التي زرتها', 'محادثاتك مع Bricks والرسائل التي أرسلتها', 'ما يتذكره كل Brick عنك', 'ملفاتك وأعمالك'],
  fileNote: 'سنخبرك في Orbit عندما يجهز. لا يفتحه أحد غيرك.',
  make: 'جهّز ملفي',
  sharedTitle: 'سلّم هذه لغيرك أولًا',
  sharedText: 'يستخدمها أشخاص آخرون. سلّم كل واحد منها لشخص، أو احذفه.',
  universe: (n) => `Universe\u200f · ${arabic(n, 'عضو آخر', 'عضوان آخران', 'أعضاء آخرين', 'عضوًا آخر')}`,
  brick: (n) => (n === 0 ? 'Brick\u200f · مشترك مع فريق' : `Brick\u200f · يستخدمه ${arabic(n, 'شخص آخر', 'شخصان آخران', 'أشخاص آخرين', 'شخصًا آخر')}`),
  brickComputer: 'لديه حاسوب فيه تسجيلات دخولك وملفاتك، لذلك لا يمكن إلا حذفه.',
  done: 'ليس الآن',
  adminTitle: 'هذا الحساب مسؤول في Orbit',
  adminText: 'أزل بريده من قائمة المسؤولين أولًا، ثم يمكنك حذف الحساب.',
  title: 'حذف حسابك؟',
  gone: (on) => `يتوقف كل شيء الآن، ويُحذف ما يلي نهائيًا في ${on}:`,
  goneItems: ['ملفك الشخصي وأصدقاؤك وزياراتك للغرف', 'كل Universe وBrick لك، مع الحواسيب والملفات', 'محادثاتك مع Bricks وما تتذكره عنك', 'أعمالك وتطبيقاتك ومفاتيح الذكاء الاصطناعي'],
  messages: 'الرسائل التي أرسلتها إلى الآخرين',
  keep: 'إبقاؤها من دون اسمي',
  keepLine: 'قد يدل ما كتبته على أنك صاحبه.',
  erase: 'محوها',
  eraseLine: 'تختفي أيضًا من محادثات الآخرين.',
  stays: (signIn) => `ما يبقى: حساب تسجيل دخولك${signIn ? ` في ${signIn}` : ''}، ومجاميع الاستخدام، وأي حظر أو بلاغ يخصّك.`,
  older: 'قد تبقى مخزّنة بعض الملفات القديمة التي أنشأها Bricks في المحادثات المباشرة.',
  address: 'في الحالتين، يبقى عنوان محادثتك ظاهرًا لمن راسلتهم، وفيه الجزء الأول من بريدك الإلكتروني.',
  first: 'نزّل بياناتي أولًا',
  pick: 'اختر ما يحدث لرسائلك للمتابعة.',
  undo: (on) => `غيّرت رأيك؟ سجّل الدخول قبل ${on} واضغط «إبقاء حسابي».`,
  keepAccount: 'إبقاء حسابي',
  leaving: (on) => `سيُحذف حسابك في ${on}`,
  leavingText: 'توقفت تطبيقاتك وكل Brick لك حتى ذلك اليوم. أبقِ حسابك ليعود كل شيء. قد تطلب بعض التطبيقات تسجيل الدخول مرة أخرى، ويلزم ربط أي جهاز من جديد.',
  heldShared: 'الحذف مؤجل لأن أشخاصًا آخرين يستخدمون شيئًا يخصّك. أبقِ حسابك لتسلّمه لغيرك.',
  heldAdmin: 'الحذف مؤجل لأن هذا الحساب مسؤول في Orbit.',
  signOut: 'تسجيل الخروج',
};

export type AccountCopy = typeof EN;

/** `language` is what the game saved ("ar-SA"), or null. */
export function accountCopy(language: string | null | undefined): { t: AccountCopy; dir: 'ltr' | 'rtl'; lang: 'en' | 'ar' } {
  const chosen = language || (typeof navigator === 'undefined' ? '' : navigator.language);
  return /^ar(-|$)/i.test(chosen) ? { t: AR, dir: 'rtl', lang: 'ar' } : { t: EN, dir: 'ltr', lang: 'en' };
}

/** "6 January". */
export const dayOf = (when: string | Date, lang: 'en' | 'ar'): string => new Intl.DateTimeFormat(lang === 'ar' ? 'ar-u-nu-latn-ca-gregory' : 'en-GB', { day: 'numeric', month: 'long' }).format(new Date(when));

export function sizeOf(bytes: number, lang: 'en' | 'ar'): string {
  const mb = Math.max(1, Math.round(bytes / 1e6));
  if (mb < 1000) return `${mb} ${lang === 'ar' ? 'م.ب' : 'MB'}`;
  return `${(mb / 1000).toFixed(1)} ${lang === 'ar' ? 'ج.ب' : 'GB'}`;
}
