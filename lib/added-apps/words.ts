import type { AddedAccess } from '@/lib/added-apps/values';

/** The words of "Added by us" on the super admin's Apps page, as the pictures Khalid said yes to have them (23 Dec; the address box 25 Dec). */
export const addedWords = {
  label: 'the Apps you added',
  title: 'Added by us',
  add: 'Add an App',
  edit: 'Edit',
  everyone: 'Everyone’s Bricks can offer it.',
  address: 'App website or MCP link',
  addressExample: 'notes.example',
  either: 'With a website, Universe looks for the MCP link and shows it to you before using it.',
  looking: 'Looking for its MCP link…',
  found: (name: string) => `Found ${name}’s MCP link`,
  useLink: 'Use this link',
  useTyped: 'Use the address as typed',
  checkKey: (host: string) => `Check the key with ${host}`,
  finishes: (host: string) => `Sign-ins finish at ${host}.`,
  elsewhere: (host: string) => `The sign-in page is on one site and each sign-in finishes at another: ${host}. Use it only if you trust that.`,
  notFound: 'No MCP link on this website',
  notFoundLine: 'The App may not have one yet, or only shows it after you sign in there. Paste the MCP link if you have it.',
  notPublic: 'That isn’t a public web address. Check it and try again.',
  lookFailed: 'We couldn’t look. Try again.',
  checking: 'Checking the address…',
  checkFailed: 'We couldn’t check it. Try again.',
  checkAgain: 'Check again',
  recheck: 'Check what it can do again',
  name: 'Name',
  company: 'Company (shown with the price)',
  blurb: 'Best for (Bricks read this to choose)',
  how: 'How people use it',
  ways: { signin: 'They sign in on its page', own_key: 'They add their own key', universe: 'With Universe’s key' } satisfies Record<AddedAccess, string>,
  nothingToConnect: 'Nothing to connect.',
  wayFixed: 'To change this, remove the App and add it again.',
  advanced: 'Advanced',
  advancedLine: 'Client ID, only if it gives you one',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  key: 'Universe’s key',
  keyLine: 'Kept in Orbit and never shown again.',
  keySaved: 'Saved',
  price: 'Price per use, from their Instant Apps credit',
  priceAfter: 'What it can do shows here once the address is reached.',
  priceLine:
    'You set these. People pay only when it works, and a paid action asks them first. Raise a price and it asks again. If the App costs more than this, Universe pays the difference. $0 is free, with no limit per person.',
  badPrice: 'Type each price as dollars, like 0.40, up to 100.',
  remove: 'Remove',
  removeYes: 'Yes, remove',
  removePaid: (name: string) => `${name} stops for everyone who uses it.`,
  removeOwn: (name: string) => `${name} leaves the list. People who already connected it keep their own connection.`,
  cancel: 'Cancel',
  save: 'Save',
  saving: 'Saving…',
  removing: 'Removing…',
  saveFailed: 'Could not save. Try again.',
  changed: 'This App changed while it was open. Close this and open it again.',
  addedAlready: 'This App was already added. Close this and change it from the list.',
  noSignIn: 'This App has no sign-in, so a Client ID can’t be saved for it.',
  /** The last line of a row. */
  used: (access: AddedAccess | 'none', actions: readonly { priceMicros: number }[]): string => {
    if (access === 'signin') return 'They sign in on its page';
    if (access === 'own_key') return 'Each person’s own key';
    if (access === 'none') return 'Nothing to sign in to';
    return actions.some((action) => action.priceMicros > 0) ? 'Universe’s key · paid per use' : 'Universe’s key · free';
  },
  /** Under the address, once it answered. */
  reached: (access: AddedAccess | 'none', found: { actions: readonly unknown[]; signIn: boolean; needsKey: boolean }): string => {
    if (found.signIn) return 'Reached. People sign in on its page.';
    if (found.needsKey) return 'Reached. It asks for a key.';
    const count = found.actions.length;
    return `Reached. It can do ${count} ${count === 1 ? 'thing' : 'things'}.`;
  },
};

const isolate = (value: string) => `\u2068${value}\u2069`;

