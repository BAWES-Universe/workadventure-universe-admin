'use client';
import { useSyncExternalStore } from 'react';
import type { ProblemRow } from '@/lib/brick-reports';
import { reportHeadline, reportSentence } from '@/lib/report-words';
import styles from './brick-reports.module.css';
import { countOf, figure, screenWords, states } from './brick-reports-words';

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
const locale = (ar: boolean) => (ar ? 'ar-SA-u-ca-gregory' : 'en-GB');
/** A day as "21 Dec", in the reader's own time zone, like every time on these screens. */
export const day = (iso: string, ar: boolean) => new Date(iso).toLocaleDateString(locale(ar), { day: 'numeric', month: 'short' });
/** An hour ("2026-12-21T11", UTC) as "21 Dec, 14:00" in the reader's own time zone. Never finer than the hour. */
export const hourOf = (hour: string, ar: boolean) => new Date(hour + ':00:00Z').toLocaleString(locale(ar), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const wordsOf = (p: ProblemRow) => ({ code: p.code ?? '', tool: p.operation, failure: p.failure, area: p.area, appName: p.appName });

export function CaseSummary({ p, ar, explain = false }: { p: ProblemRow; ar: boolean; explain?: boolean }) {
  const max = Math.max(1, ...p.trend);
  const t = screenWords(ar);
  // An earlier report has no code: its own title (fixed words) says which area and failure it is; "Earlier report" is a badge beside it.
  // That title was kept in English, so in Arabic it is made again from our own fixed words
  const sentence = explain && p.code ? reportSentence(wordsOf(p), ar) : '';
  return <>
    <div className={styles.meta}>
      <span className={styles.chip} data-tone={p.stoppedWork ? 'back' : undefined}>{p.stoppedWork ? t.stoppedWork : t.workContinued}</span>
      {p.state === 'not_a_problem' && <span className={styles.chip} data-tone="fixed">{states(ar).not_a_problem}</span>}
      {p.code === null && !p.suggestion && <span className={styles.chip}>{t.earlierReport}</span>}
      {p.suggestion && <span className={styles.chip}>{t.suggestion}</span>}
      {p.cameBack && <span>{t.cameBack}</span>}
      {p.rising && <span>{t.rising}</span>}
      {!p.suggestion && <bdi dir="ltr">{p.operationKey} · {p.code ?? p.failure}</bdi>}
    </div>
    <h2 className={styles.title} dir="auto">{p.code || (ar && !p.suggestion) ? reportHeadline(wordsOf(p), ar) : p.title}</h2>
    {sentence && <p>{sentence}</p>}
    <div className={styles.summary}>
      <div className={styles.meta}>
        <b>{countOf.reports(p.times, ar)}</b>
        <span>{countOf.events(p.events, ar)}</span>
        <span><bdi>{countOf.bricks(p.bricks, ar)}</bdi> · <bdi>{countOf.people(p.people, ar)}</bdi></span>
        <span>{t.retried} {figure(p.retried, ar)}</span>
        <span>{t.version} <bdi>{p.version ?? '—'}</bdi></span>
        <span>{t.lastSeen} <bdi>{day(p.lastSeenAt, ar)}</bdi></span>
      </div>
      <div>
        <div className={styles.trend} role="img" aria-label={p.trend.map((n) => figure(n, ar)).join(ar ? '، ' : ', ')}>
          {p.trend.map((n,i) => <i key={i} title={figure(n, ar)} style={{height: n/max*100+'%', opacity:n ? 1 : 0.25}} />)}
        </div>
        <span className={styles.note}>{t.last14Days}</span>
      </div>
    </div>
  </>;
}
