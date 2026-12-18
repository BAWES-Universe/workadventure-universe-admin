'use client';
import { useSyncExternalStore } from 'react';
import type { ProblemRow, ReportState } from '@/lib/brick-reports';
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
  ? { new: 'جديد', working: 'قيد العمل', fixed: 'تم الإصلاح' }
  : { new: 'New', working: 'Working on', fixed: 'Fixed' };

function headline(p: ProblemRow, ar: boolean) {
  const reasons: Record<string,string[]> = {
    stale_job: ['Computer returned an earlier job', 'أعاد الكمبيوتر مهمة سابقة'],
    start_failed: ['Computer couldn’t start a job', 'تعذر بدء مهمة على الكمبيوتر'],
    start_expired: ['Job start expired', 'انتهت مهلة بدء المهمة'],
    start_unknown: ['Job start unconfirmed', 'لم يتأكد بدء المهمة'],
    page_read_failed: ['Page couldn’t be read', 'تعذرت قراءة الصفحة'],
    app_http_400: ['Apps rejected the request', 'رفضت التطبيقات الطلب'],
    app_rate_limited: ['Apps asked to try later', 'طلبت التطبيقات المحاولة لاحقًا'],
    app_signed_out: ['Apps need a new sign-in', 'يلزم تسجيل الدخول إلى التطبيقات من جديد'],
    app_timed_out: ['Apps took too long to respond', 'تأخرت استجابة التطبيقات'],
    none_repeated: ['A check repeated an alert', 'كرر الفحص تنبيهًا'],
  };
  // An earlier report has no code: its own title (built from fixed words by rowOf) says which area and failure it is; "Earlier report" is a badge beside it
  return reasons[p.code ?? '']?.[ar ? 1 : 0] ?? (p.code ? p.code.replaceAll('_', ' ') : p.title);
}
export function CaseSummary({ p, ar }: { p: ProblemRow; ar: boolean }) {
  const max = Math.max(1, ...p.trend);
  return <>
    <div className={styles.meta}>
      <span className={styles.chip} data-tone={p.stoppedWork ? 'back' : undefined}>{p.stoppedWork ? ar ? 'توقف العمل' : 'Stopped work' : ar ? 'لم يتوقف العمل' : 'Work continued'}</span>
      {p.code === null && <span className={styles.chip}>{ar ? 'بلاغ سابق' : 'Earlier report'}</span>}
      {p.cameBack && <span>{ar ? 'عادت المشكلة' : 'Came back'}</span>}
      {p.rising && <span>{ar ? 'يتزايد' : 'Rising'}</span>}
      <bdi dir="ltr">{p.operation} · {p.code ?? p.failure}</bdi>
    </div>
    <h2 className={styles.title}>{headline(p,ar)}</h2>
    <div className={styles.summary}>
      <div className={styles.meta}>
        <b>{p.times} {ar ? 'بلاغات مقبولة' : 'accepted reports'}</b>
        <span>{p.events} {ar ? 'أحداث تشخيصية' : 'diagnostic events'}</span>
        <span>{p.bricks} Bricks · {p.people} {ar ? 'أشخاص' : 'people'}</span>
        <span>{ar ? 'أعيدت المحاولة' : 'Retried'} {p.retried}</span>
        <span>{ar ? 'الإصدار' : 'Version'} <bdi>{p.version ?? '—'}</bdi></span>
        <span>{ar ? 'آخر ظهور' : 'Last seen'} <bdi>{p.lastSeenAt.slice(0,10)}</bdi></span>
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
