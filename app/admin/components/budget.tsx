'use client';

import { useAdminLanguage } from '../use-admin-language';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import type { BudgetReport } from '@/lib/budget/report';
import type { AreaKey, AreaRow, LimitRow as BudgetLimit, ServiceRow } from '@/lib/budget/state';
import { WARN_RANGE, amountOf, atMostWords, dayWords, daysWords, itemName, usd, warningBody, warningTitle, type ItemId, type Outlook } from '@/lib/budget/values';
import { LoadError, LoadingRows, PageHeader, SectionHeader } from './ds';
import { FormSheet } from './form-sheet';
import { SurePill } from './sure-pill';
import { CostsDetail } from './costs-detail';
import { changeLines } from './budget-change-words';
import styles from './ds/ds.module.css';

/**
 * The Budget page (super admins), what Universe pays for: what runs out soon and the one thing that fixes it, this month added up, what
 * is left at each paid service, when to warn, and who changed a limit. It changes no limit: rows lead to the Limits that do.
 */

const limitHref = (id: string) => `/admin/limits/safety#limit-${id}`;

/** The limit each thing opens. */
const LIMIT_OF: Record<'limit_computers' | 'limit_apps' | 'limit_speech', string> = { limit_computers: 'poolCeilingMicros', limit_apps: 'appUseCeilingMicros', limit_speech: 'speechCeilingSeconds' };
const AREAS: Record<AreaKey, { title: string; arabic: string; limit: string }> = {
  chat: { title: 'Chat', arabic: 'الدردشة', limit: 'signedIn' },
  computers: { title: 'Computers', arabic: 'أجهزة الكمبيوتر', limit: 'poolCeilingMicros' },
  apps: { title: 'Connected Apps', arabic: 'التطبيقات المتصلة', limit: 'appUseCeilingMicros' },
  instant: { title: 'Instant Apps', arabic: 'التطبيقات الفورية', limit: 'exposureCeilingMicros' },
  speech: { title: 'Speech', arabic: 'الصوت', limit: 'speechCeilingSeconds' },
  files: { title: 'Files we keep', arabic: 'الملفات المحفوظة', limit: 'storageMicrosPerGbMonth' },
  // Their own screen, on Universe AI: they have no limit among the others
  checks: { title: 'Automatic checks', arabic: 'الفحوص التلقائية', limit: '' },
};

