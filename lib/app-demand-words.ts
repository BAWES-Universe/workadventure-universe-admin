import { dollars } from '@/lib/costs-words';
import type { AppRow, CostCompleteness } from '@/lib/app-demand';

/** The plain words of the "Apps: use and demand" page, written once. Wording is only "Apps": never tool, MCP or connector. */

const plural = (value: number, one: string, many: string) => `${value.toLocaleString('en')} ${value === 1 ? one : many}`;

export const kindWords = (kind: AppRow['kind']): string => (kind === 'instant' ? 'Instant' : 'Their own account');

/** "3,210 uses · 240 people · Instant" */
export function usesLine(app: Pick<AppRow, 'uses' | 'people' | 'kind'>): string[] {
  return [plural(app.uses, 'use', 'uses'), plural(app.people, 'person', 'people'), kindWords(app.kind)];
}

/** The share of ended runs that failed, as "4%" ("<1%" for a few, never a false "0%" when some failed), or null when no ending is known. */
export function failedWords(app: Pick<AppRow, 'ended' | 'failed'>): string | null {
  if (app.ended === 0) return null;
  if (app.failed === 0) return '0% failed';
  const share = (app.failed / app.ended) * 100;
  return share < 1 ? '<1% failed' : `${Math.round(share)}% failed`;
}

/** "$118.40 to us · 4% failed". An App with no priced run says so instead of "$0.00". */
export function costLine(app: Pick<AppRow, 'costMicros' | 'unpriced' | 'ended' | 'failed' | 'uses'>): string[] {
  // A total that leaves some runs out says so, the same as the sheet does: it is never shown as the whole cost
  const cost = app.costMicros === null ? (app.uses > 0 ? 'No price yet' : 'Not used yet') : app.unpriced > 0 ? `${dollars(app.costMicros)} to us so far` : `${dollars(app.costMicros)} to us`;
  return [cost, failedWords(app)].filter((part): part is string => !!part);
}

export const runsOnWords = (route: AppRow['route']): string => (route === 'universe' ? 'Runs on Universe' : 'Uses a ready-made connection');

/** The App key GitHub has on this page (the same key the ready-made list uses). */
export const GITHUB_APP_KEY = 'github';

/** Universe's own GitHub App on the Apps page (game #2041): the words of GitHub's row and its sheet, written once. */
export const githubAppWords = {
  /** Under the GitHub row until the App is made, and after. The row itself still says what it runs on: people who connected GitHub before still use that connection. */
  rowHintBefore: 'Tap to set up Universe’s GitHub App',
  rowHintAfter: 'New connections use Universe’s GitHub App',
  title: 'Universe’s GitHub App',
  button: 'Set up Universe’s GitHub App',
  /** Before it is made. */
  notMade: 'GitHub runs on the current App connection today. Set up Universe’s GitHub App so people connect GitHub through Universe. You press Create once on GitHub’s page, and GitHub connections people already made keep running as they do now.',
  /** Once it is made. */
  madeStatus: 'Set up',
  made: 'People connect GitHub through it, and their Bricks work on GitHub as them.',
  openOnGitHub: 'Open on GitHub',
  /** Under "Runs on" once it is made: the choice below is for the older connections only. */
  runsOnOnly: 'Only for GitHub connections people made before.',
  /** The Universe choice's line once it is made, instead of "no version of our own yet". */
  universeLine: 'New connections use Universe’s GitHub App above.',
} as const;

/** The detail line of an App's sheet: "412 uses · 96 people · 4% failed, all refunded". */
export function sheetLine(app: AppRow): string {
  const failed = failedWords(app);
  const refunded = app.failed > 0 ? (app.allFailedRefunded ? 'all refunded' : null) : null;
  return [plural(app.uses, 'use', 'uses'), plural(app.people, 'person', 'people'), failed && (refunded ? `${failed}, ${refunded}` : failed)].filter((part): part is string => !!part).join(' · ');
}

/** A route's cost: unknown is never shown as $0.00, and a partly known cost says so. */
function routeCost(side: { costMicros: number | null; unpriced: number }): string {
  if (side.costMicros === null) return 'No price yet';
  return side.unpriced > 0 ? `${dollars(side.costMicros)} so far, ${plural(side.unpriced, 'run has', 'runs have')} no price yet` : dollars(side.costMicros);
}

