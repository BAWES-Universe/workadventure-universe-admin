'use client';
import { useSyncExternalStore } from 'react';
import type { ProblemRow, ReportState } from '@/lib/brick-reports';
import { reportHeadline, reportSentence } from '@/lib/report-words';
import styles from './brick-reports.module.css';

export function useArabic() {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener('languagechange', listener);
      return () => window.removeEventListener('languagechange', listener);
    },
    () => navigator.language.startsWith('ar') || document.documentElement.lang.startsWith('ar'),
    () => false,
  );
}
export const states = (ar: boolean): Record<ReportState, string> => ar
  ? { new: 'جديد', working: 'قيد العمل', fixed: 'تم الإصلاح', not_a_problem: 'ليست مشكلة' }
  : { new: 'New', working: 'Working on', fixed: 'Fixed', not_a_problem: 'Not a problem' };

const locale = (ar: boolean) => (ar ? 'ar-SA-u-ca-gregory' : 'en-GB');
/** A day as "21 Dec", in the reader's own time zone, like every time on these screens. */
export const day = (iso: string, ar: boolean) => new Date(iso).toLocaleDateString(locale(ar), { day: 'numeric', month: 'short' });
/** An hour ("2026-12-21T11", UTC) as "21 Dec, 14:00" in the reader's own time zone. Never finer than the hour. */
export const hourOf = (hour: string, ar: boolean) => new Date(hour + ':00:00Z').toLocaleString(locale(ar), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const wordsOf = (p: ProblemRow) => ({ code: p.code ?? '', tool: p.operation, failure: p.failure, area: p.area, appName: p.appName });

/** Arabic counts by its plural rules: none, one, two, a few (3-10), many (11-99), and the rest (100, 101...). `{n}` is the number. */
type ArabicForms = Record<Intl.LDMLPluralRule, string>;
const arabicRules = new Intl.PluralRules('ar');
const arabicCount = (n: number, forms: ArabicForms) => forms[arabicRules.select(n)].replace('{n}', String(n));
const REPORTS_AR: ArabicForms = { zero: 'لا بلاغات مقبولة', one: 'بلاغ مقبول واحد', two: 'بلاغان مقبولان', few: '{n} بلاغات مقبولة', many: '{n} بلاغًا مقبولًا', other: '{n} بلاغ مقبول' };
const EVENTS_AR: ArabicForms = { zero: 'لا أحداث تشخيصية', one: 'حدث تشخيصي واحد', two: 'حدثان تشخيصيان', few: '{n} أحداث تشخيصية', many: '{n} حدثًا تشخيصيًا', other: '{n} حدث تشخيصي' };
const BRICKS_AR: ArabicForms = { zero: '0 Bricks', one: 'Brick واحد', two: '2 Bricks', few: '{n} Bricks', many: '{n} Bricks', other: '{n} Bricks' };
const PEOPLE_AR: ArabicForms = { zero: 'لا أشخاص', one: 'شخص واحد', two: 'شخصان', few: '{n} أشخاص', many: '{n} شخصًا', other: '{n} شخص' };

export function CaseSummary({ p, ar, explain = false }: { p: ProblemRow; ar: boolean; explain?: boolean }) {
  const max = Math.max(1, ...p.trend);
  const count = (n: number, one: string, many: string, arabic: ArabicForms) => (ar ? arabicCount(n, arabic) : `${n} ${n === 1 ? one : many}`);
  // An earlier report has no code: its own title (fixed words) says which area and failure it is; "Earlier report" is a badge beside it
  const sentence = explain && p.code ? reportSentence(wordsOf(p), ar) : '';
  return <>
    <div className={styles.meta}>
      <span className={styles.chip} data-tone={p.stoppedWork ? 'back' : undefined}>{p.stoppedWork ? ar ? 'توقف العمل' : 'Stopped work' : ar ? 'لم يتوقف العمل' : 'Work continued'}</span>
      {p.state === 'not_a_problem' && <span className={styles.chip} data-tone="fixed">{states(ar).not_a_problem}</span>}
      {p.code === null && !p.suggestion && <span className={styles.chip}>{ar ? 'بلاغ سابق' : 'Earlier report'}</span>}
      {p.suggestion && <span className={styles.chip}>{ar ? 'اقتراح' : 'Suggestion'}</span>}
      {p.cameBack && <span>{ar ? 'عادت المشكلة' : 'Came back'}</span>}
      {p.rising && <span>{ar ? 'يتزايد' : 'Rising'}</span>}
      {!p.suggestion && <bdi dir="ltr">{p.operationKey} · {p.code ?? p.failure}</bdi>}
    </div>
    <h2 className={styles.title} dir="auto">{p.code ? reportHeadline(wordsOf(p), ar) : p.title}</h2>
    {sentence && <p>{sentence}</p>}
    <div className={styles.summary}>
      <div className={styles.meta}>
        <b>{count(p.times, 'accepted report', 'accepted reports', REPORTS_AR)}</b>
        <span>{count(p.events, 'diagnostic event', 'diagnostic events', EVENTS_AR)}</span>
        <span><bdi>{count(p.bricks, 'Brick', 'Bricks', BRICKS_AR)}</bdi> · <bdi>{count(p.people, 'person', 'people', PEOPLE_AR)}</bdi></span>
        <span>{ar ? 'أعيدت المحاولة' : 'Retried'} {p.retried}</span>
        <span>{ar ? 'الإصدار' : 'Version'} <bdi>{p.version ?? '—'}</bdi></span>
        <span>{ar ? 'آخر ظهور' : 'Last seen'} <bdi>{day(p.lastSeenAt, ar)}</bdi></span>
      </div>
      <div>
        <div className={styles.trend} role="img" aria-label={p.trend.join(', ')}>
          {p.trend.map((n,i) => <i key={i} title={String(n)} style={{height: n/max*100+'%', opacity:n ? 1 : 0.25}} />)}
        </div>
        <span className={styles.note}>{ar ? 'آخر ١٤ يومًا' : 'Last 14 days'}</span>
      </div>
    </div>
  </>;
}