/** The viewer's own clock: "4:05 PM" today, the day before that. */
function when(iso: string, ar: boolean): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(ar ? 'ar-SA' : 'en-US', { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date().toDateString() ? time : `${dayWords(at, ar ? 'ar' : 'en')}${ar ? '،' : ','} ${time}`;
}

const changedWhen = (iso: string, ar: boolean) => {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(ar ? 'ar-SA' : 'en-US', { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date().toDateString() ? (ar ? `اليوم، ${time}` : `today, ${time}`) : `${dayWords(at, ar ? 'ar' : 'en')}${ar ? '،' : ','} ${time}`;
};

/** A money figure never wraps or flips, whichever way the page reads. */
const Money = ({ children }: { children: ReactNode }) => (
  <bdi dir="ltr" className="whitespace-nowrap">
    {children}
  </bdi>
);

/** A sentence kept in its own reading order, whichever way the page runs (names, numbers and full stops stay where they belong). */
const Words = ({ children }: { children: ReactNode }) => <bdi>{children}</bdi>;

/** A card that leads somewhere: the whole of it, with a chevron that turns with the reading direction. */
function RowLink({ href, testId, children }: { href: string; testId?: string; children: ReactNode }) {
  return (
    <Link href={href} className={styles.row} data-testid={testId}>
      {children}
      <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted-foreground rtl:rotate-180" />
    </Link>
  );
}

function Row({ testId, children }: { testId?: string; children: ReactNode }) {
  return (
    <div className={styles.row} data-testid={testId}>
      {children}
    </div>
  );
}

const Title = ({ children }: { children: ReactNode }) => <strong className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-snug">{children}</strong>;
const Sub = ({ children, warn }: { children: ReactNode; warn?: boolean }) => <span className={`flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs ${warn ? 'font-semibold text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>{children}</span>;
const Aside = ({ value, under }: { value: ReactNode; under?: ReactNode }) => (
  <div className="grid shrink-0 justify-items-end gap-0.5 text-end">
    <strong className="text-sm font-bold tabular-nums">{value}</strong>
    {under && <span className="flex flex-wrap items-center justify-end gap-1.5 text-xs text-muted-foreground">{under}</span>}
  </div>
);

function Bar({ share, warn }: { share: number; warn?: boolean }) {
  return (
    <span className="my-1 block h-1.5 overflow-hidden rounded-full bg-foreground/10" aria-hidden="true">
      <span className={`block h-full rounded-full ${warn ? 'bg-amber-500' : 'bg-[image:var(--brand-gradient)]'}`} style={{ width: `${Math.min(100, Math.max(0, share * 100))}%` }} />
    </span>
  );
}

/** What a row says about running out, when it is not simply "about N days left". */
function outlookWords(outlook: Outlook, renewsAt: string | null, ar: boolean): string {
  if (ar) {
    if (outlook.why === 'free') return 'تكلفة استخدام التطبيقات صفر';
    if (outlook.out) return 'نفد الرصيد';
    if (outlook.lasts === 'renews') return renewsAt ? `تتجدد الباقة في ${dayWords(new Date(renewsAt), 'ar')} قبل نفادها` : 'تتجدد الباقة قبل نفادها';
    if (outlook.lasts === 'resets') return 'بهذا المعدّل تكفي حتى نهاية الشهر';
    if (outlook.days !== null) return outlook.atMost ? atMostWords(outlook.days, 'ar') : daysWords(outlook.days, 'ar');
    if (outlook.why === 'no_use') return 'لم تُستخدم مؤخرًا';
    if (outlook.why === 'refills') return 'يُشحن الرصيد تلقائيًا فلا ينفد';
    if (outlook.why === 'not_set') return 'غير محدد';
    if (outlook.why === 'paused') return 'متوقفة لأن الحد صفر';
    if (outlook.why === 'unpriced') return 'لم يُحدَّد سعر بعض الاستخدامات بعد';
    return 'لا توجد بيانات كافية بعد';
  }
  if (outlook.why === 'free') return 'App use costs 0';
  if (outlook.out) return 'Used up';
  if (outlook.lasts === 'renews') return renewsAt ? `Renews on ${dayWords(new Date(renewsAt))}, before it runs out` : 'Renews before it runs out';
  if (outlook.lasts === 'resets') return 'On pace to last the month';
  if (outlook.days !== null) return (outlook.atMost ? atMostWords(outlook.days) : daysWords(outlook.days)).replace(/^\w/, (letter) => letter.toUpperCase());
  if (outlook.why === 'no_use') return 'Nothing used lately';
  if (outlook.why === 'refills') return 'Tops up by itself, so nothing runs out';
  if (outlook.why === 'not_set') return 'Not set';
  if (outlook.why === 'paused') return 'Set to 0, so it is stopped';
  if (outlook.why === 'unpriced') return 'Some use has no price yet';
  return 'Not enough data yet';
}

/** Days we worked out ourselves carry the mark; a fact (used up, renews) does not. */
const estimated = (outlook: Outlook) => !outlook.out && outlook.days !== null && !outlook.lasts;

function Running({ report }: { report: BudgetReport }) {
  const { ar } = useAdminLanguage();
  if (!report.running.length) return null;
  return (
    <section aria-labelledby="budget-running" className="min-w-0" data-testid="budget-running">
      <SectionHeader id="budget-running" title={ar ? 'أوشك على النفاد' : 'Running out soon'} />
      <div className="grid min-w-0 gap-2">
        {report.running.map((warning) => (
          <article key={warning.item} className="grid gap-2 rounded-[18px] border border-amber-500/60 bg-card bg-[linear-gradient(160deg,rgb(245_158_11/0.10),transparent_60%)] p-4" data-testid={`budget-running-${warning.item}`}>
            <h3 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold leading-snug">
              <Words>{warningTitle(warning, ar ? 'ar' : 'en')}</Words>
              {!warning.out && warning.days !== null && <SurePill how="Estimated" />}
            </h3>
            <p className="text-sm leading-relaxed text-foreground/90"><Words>{warningBody(warning, ar ? 'ar' : 'en')}</Words></p>
            {warning.fix === 'limit' ? (
              <Button asChild className="justify-self-start">
                <Link href={limitHref(LIMIT_OF[warning.item as keyof typeof LIMIT_OF])}>{ar ? 'غيّر هذا الحد' : 'Change this limit'}</Link>
              </Button>
            ) : (
              warning.topUpUrl && (
                <Button asChild className="justify-self-start">
                  <a href={warning.topUpUrl} target="_blank" rel="noopener noreferrer">
                    {ar ? 'اشحن الرصيد' : 'Top up'} <ArrowUpRight aria-hidden="true" className="rtl:-scale-x-100" />
                  </a>
                </Button>
              )
            )}
          </article>
        ))}
      </div>
    </section>
  );
}

function areaContext(area: AreaRow, report: BudgetReport, limit: BudgetLimit | undefined, ar: boolean): ReactNode {
  if (area.key === 'chat') return <Sub><Words>{ar ? 'استخدام عادل لكل شخص' : 'Fair usage for each person'}</Words></Sub>;
  if (area.key === 'instant') return <Sub><Words>{ar ? 'لها حدود خاصة بها' : 'Has its own limits'}</Words></Sub>;
  if (area.key === 'files') return <Sub><Words>{ar ? 'تتكرر التكلفة شهريًا' : 'Goes on every month'}</Words></Sub>;
  if (area.key === 'checks') return <Sub><Words>{ar ? 'فحوص الصوت وصفحات المجتمع' : 'Voice and community page checks'}</Words></Sub>;
  if (area.key === 'speech') {
    const hours = (seconds: number) => (seconds / 3600).toLocaleString('en', { maximumFractionDigits: 1 });
    const { used, ceiling } = report.speechSeconds;
    if (ar) return <Sub><Words>{ceiling === null ? `استُخدمت ${hours(used)} ساعة. لم يُحدّد حدّ، فتوقفت الخدمة` : `استُخدمت ${hours(used)} من أصل ${hours(ceiling)} ساعة`}</Words></Sub>;
    return <Sub><Words>{ceiling === null ? `${hours(used)} hours used. No limit is set, so it is stopped` : `${hours(used)} of ${hours(ceiling)} hours used`}</Words></Sub>;
  }
  if (area.key === 'computers') {
    const { heldMicros, setAsideMicros } = report.computers;
    if (ar && (heldMicros > 0 || setAsideMicros > 0)) return (
      <Sub><Words>
        {heldMicros > 0 && <>حُجز مبلغ إضافي قدره <Money>{usd(heldMicros)}</Money> للمهام الجارية</>}
        {heldMicros > 0 && setAsideMicros > 0 && '. '}
        {setAsideMicros > 0 && <>خُصص <Money>{usd(setAsideMicros)}</Money> للأقراص والاحتياطي</>}
      </Words></Sub>
    );
    const parts = [heldMicros > 0 && `${usd(heldMicros)} more is held for running jobs`, setAsideMicros > 0 && `${usd(setAsideMicros)} is set aside for disks and reserve`].filter(Boolean);
    return <Sub><Words>{parts.length ? parts.join('. ') : limit ? outlookWords(limit.outlook, null, ar) : ''}</Words></Sub>;
  }
  return <Sub><Words>{limit ? outlookWords(limit.outlook, null, ar) : ''}</Words></Sub>;
}

function Month({ report }: { report: BudgetReport }) {
  const { ar } = useAdminLanguage();
  const { month } = report;
  const endsOn = dayWords(new Date(new Date(month.end).getTime() - 1), ar ? 'ar' : 'en', 'UTC');
  const limitOf = (area: AreaKey) => report.limits.find((row) => row.item === (area === 'computers' ? 'limit_computers' : area === 'apps' ? 'limit_apps' : area === 'speech' ? 'limit_speech' : null));
  const running = new Set(report.running.map((row) => row.item));
  return (
    <section aria-labelledby="budget-month" className="min-w-0" data-testid="budget-month">
      <SectionHeader id="budget-month" title={ar ? 'هذا الشهر' : 'This month'} />
      <div className="grid gap-4 rounded-[18px] border border-border bg-card p-4">
        <div>
          <p className="text-3xl font-bold tabular-nums" data-testid="budget-spent">
            {month.spentMicros === null ? (
              ar ? 'غير معروف' : 'Unknown'
            ) : (
              <Words>
                {month.incomplete ? (ar ? 'على الأقل ' : 'at least ') : ''}
                <Money>{usd(month.spentMicros)}</Money>
              </Words>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            <Words>
              {ar ? 'المبلغ المنفق حتى الآن' : 'spent so far'}{month.estimated ? (ar ? '، وبعضه تقديري' : ', part estimated') : ''}
              {month.incomplete ? (ar ? '. لم يُحدّد سعر بعض الاستخدامات بعد' : '. Some of it has no price yet') : ''}
            </Words>
          </p>
        </div>
        <div>
          {month.forecastMicros === null ? (
            <p className="text-sm text-muted-foreground" data-testid="budget-forecast">
              {ar ? (month.spentMicros === null ? 'يتعذّر تقدير إنفاق نهاية الشهر حتى يتوفر سعر.' : 'لا توجد بيانات كافية بعد لتقدير إنفاق نهاية الشهر.') : month.spentMicros === null ? 'Where the month ends is unknown until there is a price.' : 'Not enough data yet to say where the month ends.'}
            </p>
          ) : (
            <>
              <p className="text-3xl font-bold tabular-nums" data-testid="budget-forecast">
                <Words>
                  {ar ? (month.forecastPartial ? 'على الأقل ' : 'نحو ') : month.forecastPartial ? 'at least ' : 'about '}
                  <Money>{usd(month.forecastMicros)}</Money>
                </Words>
              </p>
              <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Words>{ar ? 'بحلول' : 'by'} {endsOn}</Words> <SurePill how="Estimated" />
              </p>
            </>
          )}
        </div>
      </div>
      <div className="mt-2 grid min-w-0">
        {month.areas.map((area) => {
          const limit = limitOf(area.key);
          const share = limit && limit.ceiling ? (area.key === 'speech' ? report.speechSeconds.used / limit.ceiling : limit.counted / limit.ceiling) : null;
          const { title, arabic, limit: opens } = AREAS[area.key];
          return (
            <RowLink key={area.key} href={area.key === 'checks' ? '/admin/ai-providers' : limitHref(opens)} testId={`budget-area-${area.key}`}>
              <div className={styles.rowText}>
                <Title>
                  {ar ? arabic : title}
                  {area.sure === 'Estimated' && (area.micros ?? 0) > 0 && <SurePill how="Estimated" />}
                </Title>
                {share !== null && <Bar share={share} warn={limit ? running.has(limit.item) : false} />}
                {areaContext(area, report, limit, ar)}
              </div>
              <Aside
                value={area.micros === null ? (ar ? 'غير معروف' : 'Unknown') : <Money>{usd(area.micros)}</Money>}
                under={
                  limit && limit.ceiling !== null && area.key !== 'speech' ? (
                    // Own sign-in fees are in the amount and not in the Apps limit, so what counts is said by itself
                    area.key === 'apps' && area.micros !== null && limit.counted !== area.micros ? (
                      <Words>
                        {ar && 'احتُسب '}<Money>{usd(limit.counted)}</Money> {ar ? 'من' : 'of'} <Money>{usd(limit.ceiling)}</Money>{!ar && ' counted'}
                      </Words>
                    ) : (
                      <Words>{ar ? 'من' : 'of'} <Money>{usd(limit.ceiling)}</Money></Words>
                    )
                  ) : undefined
                }
              />
            </RowLink>
          );
        })}
      </div>
    </section>
  );
}

function ServiceLine({ row, warn, onKey }: { row: ServiceRow; warn: boolean; onKey: () => void }) {
  const { ar } = useAdminLanguage();
  const name = itemName(row.item, row.nth, ar ? 'ar' : 'en');
  if (row.state === 'read') {
    const value = row.percentLeft !== null ? <Money>{row.percentLeft === 0 && row.remaining ? '<1' : row.percentLeft}%</Money> : row.remaining !== null && row.unit ? <Money>{amountOf(row.remaining, row.unit, ar ? 'ar' : 'en')}</Money> : ar ? 'غير معروف' : 'Unknown';
    return (
      <Row testId={`budget-service-${row.item}`}>
        <div className={styles.rowText}>
          <Title>{name}</Title>
          <Sub warn={warn || row.blocked}>
            <Words>{row.blocked ? (ar ? 'توقفت حتى تُسوّى فاتورتها' : 'Stopped until its billing is sorted') : outlookWords(row.outlook, row.renewsAt, ar)}</Words>
            {estimated(row.outlook) && <SurePill how="Estimated" />}
            {row.checkedAt && <bdi className="font-normal text-muted-foreground">{ar ? 'تم التحقق' : 'Checked'} {when(row.checkedAt, ar)}</bdi>}
          </Sub>
        </div>
        <Aside value={value} under={row.percentLeft !== null ? <Words>{ar ? 'من الباقة' : 'of the plan'}</Words> : undefined} />
        <KeyButton row={row} onKey={onKey} />
      </Row>
    );
  }
  if (row.state === 'needs_key') {
    return (
      <Row testId={`budget-service-${row.item}`}>
        <div className={styles.rowText}>
          <Title>{name}</Title>
          <Sub><Words>{ar ? 'تحتاج قراءة الرصيد إلى مفتاح آخر تضيفه مرة واحدة' : 'Its balance needs one more key, added once'}</Words></Sub>
        </div>
        <Button variant="outline" onClick={onKey}>
          {ar ? 'أضف مفتاحًا' : 'Add key'}
        </Button>
      </Row>
    );
  }
  if (row.state === 'after_use') {
    return (
      <Row testId={`budget-service-${row.item}`}>
        <div className={styles.rowText}>
          <Title>{name}</Title>
          <Sub><Words>{ar ? 'تُدفع الفاتورة بعد الاستخدام فلا ينفد الرصيد' : 'Billed after use, so nothing runs out'}</Words></Sub>
        </div>
        <KeyButton row={row} onKey={onKey} />
      </Row>
    );
  }
  return (
    <Row testId={`budget-service-${row.item}`}>
      <div className={styles.rowText}>
        <Title>{name}</Title>
        <Sub>
          <Words>{row.state === 'counted' || !row.topUpUrl ? (ar ? 'لا تفصح هذه الخدمة عن رصيدها' : 'This service does not share its balance') : (ar ? 'تعذّرت قراءة الرصيد الآن' : 'Could not be read just now')}</Words>
          {row.checkedAt && <bdi>{ar ? 'جرت المحاولة' : 'Tried'} {when(row.checkedAt, ar)}</bdi>}
        </Sub>
      </div>
      <Aside
        value={ar ? 'غير معروف' : 'Unknown'}
        under={
          row.state === 'counted' && row.ourMicros !== null ? (
            <>
              <Words>
                <Money>{usd(row.ourMicros)}</Money> {ar ? 'بحسب حسابنا' : 'by our count'}
              </Words>{' '}
              <SurePill how="Estimated" />
            </>
          ) : undefined
        }
      />
      <KeyButton row={row} onKey={onKey} />
    </Row>
  );
}

/** A saved Listening key can be changed or taken away. */
function KeyButton({ row, onKey }: { row: ServiceRow; onKey: () => void }) {
  const { ar } = useAdminLanguage();
  if (!row.topUpUrl?.includes('soniox')) return null;
  return (
    <Button variant="ghost" size="sm" onClick={onKey}>
      {ar ? 'المفتاح' : 'Key'}
    </Button>
  );
}

function Changes({ report }: { report: BudgetReport }) {
  const { ar } = useAdminLanguage();
  const [all, setAll] = useState(false);
  const lines = changeLines(report.changes, ar);
  const shownLines = all ? lines : lines.slice(0, 10);
  return (
    <section aria-labelledby="budget-changes" className="min-w-0" data-testid="budget-changes">
      <SectionHeader id="budget-changes" title={ar ? 'التغييرات' : 'Changes'} />
      {lines.length === 0 ? (
        <p className="text-sm text-muted-foreground"><Words>{ar ? 'لم يتغيّر أي حدّ بعد. يبدأ السجل من هذا الإصدار.' : 'No limit has been changed yet. The list starts with this release.'}</Words></p>
      ) : (
        <ul className="grid gap-3 rounded-[18px] border border-border bg-card p-4">
          {shownLines.map((line) => (
            <li key={line.key} className="grid gap-0.5">
              <p className="text-sm leading-snug">
                <Words>
                  <strong className="font-semibold">{line.label}:</strong> <bdi>{line.from}</bdi> {ar ? 'إلى' : 'to'} <bdi>{line.to}</bdi>
                </Words>
              </p>
              <p className="text-xs text-muted-foreground">
                <Words>
                  {line.by ?? 'Universe'} · {changedWhen(line.at, ar)}
                </Words>
              </p>
            </li>
          ))}
        </ul>
      )}
      {lines.length > shownLines.length && (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(true)}>
          {ar ? 'عرض المزيد' : 'Show more'}
        </Button>
      )}
    </section>
  );
}

function warnDays(days: number, ar: boolean): string {
  if (!ar) return `${days} ${days === 1 ? 'day' : 'days'}`;
  if (days === 1) return 'يوم واحد';
  if (days === 2) return 'يومين';
  return `${days} ${days < 11 ? 'أيام' : 'يومًا'}`;
}

function problemWords(problem: string, ar: boolean): string {
  if (!ar) return problem;
  switch (problem) {
    case 'The urgent warning cannot come before the first one.': return 'لا يمكن أن يسبق التنبيه العاجل التنبيه الأول.';
    case `Each must be a whole number of days from ${WARN_RANGE.min} to ${WARN_RANGE.max}.`: return `أدخل عددًا صحيحًا من الأيام بين ${WARN_RANGE.min} و${WARN_RANGE.max} في كل خانة.`;
    case 'Paste the whole key.': return 'ألصق المفتاح كاملًا.';
    case 'That key was refused. It needs to be an organization key.': return 'رُفض المفتاح. يجب أن يكون مفتاح مؤسسة.';
    case 'The service did not answer, so the key was not saved. Try again.': return 'لم تستجب الخدمة فلم يُحفظ المفتاح. حاول مجددًا.';
    default: return 'لم تنجح المحاولة. حاول مجددًا.';
  }
}

export function Budget() {
  const { ar, lang, dir } = useAdminLanguage();
  const replacePage = useReplacePage();
  const { addToast } = useToast();
  const [report, setReport] = useState<BudgetReport | null>(null);
  const [failed, setFailed] = useState(false);
  const [detail, setDetail] = useState(false);
  const [sheet, setSheet] = useState<'warn' | 'key' | null>(null);
  const [warn, setWarn] = useState({ warnDays: '', urgentDays: '' });
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/budget');
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return;
      }
      if (!response.ok) throw new Error('load');
      setReport((await response.json()) as BudgetReport);
    } catch {
      setFailed(true);
    }
  }, [replacePage]);

  useEffect(() => {
    load();
  }, [load]);

  // Which opening of a sheet is on screen: a save that finishes late touches only the sheet it was sent from
  const opening = useRef(0);
  const closeSheet = () => {
    opening.current += 1;
    setSheet(null);
  };

  function openSheet(which: 'warn' | 'key') {
    opening.current += 1;
    setProblem(null);
    setKey('');
    if (report) setWarn({ warnDays: String(report.warn.warnDays), urgentDays: String(report.warn.urgentDays) });
    setSheet(which);
  }

  async function send(method: 'PATCH' | 'PUT', body: unknown) {
    const from = opening.current;
    // A failure is still said once its sheet is gone, since the change did not happen
    const failed = (message: string) => (from === opening.current ? setProblem(message) : addToast({ description: problemWords(message, ar), variant: 'error' }));
    setSaving(true);
    setProblem(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/budget', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const answer = (await response.json().catch(() => null)) as (BudgetReport & { error?: string }) | null;
      if (!response.ok || !answer) {
        failed(answer?.error ?? 'That didn’t work. Try again.');
        return;
      }
      setReport(answer);
      if (from === opening.current) setSheet(null);
      addToast({ description: ar ? 'تم الحفظ' : 'Saved', variant: 'success', duration: 2000 });
    } catch {
      failed('That didn’t work. Try again.');
    } finally {
      setSaving(false);
    }
  }

  const running = new Set(report?.running.map((row) => row.item as ItemId) ?? []);

  return (
    <div lang={lang} dir={dir} className="grid min-w-0 gap-6" data-testid="budget-page">
      <PageHeader kind="provider" title={ar ? 'الميزانية' : 'Budget'} context={<span className="text-sm text-muted-foreground"><Words>{ar ? 'ما تدفعه Universe هذا الشهر. لا يشمل ذلك استخدام الأشخاص لمفاتيحهم الخاصة.' : 'What Universe pays for this month. People’s own keys are not counted.'}</Words></span>} />

      {failed ? (
        <LoadError label={ar ? 'الميزانية' : 'the budget'} retry={load} />
      ) : !report ? (
        <LoadingRows label={ar ? 'الميزانية' : 'the budget'} rows={4} />
      ) : (
        <>
          <Running report={report} />
          <Month report={report} />
        </>
      )}

      <section className="min-w-0">
        <button type="button" className={`${styles.row} w-full text-start`} aria-expanded={detail} onClick={() => setDetail(!detail)} data-testid="budget-detail-row">
          <div className={styles.rowText}>
            <Title>{ar ? 'حسب الشخص ووحدة Brick واليوم' : 'By person, Brick and day'}</Title>
            <Sub><Words>{ar ? 'نفس ما كانت تعرضه صفحة التكاليف' : 'What Costs showed, unchanged'}</Words></Sub>
          </div>
          {detail ? <ChevronDown size={18} aria-hidden="true" className="shrink-0 text-muted-foreground" /> : <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted-foreground rtl:rotate-180" />}
        </button>
        {detail && (
          <div className="mt-4">
            <CostsDetail />
          </div>
        )}
      </section>

      {report && (
        <>
          {report.services.length > 0 && (
            <section aria-labelledby="budget-services" className="min-w-0" data-testid="budget-services">
              <SectionHeader id="budget-services" title={ar ? 'المتبقي لدى كل خدمة مدفوعة' : 'Left at each paid service'} />
              <div className="grid min-w-0">
                {report.services.map((row) => (
                  <ServiceLine key={row.item} row={row} warn={running.has(row.item)} onKey={() => openSheet('key')} />
                ))}
              </div>
            </section>
          )}

          <section aria-labelledby="budget-warn" className="min-w-0" data-testid="budget-warn">
            <SectionHeader id="budget-warn" title={ar ? 'نبّهني' : 'Warn me'} />
            <button type="button" className={`${styles.row} w-full text-start`} onClick={() => openSheet('warn')}>
              <div className={styles.rowText}>
                <Title>{ar ? 'قبل نفاد الرصيد أو بلوغ الحد' : 'Before something runs out'}</Title>
                <Sub>
                  <Words>
                    {ar
                      ? `${report.inChat ? 'على صفحة Orbit الرئيسية وفي محادثتك في Universe' : 'على صفحة Orbit الرئيسية'}، ومجددًا عند تبقّي ${warnDays(report.warn.urgentDays, ar)}`
                      : `${report.inChat ? 'On Orbit home and in your Universe chat' : 'On Orbit home'}, and again at ${warnDays(report.warn.urgentDays, ar)}`}
                  </Words>
                </Sub>
              </div>
              <Aside value={<Words>{warnDays(report.warn.warnDays, ar)}</Words>} />
              <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted-foreground rtl:rotate-180" />
            </button>
          </section>

          <Changes report={report} />
        </>
      )}

      <FormSheet open={sheet === 'warn'} onOpenChange={(open) => !open && closeSheet()} title={ar ? <span lang={lang} dir={dir} className="block text-start">قبل نفاد الرصيد أو بلوغ الحد</span> : 'Before something runs out'} description={ar ? <span lang={lang} dir={dir} className="block text-start">قبل كم يوم تريد تلقّي التنبيه؟</span> : 'How many days ahead to warn you.'}>
        <form dir={dir} lang={lang}
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            send('PATCH', { warnDays: Number(warn.warnDays), urgentDays: Number(warn.urgentDays) });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="warn-days">{ar ? 'عدد الأيام المتبقية عند التنبيه الأول' : 'Warn me this many days before'}</Label>
            <Input id="warn-days" type="number" inputMode="numeric" min={WARN_RANGE.min} max={WARN_RANGE.max} step={1} required className="h-11" value={warn.warnDays} onChange={(event) => setWarn({ ...warn, warnDays: event.target.value })} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="urgent-days">{ar ? 'عدد الأيام المتبقية عند التنبيه الثاني' : 'Warn me again at'}</Label>
            <Input id="urgent-days" type="number" inputMode="numeric" min={WARN_RANGE.min} max={WARN_RANGE.max} step={1} required className="h-11" value={warn.urgentDays} onChange={(event) => setWarn({ ...warn, urgentDays: event.target.value })} />
          </div>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problemWords(problem, ar)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={closeSheet}>
              {ar ? 'إلغاء' : 'Cancel'}
            </Button>
            <Button type="submit" disabled={saving}>
              {ar ? 'حفظ' : 'Save'}
            </Button>
          </div>
        </form>
      </FormSheet>

      <FormSheet open={sheet === 'key'} onOpenChange={(open) => !open && closeSheet()} title={ar ? <span lang={lang} dir={dir} className="block text-start">مفتاح رصيد الاستماع</span> : 'Key for the Listening balance'} description={ar ? <span lang={lang} dir={dir} className="block text-start">مفتاح مؤسسة من خدمة الاستماع. يُحفظ مشفّرًا ولا يُعرض مجددًا.</span> : 'An organization key from the Listening service. It is stored encrypted and never shown again.'}>
        <form dir={dir} lang={lang}
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            send('PUT', { listeningKey: key });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="listening-key">{ar ? 'مفتاح المؤسسة' : 'Organization key'}</Label>
            <Input id="listening-key" type="password" autoComplete="off" required minLength={8} className="h-11" value={key} placeholder={report?.listeningKey ? (ar ? `محفوظ، ينتهي بـ ${report.listeningKey.last4}` : `Saved, ends in ${report.listeningKey.last4}`) : ''} onChange={(event) => setKey(event.target.value)} />
            <a href="https://console.soniox.com/" target="_blank" rel="noopener noreferrer" className="text-sm underline underline-offset-4">
              {ar ? 'احصل عليه من الخدمة' : 'Get it from the service'}
            </a>
          </div>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problemWords(problem, ar)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {report?.listeningKey && (
              <Button type="button" variant="ghost" className="me-auto text-destructive" disabled={saving} onClick={() => send('PUT', { listeningKey: null })}>
                {ar ? 'إزالة المفتاح' : 'Remove key'}
              </Button>
            )}
            <Button type="button" variant="ghost" onClick={closeSheet}>
              {ar ? 'إلغاء' : 'Cancel'}
            </Button>
            <Button type="submit" disabled={saving}>
              {ar ? 'حفظ' : 'Save'}
            </Button>
          </div>
        </form>
      </FormSheet>
    </div>
  );
}
