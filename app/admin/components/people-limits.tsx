'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight, Search, Users } from 'lucide-react';
import type { PeopleList, PeopleTab, PersonLimits } from '@/lib/people-limits';

const copy = {
  'en-US': {
    title: 'People and limits', summary: 'See who is waiting and what each Brick used.', waiting: 'Waiting', requests: 'Requests',
    exceptions: 'Exceptions', everyone: 'Everyone', search: 'Search people', next: 'Next', previous: 'Previous',
    loading: 'Loading…', retry: 'Couldn’t load. Try again', empty: 'No people here.', unnamed: 'Member',
    goals: 'Goals and tasks', standard: 'Default', personal: 'Personal exception', group: 'Group exception',
    available: 'Available', held: 'Held', spent: 'Spent', total: 'Total', apps: 'Apps', computer: 'Computers',
    noLimit: 'No personal limit', unavailable: 'Unavailable', none: 'No balance shown', tiny: 'Less than a cent',
    basis: 'The share uses this person’s reply allowance, including extra replies.',
    share: 'Goals and tasks share', range: 'Any whole percentage from 1 to 100', per: 'of', replies: 'Universe AI replies',
    perBrick: 'In this window', other: 'Other replies', own: 'Own key now', chat: 'Chat and voice', steps: 'Task steps',
    checked: 'Next allowance check', schedule: 'The schedule still applies.', daily: 'The daily run allowance is full.',
    runs: 'Runs in the last 24 hours', until: 'Extra usage until', window: 'hours', reset: 'Window resets',
    watch: 'Watch', goal: 'Goal', scheduled: 'Scheduled check', monthly: 'Monthly', once: 'One time', request: 'Requested',
  },
  'ar-SA': {
    title: 'الأشخاص والحدود', summary: 'اعرف من ينتظر ومقدار ما استخدمته كل Brick.', waiting: 'الانتظار', requests: 'الطلبات',
    exceptions: 'الاستثناءات', everyone: 'الجميع', search: 'البحث عن شخص', next: 'التالي', previous: 'السابق',
    loading: 'جارٍ التحميل…', retry: 'تعذّر التحميل. أعد المحاولة', empty: 'لا يوجد أشخاص هنا.', unnamed: 'عضو',
    goals: 'الأهداف والمهام', standard: 'الحد الافتراضي', personal: 'استثناء فردي', group: 'استثناء للمجموعة',
    available: 'المتاح', held: 'المحجوز', spent: 'المصروف', total: 'الإجمالي', apps: 'التطبيقات', computer: 'الحواسيب',
    noLimit: 'بلا حدّ شخصي', unavailable: 'غير متاح', none: 'لا يظهر رصيد', tiny: 'أقل من سنت',
    basis: 'تُحسب الحصة من رصيد ردود هذا الشخص، بما فيه الردود الإضافية.',
    share: 'حصة الأهداف والمهام', range: 'أي نسبة صحيحة من 1 إلى 100', per: 'من', replies: 'ردود Universe AI',
    perBrick: 'خلال هذه الفترة', other: 'ردود أخرى', own: 'مفتاح خاص حاليًا', chat: 'المحادثة والصوت', steps: 'خطوات المهام',
    checked: 'التحقق التالي من الحصة في', schedule: 'يبقى الجدول كما هو.', daily: 'نفدت حصة التشغيل اليومية.',
    runs: 'مرات التشغيل خلال آخر 24 ساعة', until: 'استخدام إضافي حتى', window: 'ساعات', reset: 'تتجدد الفترة في',
    watch: 'مراقبة', goal: 'هدف', scheduled: 'فحص مجدول', monthly: 'شهري', once: 'لمرة واحدة', request: 'طلب',
  },
};
type Language = keyof typeof copy;

async function read<T>(input: object): Promise<T> {
  const { authenticatedFetch } = await import('@/lib/client-auth');
  const response = await authenticatedFetch('/api/admin/people-limits', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store',
  });
  if (!response.ok) throw new Error('unavailable');
  return response.json();
}

const tabs: PeopleTab[] = ['waiting', 'requests', 'exceptions', 'everyone'];

function locale(): Language {
  const language = document.documentElement.lang;
  return /^ar\b/i.test(language) || ((!language || language === 'en') && /^ar\b/i.test(navigator.language)) ? 'ar-SA' : 'en-US';
}

function subscribe(onChange: () => void) {
  window.addEventListener('languagechange', onChange);
  return () => window.removeEventListener('languagechange', onChange);
}