/** The same fields as the English form. Keep host names and App names in their own writing direction. */
export const addedWordsAr: typeof addedWords = {
  label: 'التطبيقات التي أضفتها',
  title: 'تطبيقات أضفناها',
  add: 'إضافة تطبيق',
  edit: 'تعديل',
  everyone: 'يمكن لكلّ Brick اقتراح هذا التطبيق.',
  address: 'موقع التطبيق أو رابط MCP',
  addressExample: addedWords.addressExample,
  either: 'إذا أدخلت موقعًا، يبحث Universe عن رابط MCP ويعرضه عليك قبل استخدامه.',
  looking: 'جارٍ البحث عن رابط MCP…',
  found: (name) => `وجدنا رابط MCP الخاص بـ ${isolate(name)}`,
  useLink: 'استخدم هذا الرابط',
  useTyped: 'استخدم العنوان كما كتبته',
  checkKey: (host) => `تحقّق من المفتاح لدى ${isolate(host)}`,
  finishes: (host) => `يكتمل تسجيل الدخول على ${isolate(host)}.`,
  elsewhere: (host) => `صفحة تسجيل الدخول على موقع، ويكتمل كل تسجيل دخول على موقع آخر هو ${isolate(host)}. لا تستخدمه إلا إذا كنت تثق به.`,
  notFound: 'لا يوجد رابط MCP على هذا الموقع',
  notFoundLine: 'قد لا يملك التطبيق رابطًا بعد، أو قد يظهر بعد تسجيل الدخول فقط. الصق رابط MCP إن كان لديك.',
  notPublic: 'هذا ليس عنوان ويب عامًا. تحقّق منه وحاول مرة أخرى.',
  lookFailed: 'تعذّر البحث. حاول مرة أخرى.',
  checking: 'جارٍ التحقّق من العنوان…',
  checkFailed: 'تعذّر التحقّق منه. حاول مرة أخرى.',
  checkAgain: 'تحقّق مرة أخرى',
  recheck: 'تحقّق مجددًا مما يمكنه فعله',
  name: 'الاسم',
  company: 'الشركة (تظهر مع السعر)',
  blurb: 'أفضل استخدام للتطبيق (يقرأه Brick للاختيار)',
  how: 'كيف يستخدمه الناس',
  ways: { signin: 'يسجّلون الدخول على صفحته', own_key: 'يضيف كل شخص مفتاحه الخاص', universe: 'باستخدام مفتاح Universe' },
  nothingToConnect: 'لا حاجة إلى ربط حساب.',
  wayFixed: 'لتغيير ذلك، أزل التطبيق وأضفه من جديد.',
  advanced: 'خيارات متقدّمة',
  advancedLine: 'معرّف العميل، فقط إذا أعطاك التطبيق واحدًا',
  clientId: 'معرّف العميل',
  clientSecret: 'سرّ العميل',
  key: 'مفتاح Universe',
  keyLine: 'يُحفظ في Orbit ولا يُعرض مجددًا.',
  keySaved: 'محفوظ',
  price: 'سعر الاستخدام الواحد من رصيد التطبيقات الفورية',
  priceAfter: 'ستظهر هنا الإجراءات المتاحة عند الوصول إلى العنوان.',
  priceLine:
    'أنت من يحدّد الأسعار. لا يدفع الناس إلا عند نجاح الإجراء، ويُطلب إذنهم قبل أي إجراء مدفوع. إذا رفعت السعر يُطلب الإذن مجددًا. إذا كانت تكلفة التطبيق أعلى، يدفع Universe الفرق. السعر صفر يعني أن الاستخدام مجاني بلا حدّ لكل شخص.',
  badPrice: 'اكتب كل سعر بالدولار، مثل ٠٫٤٠، بحدّ أقصى ١٠٠.',
  remove: 'إزالة',
  removeYes: 'نعم، أزل التطبيق',
  removePaid: (name) => `سيتوقف ${isolate(name)} لدى كل من يستخدمه.`,
  removeOwn: (name) => `سيُزال ${isolate(name)} من القائمة. تبقى حسابات من ربطوه من قبل متصلة.`,
  cancel: 'إلغاء',
  save: 'حفظ',
  saving: 'جارٍ الحفظ…',
  removing: 'جارٍ الإزالة…',
  saveFailed: 'تعذّر الحفظ. حاول مرة أخرى.',
  changed: 'تغيّر التطبيق أثناء فتحه. أغلقه وافتحه مجددًا.',
  addedAlready: 'سبق أن أضفت هذا التطبيق. أغلق هذه الصفحة وعدّله من القائمة.',
  noSignIn: 'لا يتيح هذا التطبيق تسجيل الدخول، لذا لا يمكن حفظ معرّف العميل له.',
  used: (access, actions) => {
    if (access === 'signin') return 'يسجّلون الدخول على صفحته';
    if (access === 'own_key') return 'لكل شخص مفتاحه الخاص';
    if (access === 'none') return 'لا حاجة إلى تسجيل الدخول';
    return actions.some((action) => action.priceMicros > 0) ? 'مفتاح Universe · الدفع لكل استخدام' : 'مفتاح Universe · مجاني';
  },
  reached: (_access, found) => {
    if (found.signIn) return 'تمّ الاتصال. يسجّل الناس الدخول على صفحته.';
    if (found.needsKey) return 'تمّ الاتصال. يطلب التطبيق مفتاحًا.';
    return `تمّ الاتصال. عدد الإجراءات المتاحة هو ${found.actions.length.toLocaleString('ar')}.`;
  },
};

