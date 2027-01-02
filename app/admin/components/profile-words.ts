'use client';

import { useSyncExternalStore } from 'react';

/** The words of your profile card and its form on You, in English and Arabic. Names and addresses stay as they are, isolated with <bdi>. */

const en = {
  giveLabel: 'Give every link a label.',
  notAddress: (value: string) => `“${value}” isn’t a web address. Start it with https://`,
  addName: 'Add your name, so people know what to call you.',
  nameLimit: (count: number) => `Names can be up to ${count} characters.`,
  addressLetters: 'Use letters from A to Z, numbers and single hyphens between them.',
  addressTaken: 'That address is taken. Try another.',
  addressUnavailable: 'That address isn’t available. Try another.',
  failed: 'Couldn’t save your profile. Try again.',
  changedElsewhere: 'Your profile changed somewhere else, so nothing was saved. Reload it, then make your change again.',
  reload: 'Reload',
  saved: 'Saved. This is what people see now.',
  savedInRoom: 'Saved. Close Orbit and everyone in the room sees your new name.',
  savedNextTime: 'Saved. Your new name shows in the game the next time it loads.',
  edit: 'Edit profile',
  loading: 'Loading your profile…',
  loadFailed: 'We couldn’t load your profile.',
  retry: 'Try again',
  unknownLead: 'People don’t know much about you yet.',
  unknownText: 'Add a few words and your links, so people know who you are when they meet you.',
  setUp: 'Set up your profile',
  seenNow: 'This is what people see when they click you, and on your page.',
  name: 'Name',
  namePlaceholder: 'What people call you',
  pageStillSays: 'Your page still says',
  savingShows: 'Saving shows this name there too.',
  about: 'About you',
  aboutPlaceholder: 'What you do, what you’re into, what people can talk to you about.',
  links: 'Links',
  linksHint: 'Your site, LinkedIn, GitHub, anything people can follow.',
  linkLabel: (n: number) => `Link ${n} label`,
  labelPlaceholder: 'Label, e.g. LinkedIn',
  linkAddress: (n: number) => `Link ${n} address`,
  removeLink: (n: number) => `Remove link ${n}`,
  addLink: 'Add a link',
  pageAddress: 'Page address',
  seen: 'People see this when they click you, and on your page.',
  saving: 'Saving…',
  save: 'Save profile',
  cancel: 'Cancel',
  restored: 'Restored what you typed earlier.',
  discard: 'Discard draft',
};

export type ProfileWords = typeof en;

const ar: ProfileWords = {
  giveLabel: 'أضف اسمًا لكل رابط.',
  notAddress: (value) => `«${value}» ليس عنوان ويب. ابدأه بـ https://`,
  addName: 'أضف اسمك ليعرف الناس بماذا ينادونك.',
  nameLimit: (count) => `الحد الأقصى لطول الاسم ${count} حرفًا.`,
  addressLetters: 'استخدم حروفًا من A إلى Z وأرقامًا وشرطات مفردة بينها.',
  addressTaken: 'هذا العنوان مستخدم. جرّب غيره.',
  addressUnavailable: 'هذا العنوان غير متاح. جرّب غيره.',
  failed: 'تعذّر حفظ ملفك. حاول مرة أخرى.',
  changedElsewhere: 'تغيّر ملفك في مكان آخر، فلم يُحفظ شيء. أعد تحميله ثم أجرِ تعديلك مرة أخرى.',
  reload: 'إعادة التحميل',
  saved: 'تم الحفظ. هذا ما يراه الناس الآن.',
  savedInRoom: 'تم الحفظ. أغلق Orbit ليرى كل من في الغرفة اسمك الجديد.',
  savedNextTime: 'تم الحفظ. يظهر اسمك الجديد في اللعبة عند تحميلها في المرة القادمة.',
  edit: 'تعديل الملف',
  loading: 'جارٍ تحميل ملفك…',
  loadFailed: 'تعذّر تحميل ملفك.',
  retry: 'إعادة المحاولة',
  unknownLead: 'لا يعرف الناس عنك الكثير بعد.',
  unknownText: 'أضف بضع كلمات وروابطك ليعرف الناس من أنت حين يلتقون بك.',
  setUp: 'أنشئ ملفك',
  seenNow: 'هذا ما يراه الناس حين ينقرون عليك، وفي صفحتك.',
  name: 'الاسم',
  namePlaceholder: 'بماذا يناديك الناس',
  pageStillSays: 'ما زالت صفحتك تعرض',
  savingShows: 'عند الحفظ يظهر هذا الاسم هناك أيضًا.',
  about: 'نبذة عنك',
  aboutPlaceholder: 'ماذا تعمل، وما يثير اهتمامك، وعمّ يمكن للناس أن يحدثوك.',
  links: 'الروابط',
  linksHint: 'موقعك أو LinkedIn أو GitHub أو أي شيء يمكن للناس متابعته.',
  linkLabel: (n) => `اسم الرابط ${n}`,
  labelPlaceholder: 'الاسم، مثل LinkedIn',
  linkAddress: (n) => `عنوان الرابط ${n}`,
  removeLink: (n) => `إزالة الرابط ${n}`,
  addLink: 'إضافة رابط',
  pageAddress: 'عنوان الصفحة',
  seen: 'يرى الناس هذا حين ينقرون عليك، وفي صفحتك.',
  saving: 'جارٍ الحفظ…',
  save: 'حفظ الملف',
  cancel: 'إلغاء',
  restored: 'استعدنا ما كتبته سابقًا.',
  discard: 'تجاهل المسودة',
};

export const englishProfileWords: ProfileWords = en;

const subscribe = (listener: () => void) => {
  window.addEventListener('languagechange', listener);
  return () => window.removeEventListener('languagechange', listener);
};

export function useProfileWords(): { w: ProfileWords; lang: 'en' | 'ar'; dir: 'ltr' | 'rtl' } {
  const arabic = useSyncExternalStore(subscribe, () => navigator.language.startsWith('ar'), () => false);
  return arabic ? { w: ar, lang: 'ar', dir: 'rtl' } : { w: en, lang: 'en', dir: 'ltr' };
}
