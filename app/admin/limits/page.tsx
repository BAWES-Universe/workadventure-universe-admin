'use client';

import { useAdminLanguage } from '../use-admin-language';

// The short Limits page: what each person gets, what everyone shares, and the technical limits behind one line.
// A row shows what is saved (nothing here has a built-in amount) and opens the sheet that changes it.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronRight, Pencil, Settings, User, Users } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows, PageHeader } from '../components/ds';
import { FormSheet } from '../components/form-sheet';
import { AiSheet, DefaultSheet } from '../ai-providers/grants/grants-sheets';
import { SheetButtons, sendJson } from '../ai-providers/grants/grants-parts';
import { dollarsText, microsOfDollars, usd } from '@/lib/grants-view';
import { SHARED_NAME, bytesWords, moneyEachWords, ranOutWords, sharedState, type LimitsOverview, type RanOut, type SharedKey } from '@/lib/limits-overview-view';

type Open = 'aiReplies' | 'computers' | 'files' | 'appUses' | 'instant' | SharedKey | null;

/** One saved number typed into a box: how it is shown, read back and saved. */
interface Typed {
  title: string;
  description: string;
  unit: string;
  saved: string;
  /** What is saved for the typed text, or null while the text is not a figure that can be saved. */
  read: (text: string) => number | null;
  /** Why a typed figure cannot be saved, where that is not plain from the box. */
  refused?: (text: string) => string | null;
  url: string;
  field: string;
  after: string;
  stat?: RanOut;
}

/** The figure as it is saved, or null when it is not one: a number too large once scaled would be sent as nothing, and clear the limit. */
const wholeOf = (scale: number) => (text: string) => {
  const typed = Number(text.trim());
  const value = Math.round(typed * scale);
  // Judged before rounding: a small negative number would round to 0, which stops the thing it limits
  return text.trim() !== '' && typed >= 0 && Number.isSafeInteger(value) ? value : null;
};

/** Two decimals, and more for a limit so small it would read as 0. */
const gigabytesText = (gigabytes: number) => String(gigabytes > 0 && gigabytes < 0.01 ? +gigabytes.toPrecision(2) : +gigabytes.toFixed(2));

/** Minutes as saved, with the part of a minute kept: a limit of a few seconds must not read as 0. */
const minutesText = (seconds: number) => String(+(seconds / 60).toFixed(2));

/** A limit may be 0 (it stops that thing), which `microsOfDollars` does not take: it reads amounts to give. */
const dollarsOrZero = (text: string) => (/^\$?0+(\.0{1,2})?$/.test(text.trim()) ? 0 : microsOfDollars(text));