/** Fixed replies from the check and save routes. Keep the original when we don't recognise a response. */
const errorsAr = new Map([
  ...(['notPublic', 'checkFailed', 'saveFailed', 'changed', 'addedAlready', 'noSignIn'] as const).map((key) => [addedWords[key], addedWordsAr[key]] as const),
  ['Check the address and try again.', 'تحقّق من العنوان وحاول مرة أخرى.'],
  ['Check what you typed and try again.', 'تحقّق مما كتبته وحاول مرة أخرى.'],
  ['App not found', 'لم نجد التطبيق'],
  ['Use an https address.', 'استخدم عنوانًا يبدأ بـ https.'],
  ['That isn’t a web address. Check it and try again.', 'هذا ليس عنوان ويب. تحقّق منه وحاول مرة أخرى.'],
  ['Take the key out of the address and put it in Universe’s key.', 'أزل المفتاح من العنوان وضعه في حقل مفتاح Universe.'],
  ['We couldn’t reach it. Check the address is complete.', 'تعذّر الوصول إليه. تأكّد من أن العنوان كامل.'],
  ['This address answered, but it isn’t an MCP server.', 'استجاب هذا العنوان، لكنه ليس خادم MCP.'],
  ['That key has a character that can’t be sent. Paste it again.', 'في المفتاح حرف يتعذّر إرساله. الصقه مجددًا.'],
  ['It didn’t take this key.', 'لم يقبل التطبيق هذا المفتاح.'],
  ['It asks for a key. Add Universe’s key.', 'يطلب التطبيق مفتاحًا. أضف مفتاح Universe.'],
  ['We couldn’t find a sign-in at this address.', 'لم نجد تسجيل دخول على هذا العنوان.'],
  ['It doesn’t say it can do anything yet.', 'لم يحدّد التطبيق أي إجراءات بعد.'],
  ['What it can do has changed. Check it again and set each price.', 'تغيّرت الإجراءات المتاحة. تحقّق منها مجددًا وحدّد سعر كل إجراء.'],
  ['There are too many Apps with this name. Give it another name.', 'هناك تطبيقات كثيرة بهذا الاسم. اختر له اسمًا آخر.'],
  ['Add the key again for the new address.', 'أضف المفتاح مجددًا للعنوان الجديد.'],
  ['Its sign-in page isn’t secure (https), so it can’t be added.', 'صفحة تسجيل الدخول غير آمنة (https)، فلا يمكن إضافته.'],
  ['Its sign-in page isn’t secure (https), so it can’t be used.', 'صفحة تسجيل الدخول غير آمنة (https)، فلا يمكن استخدامه.'],
]);

export function addedErrorAr(message: string): string {
  const limit = /^It can do more than (\d+) things, which is more than can be priced here\.$/.exec(message);
  if (limit) return `يتيح أكثر من ${Number(limit[1]).toLocaleString('ar')} إجراءً، وهذا يتجاوز عدد الإجراءات التي يمكن تسعيرها هنا.`;
  const client = /^(.+) needs a Client ID\. Add it under Advanced\.$/.exec(message);
  if (client) return `يطلب ${isolate(client[1])} معرّف العميل. أضفه ضمن الخيارات المتقدّمة.`;
  return errorsAr.get(message) ?? message;
}