/** What the last days cost us on each route, for the sheet. */
export function byRouteLine(app: AppRow): string | null {
  const parts: string[] = [];
  for (const [route, label] of [['composio', 'Ready-made connection'], ['universe', 'Universe']] as const) {
    const side = app.byRoute[route];
    if (side.uses > 0) parts.push(`${routeCost(side)} on ${label} (${plural(side.uses, 'use', 'uses')})`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export const askedLine = (row: { times: number; people: number }): string => `${plural(row.times, 'time', 'times')} · by ${plural(row.people, 'person', 'people')}`;

export const dayWords = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/** The label under the headline cost: a total that is a part of the cost says so, and one built on estimates says that. Never the plain label for a part. */
export function costTotalLabel(cost: CostCompleteness): string {
  if (cost.state === 'incomplete') return 'cost to us so far';
  if (cost.state === 'correcting') return 'cost to us (being corrected)';
  return cost.state === 'estimated' ? 'cost to us (partly estimated)' : 'cost to us';
}

/** What the headline leaves out or has estimated, in words, or null when it is whole and measured. */
export function costTotalNote(cost: CostCompleteness): string | null {
  const parts: string[] = [];
  if (cost.unpriced > 0) parts.push(`${plural(cost.unpriced, 'use has', 'uses have')} no price yet`);
  if (cost.notCounted > 0) parts.push(`${plural(cost.notCounted, 'run is', 'runs are')} not in this total yet (still being settled)`);
  const fixing = cost.mismatched > 0 ? `${plural(cost.mismatched, 'run is', 'runs are')} counted at a figure that differs from the provider’s own, and will be corrected` : null;
  // Runs that are counted at a wrong figure are in the total, so they never make it "only part of it": that is said of the ones that are not in it
  if (parts.length > 0) return `The cost so far is only part of it: ${parts.join(' and ')}.${fixing ? ` Also, ${fixing}.` : ''}`;
  if (fixing) return `${fixing[0].toUpperCase()}${fixing.slice(1)}.`;
  if (cost.estimated > 0) return `${plural(cost.estimated, 'use is', 'uses are')} priced with our estimate until the provider’s own figure is in.`;
  return null;
}

/** What an App's sheet says about its own sign-in, which is chosen on the App's page (connectWords). */
export const signInWords = {
  /** Under "Runs on" while the own sign-in is picked: the choice there is for the older connections only. */
  runsOnOnly: (app: string) => `Only for ${app} connections people made before.`,
  note: (app: string) => `New sign-ins go straight to ${app}, and people see “No Universe fee. ${app} may charge you.” People who already connected ${app} keep the connection they have. You can move it back any time.`,
  backNote: (app: string) => `New sign-ins use the ready-made connection again. People who signed in on ${app}’s own page keep that connection. You can move it back any time.`,
} as const;

/** The page of one App: "How should people's accounts connect?" */
export const connectWords = {
  open: 'How people’s accounts connect',
  people: (n: number) => (n === 0 ? 'Nobody has connected it yet' : n === 1 ? '1 person uses it' : `${n.toLocaleString('en')} people use it`),
  newApp: 'New App, not connected yet',
  working: 'Working',
  notWorking: 'Not working',
  needsSetup: 'Needs setup',
  question: (app: string) => `How should people’s ${app} accounts connect?`,
  same: (app: string) => `People do the same either way: tap Connect, sign in to their own ${app} once, done.`,
  straight: (app: string) => `Straight to ${app}`,
  straightLine: (app: string) => `Uses ${app}’s own MCP link. No company in between.`,
  costsNothing: 'Costs Universe nothing',
  nothingToRenew: 'Nothing for you to set up or renew',
  changes: 'Reads, adds and changes',
  reads: 'Reads only',
  composio: 'Ready-made connection',
  composioLine: 'The connection most Apps use. For Apps with no MCP link, or when theirs works less well.',
  eachUse: 'Each use costs Universe a small amount',
  usesThisMonth: (n: number) => `${n.toLocaleString('en')} ${n === 1 ? 'use' : 'uses'} this month`,
  noFee: 'No Universe fee for the people using it',
  checked: (when: string) => `Checked ${when}`,
  checking: 'Checking…',
  keep: (n: number) =>
    n === 0
      ? 'This is for new connections, and you can switch back any time.'
      : `${n === 1 ? 'The 1 person already connected keeps what they have' : `The ${n.toLocaleString('en')} people already connected keep what they have`}. This is for new ones, and you can switch back any time.`,
  linkLabel: (app: string) => `${app}’s website or MCP link`,
  useLink: 'Check and use it',
  found: (app: string) => `We found this link. Check it is ${app}’s own, then use it.`,
  useFound: 'Use this link',
  elsewhere: (host: string) => `The sign-in page is on one site and each sign-in finishes at another: ${host}. Use it only if you trust that.`,
  codesFor: (link: string) => `These codes are for ${link}.`,
  codesGoTo: (host: string) => `Universe sends them to ${host}.`,
  checkFailed: 'Could not check the link.',
  checkAgain: 'Check again',
  today: (time: string) => `today, ${time}`,
  /** Why a save was refused: the server says which (`reason`), the page says it in the reader's language. */
  refusals: {
    own_list: (app: string) => `${app} is already on your own list of App links.`,
    not_public: () => 'That isn’t a public web address. Check it and try again.',
    client_id: () => 'Add the Client ID that goes with this secret.',
    unchecked: () => 'Could not check the link. Try again.',
    no_sign_in: (app: string) => `We couldn’t find a sign-in at this address. Check it in ${app}’s help pages.`,
    unusable: (app: string) => `The sign-in ${app} described can’t be used. Check the address.`,
    no_return: () => 'Orbit’s own address isn’t set up for sign-ins, so nothing can be connected yet.',
    changed: () => 'The sign-in at this address changed since it was checked. Check it again.',
  },
  loading: 'Loading the App',
  changeLink: 'Change the link',
  noLink: (app: string) => `No MCP link on that website. Paste the MCP link from ${app}’s help pages.`,
  noSignIn: (app: string) => `We couldn’t find a sign-in at this address. Check it in ${app}’s help pages.`,
  takesKey: (app: string) => `${app}’s link asks for a key, not a sign-in. People can add it with “Add a custom App”.`,
  notPublic: 'That isn’t a public web address. Check it and try again.',
  insecure: 'This address isn’t secure. Others could read what is sent to it, including sign-ins.',
  useAnyway: 'Use it anyway',
  failed: 'Could not save. Try again.',
  loadFailed: 'We couldn’t load the App.',
  tryAgain: 'Try again',
  notFound: 'People don’t connect their own account to this App.',
  endedTitle: (app: string) => `${app} stopped accepting Universe’s codes`,
  endedLine: (app: string) => `New sign-ins to ${app} fail until new codes are added.`,

  registerTitle: (app: string) => `${app} wants Universe to register first`,
  registerLine: 'A few Apps do. You do it once, for everyone. People still just tap Connect.',
  brickTitle: (brick: string) => `${brick} can do this with you`,
  brickLine: (app: string) => `It opens ${app}’s page and fills in the form. You sign in and press Create.`,
  brickStart: (brick: string) => `Start with ${brick}`,
  /** Put in the chat with their Brick, unsent. The codes stay on the screen: they are never written into a chat. */
  askBrick: (given: { app: string; developerUrl: string | null; name: string; logo: string | null; returnAddress: string | null; page: string | null }) =>
    [
      `Help me register Universe with ${given.app}, so people can connect their ${given.app} accounts.`,
      given.developerUrl ? `Open ${given.developerUrl} on your computer and start a new sign-in (OAuth) app.` : `Find ${given.app}’s page for developers, open it on your computer and start a new sign-in (OAuth) app.`,
      'Fill in the form:',
      `Name: ${given.name}`,
      given.logo && `Logo: ${given.logo}`,
      given.returnAddress && `Return address: ${given.returnAddress}`,
      'Stop before Create. I’ll sign in and press it myself.',
      `Don’t write the Client ID or secret in this chat: leave them on the screen and I’ll paste them into Orbit${given.page ? `: ${given.page}` : '.'}`,
    ]
      .filter(Boolean)
      .join('\n'),
  yourself: 'Or do it yourself',
  openPage: (app: string) => `Open ${app}’s page for developers`,
  findPage: (app: string) => `It is usually linked from ${app}’s help pages.`,
  open_: 'Open',
  pasteThere: 'Paste these there',
  pasteThereLine: 'Universe’s name, logo and return address',
  nameLine: (name: string) => `Name: ${name}`,
  logoLine: (logo: string) => `Logo: ${logo}`,
  returnLine: (address: string) => `Return address: ${address}`,
  copyAll: 'Copy all',
  copied: 'Copied',
  codes: (app: string) => `Paste back the two codes ${app} gives you`,
  codesLine: (app: string) => `${app} calls them Client ID and Client secret`,
  paste: 'Paste',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  save: 'Save',
  keepReadyMade: 'Keep the ready-made connection for now',
  ends: (app: string) => `If ${app} ever ends those codes, Orbit tells you and links back here. Nobody has to remember a date.`,
} as const;

export type RefusalReason = keyof typeof connectWords.refusals;

type Said<T> = T extends (...given: infer A) => string ? (...given: A) => string : T extends string ? string : { [K in keyof T]: Said<T[K]> };
/** The page of one App in another language: the same things said. The words put into the chat with a Brick are not screen words. */
export type ConnectWords = Said<Omit<typeof connectWords, 'askBrick'>>;

/** Keeps a name, a host or a link in its own direction inside a right-to-left sentence. */
const own = (value: string | number) => `\u2068${value}\u2069`;
const arabicForms = new Intl.PluralRules('ar');
/** A count with its noun as Arabic says it: one, two, a few (3 to 10), many (11 to 99), and the rest. */
const counted = (n: number, forms: { one: string; two: string; few: string; many: string; other: string }): string => {
  const form = arabicForms.select(n);
  if (form === 'one') return forms.one;
  if (form === 'two') return forms.two;
  return `${n.toLocaleString('ar')} ${form === 'few' ? forms.few : form === 'many' ? forms.many : forms.other}`;
};

/** The page of one App in Arabic, shown right to left to a reader whose browser is in Arabic. */
export const connectWordsAr: ConnectWords = {
  open: 'كيف يربط الناس حساباتهم',
  people: (n) => (n === 0 ? 'لم يربطه أحد بعد' : `عدد من يستخدمونه: ${n.toLocaleString('ar')}`),
  newApp: 'تطبيق جديد، لم يُربط بعد',
  working: 'يعمل',
  notWorking: 'لا يعمل',
  needsSetup: 'يحتاج إلى إعداد',
  question: (app) => `كيف يربط الناس حساباتهم في ${own(app)}؟`,
  same: (app) => `ما يفعله الناس واحد في الحالتين: يضغطون «ربط»، ثم يسجّلون الدخول إلى ${own(app)} مرة واحدة، وانتهى.`,
  straight: (app) => `مباشرة إلى ${own(app)}`,
  straightLine: (app) => `يستخدم رابط MCP الخاص بـ ${own(app)}. لا توجد شركة في الوسط.`,
  costsNothing: 'لا يكلّف Universe شيئًا',
  nothingToRenew: 'لا شيء عليك إعداده أو تجديده',
  changes: 'يقرأ ويضيف ويعدّل',
  reads: 'يقرأ فقط',
  composio: 'اتصال جاهز',
  composioLine: 'الاتصال المستخدم لمعظم التطبيقات. للتطبيقات التي ليس لها رابط MCP، أو حين يكون رابطها أقل جودة.',
  eachUse: 'كل استخدام يكلّف Universe مبلغًا صغيرًا',
  usesThisMonth: (n) =>
    n === 0 ? 'لا استخدام هذا الشهر' : `${counted(n, { one: 'استخدام واحد', two: 'استخدامان', few: 'استخدامات', many: 'استخدامًا', other: 'استخدام' })} هذا الشهر`,
  noFee: 'لا رسوم من Universe على من يستخدمونه',
  checked: (when) => `تم الفحص ${when}`,
  checking: 'جارٍ الفحص…',
  keep: (n) =>
    n === 0
      ? 'هذا للربط الجديد، ويمكنك الرجوع في أي وقت.'
      : `من ربطوه من قبل (${n.toLocaleString('ar')}) يبقون على ما هم عليه. هذا للجدد، ويمكنك الرجوع في أي وقت.`,
  linkLabel: (app) => `موقع ${own(app)} أو رابط MCP الخاص به`,
  useLink: 'افحصه واستخدمه',
  found: (app) => `وجدنا هذا الرابط. تأكد أنه يخص ${own(app)}، ثم استخدمه.`,
  useFound: 'استخدم هذا الرابط',
  elsewhere: (host) => `صفحة تسجيل الدخول في موقع، وكل تسجيل دخول ينتهي في موقع آخر: ${own(host)}. لا تستخدمه إلا إذا كنت تثق بذلك.`,
  codesFor: (link) => `هذه الرموز خاصة بـ ${own(link)}.`,
  codesGoTo: (host) => `سيرسلها Universe إلى ${own(host)}.`,
  checkFailed: 'تعذّر فحص الرابط.',
  checkAgain: 'افحص مرة أخرى',
  today: (time) => `اليوم، ${time}`,
  refusals: {
    own_list: (app) => `${own(app)} موجود من قبل في قائمة روابط التطبيقات الخاصة بك.`,
    not_public: () => 'هذا ليس عنوان ويب عامًا. تحقق منه وحاول مرة أخرى.',
    client_id: () => 'أضف Client ID الذي يخص هذا السر.',
    unchecked: () => 'تعذّر فحص الرابط. حاول مرة أخرى.',
    no_sign_in: (app) => `لم نجد تسجيل دخول في هذا العنوان. تحقق منه في صفحات المساعدة لدى ${own(app)}.`,
    unusable: (app) => `لا يمكن استخدام تسجيل الدخول الذي وصفه ${own(app)}. تحقق من العنوان.`,
    no_return: () => 'عنوان Orbit نفسه غير مُعدّ لتسجيل الدخول، لذا لا يمكن ربط أي شيء بعد.',
    changed: () => 'تغيّر تسجيل الدخول في هذا العنوان منذ فحصه. افحصه مرة أخرى.',
  },
  loading: 'جارٍ تحميل التطبيق',
  changeLink: 'غيّر الرابط',
  noLink: (app) => `لا يوجد رابط MCP في هذا الموقع. الصق رابط MCP من صفحات المساعدة لدى ${own(app)}.`,
  noSignIn: (app) => `لم نجد تسجيل دخول في هذا العنوان. تحقق منه في صفحات المساعدة لدى ${own(app)}.`,
  takesKey: (app) => `رابط ${own(app)} يطلب مفتاحًا وليس تسجيل دخول. يمكن للناس إضافته من «إضافة تطبيق مخصص».`,
  notPublic: 'هذا ليس عنوان ويب عامًا. تحقق منه وحاول مرة أخرى.',
  insecure: 'هذا العنوان غير آمن. يمكن لغيرك قراءة ما يُرسل إليه، ومنه بيانات تسجيل الدخول.',
  useAnyway: 'استخدمه رغم ذلك',
  failed: 'تعذّر الحفظ. حاول مرة أخرى.',
  loadFailed: 'تعذّر تحميل التطبيق.',
  tryAgain: 'حاول مرة أخرى',
  notFound: 'لا يربط الناس حساباتهم الخاصة بهذا التطبيق.',
  endedTitle: (app) => `توقف ${own(app)} عن قبول رموز Universe`,
  endedLine: (app) => `تفشل عمليات تسجيل الدخول الجديدة إلى ${own(app)} إلى أن تُضاف رموز جديدة.`,
  registerTitle: (app) => `${own(app)} يطلب تسجيل Universe لديه أولًا`,
  registerLine: 'بعض التطبيقات تطلب ذلك. تفعله مرة واحدة للجميع، ويبقى على الناس أن يضغطوا «ربط» فقط.',
  brickTitle: (brick) => `يمكن لـ ${own(brick)} أن يفعل هذا معك`,
  brickLine: (app) => `يفتح صفحة ${own(app)} ويملأ النموذج. أنت تسجّل الدخول وتضغط «Create».`,
  brickStart: (brick) => `ابدأ مع ${own(brick)}`,
  yourself: 'أو افعلها بنفسك',
  openPage: (app) => `افتح صفحة المطوّرين لدى ${own(app)}`,
  findPage: (app) => `تجد رابطها عادةً في صفحات المساعدة لدى ${own(app)}.`,
  open_: 'افتح',
  pasteThere: 'الصق هذه هناك',
  pasteThereLine: 'اسم Universe وشعاره وعنوان الرجوع',
  nameLine: (name) => `الاسم: ${name}`,
  logoLine: (logo) => `الشعار: ${logo}`,
  returnLine: (address) => `عنوان الرجوع: ${address}`,
  copyAll: 'انسخ الكل',
  copied: 'تم النسخ',
  codes: (app) => `الصق هنا الرمزين اللذين يعطيك إياهما ${own(app)}`,
  codesLine: (app) => `يسمّيهما ${own(app)}: Client ID و Client secret`,
  paste: 'لصق',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  save: 'حفظ',
  keepReadyMade: 'أبقِ على الاتصال الجاهز الآن',
  ends: (app) => `إذا أنهى ${own(app)} هذه الرموز يومًا، يخبرك Orbit ويعيدك إلى هنا. لا يلزم أحدًا أن يتذكر تاريخًا.`,
};

/** The search over every App, used or not. */
export const findWords = {
  label: 'Search Apps',
  placeholder: 'Search any App',
  found: 'Found',
  none: 'No App with that name.',
  failed: 'Could not search. Try again.',
  looking: 'Looking…',
} as const;