function typedRows(data: LimitsOverview, ar: boolean): Partial<Record<Exclude<Open, null>, Typed>> {
  const shared = (key: SharedKey) => data.together.find((row) => row.key === key)?.limit ?? null;
  const money = (title: string, description: string, micros: number | null, field: string, after: string, stat?: RanOut): Typed => ({
    title,
    description,
    unit: ar ? 'دولار أمريكي شهريًا' : 'US dollars a month',
    saved: dollarsText(micros),
    read: dollarsOrZero,
    url: '/api/admin/meter-settings',
    field,
    after,
    stat,
  });
  const gigabyte = 1024 ** 3;
  return {
    appUses: money(ar ? 'استخدام التطبيقات لكل شخص' : 'App uses for each person', ar ? 'أقصى ما تدفعه Universe شهريًا لخطوات شخص واحد في التطبيقات المرتبطة بتسجيل الدخول. لا تُحتسب التطبيقات المرتبطة بمفتاح الشخص نفسه.' : 'The most Universe pays in a month for one person’s steps in Apps connected by sign-in. Apps connected with their own key aren’t counted.', data.each.appUses, 'appUseMemberCeilingMicros', ar ? 'عند نفاد الحصة، يبلغ Brick الشخص وتنتظر التطبيقات حتى أول الشهر.' : 'When someone runs out, their Brick says so and those Apps wait for the 1st.', data.stats.appUses),
    files: {
      title: ar ? 'الملفات لكل شخص' : 'Files for each person',
      description: ar ? 'المساحة المتاحة لكل شخص للاحتفاظ بالملفات التي أنشأها Brick أثناء المهام.' : 'How much one person may keep of the files their Bricks’ jobs made.',
      unit: ar ? 'غيغابايت' : 'GB',
      saved: data.each.files === null ? '' : gigabytesText(data.each.files / gigabyte),
      read: wholeOf(gigabyte),
      url: '/api/admin/workbench',
      field: 'maxKeptBytesPerPerson',
      after: ar ? 'إذا تجاوز الملف الحد فلن يُحفظ، وسيخبر Brick الشخص بذلك.' : 'A file that would take someone over this isn’t kept, and their Brick says so.',
    },
    apps: money(ar ? 'التطبيقات للجميع' : 'Apps, everyone together', ar ? 'أقصى ما تدفعه Universe شهريًا للخطوات في التطبيقات المرتبطة بتسجيل الدخول.' : 'The most Universe pays in a month for steps in Apps connected by sign-in.', shared('apps'), 'appUseCeilingMicros', ar ? 'عند نفاد الحصة تنتظر التطبيقات حتى أول الشهر. يوقفها الصفر.' : 'When it is used up, those Apps wait for the 1st. 0 stops them.'),
    // The one money limit that cannot be 0
    computers: {
      ...money(ar ? 'أجهزة الكمبيوتر للجميع' : 'Computers, everyone together', ar ? 'أقصى تكلفة شهرية لجميع مهام الكمبيوتر.' : 'The most all computer work may cost in a month.', shared('computers'), 'poolCeilingMicros', ar ? 'عند نفاد الحصة تنتظر مهام الكمبيوتر.' : 'When it is used up, computer jobs wait.'),
      read: microsOfDollars,
      refused: (text) => (dollarsOrZero(text) === 0 ? (ar ? 'يجب أن تكون الميزانية أكبر من 0.' : 'The budget must be above 0.') : null),
    },
    voice: {
      title: ar ? 'الصوت للجميع' : 'Voice, everyone together',
      description: ar ? 'الصوت الوارد والمنطوق عبر ذكاء Universe الاصطناعي في الشهر.' : 'Audio heard and voice spoken on Universe AI in a month.',
      unit: ar ? 'دقيقة شهريًا' : 'minutes a month',
      saved: shared('voice') === null ? '' : minutesText(shared('voice') as number),
      read: wholeOf(60),
      url: '/api/admin/meter-settings',
      field: 'speechCeilingSeconds',
      after: ar ? 'عند نفاد الحصة يواصل Brick بالكتابة. يوقف الصفر الصوت.' : 'When it is used up, Bricks carry on in text. 0 stops voice.',
    },
    gifts: money(ar ? 'الهدايا والإضافات' : 'Gifts and extra', ar ? 'ما تموّله Universe شهريًا من الرصيد الأساسي والتجديدات والهدايا.' : 'What Universe funds in a month for credit it gives: defaults, renewals and gifts.', shared('gifts'), 'rolloutBudgetMicros', ar ? 'عند نفاد الميزانية تتوقف الإضافات حتى أول الشهر.' : 'When it is used up, nothing more is given until the 1st.'),
  };
}

function RanOutBox({ stat }: { stat?: RanOut }) {
  const { ar } = useAdminLanguage();
  if (!stat) return null;
  return (
    <div className="rounded-2xl bg-foreground/[.04] px-4 py-3" data-testid="limits-ran-out">
      <strong className="text-sm font-semibold">{ar ? 'بناءً على الحصة الحالية' : 'With the amount you have now'}</strong>
      <p className="text-sm text-muted-foreground">{ranOutWords(stat, ar)}</p>
    </div>
  );
}

function TypedSheet({ row, onClose, onSaved }: { row: Typed | null; onClose: () => void; onSaved: () => void }) {
  const { ar, dir } = useAdminLanguage();
  const { addToast } = useToast();
  const [text, setText] = useState(row?.saved ?? '');
  const [saving, setSaving] = useState(false);
  const value = row ? row.read(text) : null;

  async function save() {
    if (!row || value === null) return;
    // What was shown is rounded: saved as typed back, it would move the limit nobody touched
    if (text === row.saved) return onClose();
    setSaving(true);
    const result = await sendJson(row.url, 'PATCH', { [row.field]: value });
    setSaving(false);
    if (!result.ok) {
      addToast({ description: ar ? 'تعذّر الحفظ.' : result.error ?? 'That didn’t save.', variant: 'error' });
      return;
    }
    addToast({ description: ar ? 'تم الحفظ' : 'Saved', variant: 'success', duration: 2000 });
    onSaved();
  }

  return (
    <FormSheet open={row !== null} onOpenChange={(next) => !next && onClose()} title={row?.title ?? ''} description={row?.description}>
      {row && (
        <form dir={dir}
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <div className="flex items-center gap-3">
            <Input className="h-12" inputMode="decimal" aria-label={row.title} placeholder={ar ? 'أدخل المبلغ' : 'Type an amount'} value={text} onChange={(event) => setText(event.target.value)} />
            <span className="whitespace-nowrap text-sm text-muted-foreground">{row.unit}</span>
          </div>
          {row.refused?.(text) && <p className="text-sm text-destructive" role="alert">{row.refused(text)}</p>}
          <RanOutBox stat={row.stat} />
          <p className="text-sm text-muted-foreground">{row.after}</p>
          <SheetButtons go="Save" disabled={value === null} saving={saving} onCancel={onClose} />
        </form>
      )}
    </FormSheet>
  );
}