// A new search or selection hides the previous answer immediately. A late reply can never be shown for another person.
function useRead<T>(request: object | undefined) {
  const [result, setResult] = useState<{ request: object; data: T | null }>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!request) return;
    let live = true;
    void read<T>(request).then((data) => {
      if (live) setResult({ request, data });
    }).catch(() => { if (live) setResult({ request, data: null }); });
    return () => { live = false; };
  }, [request, version]);
  const retry = () => { setResult(undefined); setVersion((v) => v + 1); };
  return [request && result?.request === request ? result.data : undefined, retry] as const;
}

export function PeopleLimits({ share }: { share: number }) {
  const lang = useSyncExternalStore<Language>(subscribe, locale, () => 'en-US');
  const [open, setOpen] = useState(false);
  const words = copy[lang];
  return (
    <section className="min-w-0 rounded-2xl border bg-card" lang={lang} dir={lang === 'ar-SA' ? 'rtl' : 'ltr'}>
      <button type="button" className="flex w-full items-center gap-3 p-4 text-start" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Users aria-hidden className="size-5 shrink-0 text-sky-500 dark:text-sky-300" />
        <span className="flex-1"><b>{words.title}</b><span className="block text-sm text-muted-foreground">{words.summary}</span></span>
        <ChevronDown aria-hidden className={open ? 'rotate-180' : ''} />
      </button>
      {open && <Directory lang={lang} share={share} />}
    </section>
  );
}

function Directory({ lang, share }: { lang: Language; share: number }) {
  const t = copy[lang];
  const [tab, setTab] = useState<PeopleTab>('waiting');
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState([0]);
  const [selected, select] = useState<string>();
  const offset = pages[pages.length - 1];
  const query = useMemo(() => ({ tab, search, offset }), [tab, search, offset]);
  const [list, retryList] = useRead<PeopleList>(query);
  const id = list?.people.find((p) => p.id === selected)?.id ?? list?.people[0]?.id;
  const person = useMemo(() => id ? { id } : undefined, [id]);
  const [detail, retryPerson] = useRead<PersonLimits>(person);
  const again = <button className="p-3 underline" type="button" onClick={id ? retryPerson : retryList}>{t.retry}</button>;
  return (
    <div className="grid gap-3 border-t p-3 text-sm sm:p-4">
      <div className="flex flex-wrap items-center gap-x-2">
        <a href="#limit-goalsShare" className="py-1 font-semibold underline underline-offset-4">{t.share} · {share}%</a>
        <span className="text-xs text-muted-foreground">{t.range}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {tabs.map((key) => (
          <button type="button" key={key} className="min-h-10 rounded-xl px-2 py-1.5 text-sm font-medium hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground sm:px-3"
            aria-pressed={key === tab} onClick={() => { setTab(key); setPages([0]); }}>{t[key]}</button>
        ))}
        <form className="ms-auto flex w-full min-w-0 items-center rounded-xl border bg-background sm:w-52"
          onSubmit={(e) => { e.preventDefault(); setSearch(filter.trim()); setPages([0]); }}>
          <input type="search" className="min-w-0 flex-1 bg-transparent px-3" placeholder={t.search} aria-label={t.search} value={filter}
            onChange={(e) => { setFilter(e.target.value); if (!e.target.value) { setSearch(''); setPages([0]); } }} />
          <button aria-label={t.search} className="p-3" type="submit"><Search size={17} /></button>
        </form>
      </div>
      <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="min-w-0">
          <div className="grid max-h-40 gap-1 overflow-auto md:max-h-96">
            {list === null ? again : !list ? t.loading : !list.people.length ? t.empty : list.people.map((p) => (
              <button key={p.id} type="button" aria-pressed={p.id === id} onClick={() => select(p.id)}
                className="flex min-h-11 items-center justify-between gap-2 rounded-xl px-3 text-start hover:bg-muted aria-pressed:bg-violet-500/15 aria-pressed:font-semibold">
                <bdi className="min-w-0 break-words">{p.name || t.unnamed}</bdi><ChevronRight size={16} className="shrink-0 rtl:rotate-180" />
              </button>
            ))}
          </div>
          {pages.length > 1 && <button type="button" className="p-2 underline" onClick={() => setPages(pages.slice(0, -1))}>{t.previous}</button>}
          {list?.more && <button type="button" className="p-2 underline" onClick={() => setPages([...pages, offset + list.people.length])}>{t.next}</button>}
        </div>
        {id && <div aria-live="polite" className="min-w-0 break-words">{detail === undefined ? t.loading : detail?.id === id ? <Breakdown row={detail} lang={lang} /> : again}</div>}
      </div>
    </div>
  );
}