function Card({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 rounded-[22px] border border-border bg-card p-5" aria-label={title}>
      <div className="flex items-center gap-3 pb-3">
        <span className="flex h-11 w-11 items-center justify-center rounded-full bg-violet-500/20 text-violet-600 dark:text-violet-300">{icon}</span>
        <h2 className="orbit-display text-lg font-bold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function Row({ label, value, share, onOpen, readOnly }: { readOnly?: boolean; label: string; value: string; share?: number | null; onOpen: () => void }) {
  const { ar } = useAdminLanguage();
  return (
    <button type="button" disabled={readOnly} className="block w-full border-t border-border py-3.5 text-start" onClick={onOpen} aria-label={readOnly ? `${label}: ${value}` : ar ? `تعديل ${label}: ${value}` : `Change ${label}: ${value}`}>
      <span className="flex items-center justify-between gap-3">
        <span className="text-sm">{label}</span>
        <span className="flex items-center gap-3 text-sm text-muted-foreground">
          {value}
          {!readOnly && <Pencil className="h-4 w-4 shrink-0" aria-hidden />}
        </span>
      </span>
      {share !== undefined && share !== null && (
        <span className="mt-2 block h-2 overflow-hidden rounded-full bg-foreground/10">
          <span className="block h-full bg-gradient-to-r from-violet-600 to-blue-500" style={{ width: `${share * 100}%` }} />
        </span>
      )}
    </button>
  );
}

export default function LimitsPage() {
  const { ar, dir, lang } = useAdminLanguage();
  const sharedNames = ar ? { apps: 'التطبيقات', computers: 'أجهزة الكمبيوتر', voice: 'الصوت', gifts: 'الهدايا والإضافات' } : SHARED_NAME;
  const replacePage = useReplacePage();
  const [data, setData] = useState<LimitsOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  // "computers" names both a person's row and the shared one, so the shared card opens its own
  const [sharedOpen, setSharedOpen] = useState<SharedKey | null>(null);
  // Which editor is on screen, counted: a save that finishes after its editor was dismissed must not close the one opened since
  const [opening, setOpening] = useState(0);
  const onScreen = useRef(0);
  // The figures an editor opened with: a read that lands while it is open must not put them back over what is being typed
  const [openedWith, setOpenedWith] = useState<LimitsOverview | null>(null);
  const nextEditor = () => {
    onScreen.current += 1;
    setOpening(onScreen.current);
    setOpenedWith(data);
  };
  const edit = (which: Open) => {
    nextEditor();
    setOpen(which);
  };
  const editShared = (which: SharedKey) => {
    nextEditor();
    setSharedOpen(which);
  };

  // Only the newest read is shown: a save reads again, and the earlier read finishing last must not put old figures back
  const latest = useRef(0);
  const read = useCallback(async () => {
    const mine = ++latest.current;
    const result = await sendJson('/api/admin/limits', 'GET');
    return mine === latest.current ? result : null;
  }, []);
  const show = useCallback(
    (result: Awaited<ReturnType<typeof sendJson>> | null) => {
      if (!result) return;
      if (result.status === 401 || result.status === 403) {
        replacePage('/admin');
        return;
      }
      setFailed(!result.ok || !result.data);
      if (result.ok && result.data) setData(result.data as unknown as LimitsOverview);
    },
    [replacePage],
  );
  const load = useCallback(() => {
    void read().then(show);
  }, [read, show]);
  // The first read shows its answer in a callback, once it comes
  useEffect(() => {
    void read().then(show);
  }, [read, show]);

  const saved = () => {
    if (onScreen.current === opening) {
      setOpen(null);
      setSharedOpen(null);
    }
    load();
  };
  const edited = openedWith ?? data;
  const typed = edited && open ? typedRows(edited, ar)[open] : undefined;
  const sharedTyped = edited && sharedOpen ? typedRows(edited, ar)[sharedOpen] : undefined;

  return (
    <div className="grid min-w-0 gap-5" data-testid="limits-page" dir={dir} lang={lang}>
      <PageHeader kind="provider" title={ar ? 'الحدود' : 'Limits'} context={<span className="text-sm text-muted-foreground">{ar ? 'حصة الجميع كل شهر. لتعديل حصة شخص واحد، افتح صفحته في ' : 'What everyone gets each month. To change one person, open them in '}<Link className="underline" href="/admin/people">{ar ? 'الأشخاص' : 'People'}</Link>.</span>} />
      {failed ? (
        <LoadError label={ar ? 'الحدود' : 'the limits'} retry={load} />
      ) : !data ? (
        <LoadingRows label={ar ? 'الحدود' : 'the limits'} rows={3} />
      ) : (
        <>
          <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
            <Card icon={<User className="h-5 w-5" />} title={ar ? 'لكل شخص' : 'Each person'}>
              <Row label={ar ? 'ردود الذكاء الاصطناعي' : 'AI replies'} value={ar ? `${data.each.aiReplies.signedIn} كل ${data.each.aiReplies.windowHours} ساعات` : `${data.each.aiReplies.signedIn.toLocaleString('en')} every ${data.each.aiReplies.windowHours} hours`} onOpen={() => edit('aiReplies')} />
              <Row label={ar ? 'وقت الكمبيوتر' : 'Computer time'} value={moneyEachWords(data.each.computers, ar)} onOpen={() => edit('computers')} />
              <Row label={ar ? 'الملفات' : 'Files'} value={bytesWords(data.each.files, ar)} onOpen={() => edit('files')} />
              <Row label={ar ? 'استخدام التطبيقات' : 'App uses'} value={data.each.appUses === null ? (ar ? 'غير محدد' : 'Not set') : `${usd(data.each.appUses)} ${ar ? 'شهريًا' : 'a month'}`} onOpen={() => edit('appUses')} />
              <Row label={ar ? 'التطبيقات الفورية' : 'Instant Apps'} value={moneyEachWords(data.each.instant, ar)} onOpen={() => edit('instant')} />
            </Card>
            <Card icon={<Users className="h-5 w-5" />} title={ar ? 'للجميع' : 'Everyone together'}>
              {data.together.map((row) => {
                const state = sharedState(row, ar);
                return <Row key={row.key} label={sharedNames[row.key]} readOnly={row.accountBudget} value={state.words} share={state.share} onOpen={() => editShared(row.key)} />;
              })}
              <p className="border-t border-border pt-3.5 text-sm text-muted-foreground">{ar ? 'يصلك تنبيه عند بلوغ 50% و75% و100%.' : "You're told at 50%, 75% and 100%."}</p>
            </Card>
          </div>
          <Link href="/admin/limits/safety" className="flex min-w-0 items-center gap-4 rounded-[22px] border border-border bg-card p-5" data-testid="limits-safety">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-foreground/10">
              <Settings className="h-5 w-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <strong className="orbit-display block text-base font-bold">{ar ? 'حدود الأمان' : 'Safety limits'}</strong>
              <span className="block text-sm text-muted-foreground">{ar ? 'أحجام الملفات ومدة المهام وعدد المهام المتزامنة. القيم الشائعة مضبوطة مسبقًا، ونادرًا ما يحتاج أحد إلى فتحها.' : 'File sizes, how long a job may run, how many at once. Set to common values. Most people never open this.'}</span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 rtl:rotate-180" aria-hidden />
          </Link>

          <AiSheet ar={ar} open={open === 'aiReplies'} onClose={() => setOpen(null)} onSaved={saved} ai={(edited ?? data).each.aiReplies} note={<RanOutBox stat={data.stats.aiReplies} />} />
          <DefaultSheet
            ar={ar}
            category={open === 'computers' ? 'computers' : open === 'instant' ? 'instant_apps' : null}
            view={open === 'computers' ? (edited ?? data).each.computers : open === 'instant' ? (edited ?? data).each.instant : null}
            onClose={() => setOpen(null)}
            onSaved={saved}
            note={open === 'computers' ? <RanOutBox stat={data.stats.computers} /> : undefined}
          />
          <TypedSheet key={open ?? 'each'} row={open === 'files' || open === 'appUses' ? (typed ?? null) : null} onClose={() => setOpen(null)} onSaved={saved} />
          <TypedSheet
            key={`shared-${sharedOpen ?? ''}`}
            row={sharedTyped ?? null}
            onClose={() => setSharedOpen(null)}
            onSaved={saved}
          />
        </>
      )}
    </div>
  );
}