function Breakdown({ row, lang }: { row: PersonLimits; lang: Language }) {
  const t = copy[lang];
  const when = (iso: string) => new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' });
  const money = (amount: number) => amount > 0 && amount < 10_000 ? t.tiny : new Intl.NumberFormat(lang, {
    style: 'currency', currency: 'USD', minimumFractionDigits: Math.floor(amount / 10_000) % 100 === 0 ? 0 : 2, maximumFractionDigits: 2,
  }).format(Math.floor(amount / 10_000) / 100);
  const replies = row.chat.replies;
  return (
    <article className="grid min-w-0 gap-3">
      <h3 className="text-xl font-bold" dir="auto">{row.name || t.unnamed}</h3>
      {row.requests.map((q) => <p key={q.category}>{t.request} · {q.category === 'apps' ? t.apps : q.category === 'replies' ? t.replies : q.category === 'tasks' ? t.goals : t.computer} · {when(q.at)}</p>)}
      <section className="grid gap-1 rounded-xl border bg-background p-3">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <strong>{t.goals}</strong>
          <b>{row.shareSteps === null ? t.noLimit : `${row.countedSteps} ${t.per} ${row.shareSteps} · ${t.steps}`}</b>
        </div>
        {row.heldSteps > 0 && <p>{t.held} · {row.heldSteps} · {t.steps}</p>}
        {row.runs >= row.runsPerDay && <p>{t.daily}</p>}
        {!!row.waiting.length && (
          <div className="rounded-lg bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">
            {row.waiting.map((w, index) => <p key={index}><bdi>{w.name}</bdi> · {w.kind === 'goal' ? t.goal : w.kind === 'watch' ? t.watch : t.scheduled}</p>)}
            {row.checkAgain && <p>{t.checked} {when(row.checkAgain)}</p>}
            <p className="text-xs">{t.schedule}</p>
          </div>
        )}
        {row.shareSteps !== null && <p><bdi>{row.goalsShare}% {t.per} {row.usualWithExtra}</bdi> · {t[row.sources.chat]}</p>}
        <p className="text-xs text-muted-foreground">{t.basis}</p>
      </section>
      <section>
        <h4 className="font-semibold">{t.replies} · {t[row.sources.chat]}</h4>
        {replies && <p>{t.available} {replies.available} {t.per} {replies.total} · {replies.windowHours} {t.window}</p>}
        {row.chat.extra?.noLimit && <p>{t.noLimit}</p>}
        {row.chat.extra && <p>{row.chat.extra.multiplier && <bdi>{row.chat.extra.multiplier}× · </bdi>}{t.until} {when(row.chat.extra.until)}</p>}
        {row.chat.fullAgainAt && <p className="text-xs text-muted-foreground">{t.reset} {when(row.chat.fullAgainAt)}</p>}
        <p className="mt-1">{t.runs} · {row.runs} {t.per} {row.runsPerDay}</p>
      </section>
      <table className="w-full table-fixed text-start tabular-nums">
        <thead className="text-xs text-muted-foreground"><tr><th className="w-1/2 py-1 text-start">{t.perBrick}</th><th>{t.chat}</th><th>{t.steps}</th></tr></thead>
        <tbody>{row.bricks.map((bot, i) => <tr key={i} className="border-t">
          <td className="py-1"><bdi>{bot.name}</bdi>{bot.ownKey && <small className="block">{t.own}</small>}</td>
          <td className="text-center">{bot.chat}</td><td className="text-center">{bot.steps}</td>
        </tr>)}</tbody>
      </table>
      {row.other > 0 && <p>{t.other} · {row.other}</p>}
      <div className="grid gap-2 sm:grid-cols-2">
        {(['apps', 'computer'] as const).map((key) => {
          const funds = row[key];
          return <section key={key} className="rounded-xl border p-3">
            <h4 className="font-semibold">{t[key]} · {t[row.sources[key]]}</h4>
            {!funds ? t.none : funds.unavailable ? t.unavailable : 'unlimited' in funds && funds.unlimited ? t.noLimit :
              funds.availableMicros === undefined || funds.totalMicros === undefined ? t.unavailable :
                <>
                  <p className="text-xs text-muted-foreground">{funds.kind === 'oneoff' ? t.once : t.monthly} · {t.total} <bdi>{money(funds.totalMicros)}</bdi></p>
                  {(['spentMicros', 'heldMicros', 'availableMicros'] as const).map((field) =>
                    <p key={field} className="mt-1 flex flex-wrap justify-between gap-1">
                      {field === 'spentMicros' ? t.spent : field === 'heldMicros' ? t.held : t.available}
                      <bdi className="font-semibold">{funds[field] === undefined ? t.unavailable : money(funds[field])}</bdi>
                    </p>)}
                </>}
          </section>;
        })}
      </div>
    </article>
  );
}
