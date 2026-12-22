'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { issuePreview } from '@/lib/report-codes';
import { CaseSummary, day, hourOf, states, useArabic } from '../CaseSummary';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { EmptyCard, LoadError, LoadingRows } from '../../components/ds';
import type { ProblemDetail, ReportState } from '@/lib/brick-reports';
import styles from '../brick-reports.module.css';

export default function BrickReportPage() {
  const { id } = useParams<{ id: string }>();
  const replacePage = useReplacePage();
  const [problem, setProblem] = useState<ProblemDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'gone' | 'failed'>('loading');
  const [moving, setMoving] = useState(false);
  const [moveFailed, setMoveFailed] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setState((now) => (now === 'ready' ? now : 'loading'));
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports/${encodeURIComponent(id)}`);
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) {
        replacePage('/admin');
        return;
      }
      if (response.status === 404) {
        setState('gone');
        return;
      }
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as ProblemDetail;
      if (mine !== latest.current) return;
      setProblem(next);
      setState('ready');
    } catch {
      if (mine === latest.current) setState('failed');
    }
  }, [id, replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const ar = useArabic();
  const [preview, setPreview] = useState(false);
  const [issue, setIssue] = useState('');
  const [release, setRelease] = useState('');
  const [copied, setCopied] = useState(false);
  // Their GitHub connection couldn't open it: offer the draft on GitHub and the link box instead
  const [byHand, setByHand] = useState(false);
  const create = async () => {
    if (moving) return;
    setMoving(true);
    setMoveFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports/${encodeURIComponent(id)}/issue`, { method: 'POST' });
      if (response.status === 409 && ((await response.json()) as { error?: string }).error === 'no_github') {
        setByHand(true);
        return;
      }
      if (!response.ok) throw new Error('issue');
      setPreview(false);
      await load();
    } catch {
      setMoveFailed(true);
    } finally {
      setMoving(false);
    }
  };
  const move = async (to: ReportState) => {
    if (moving) return;
    setMoving(true);
    setMoveFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: to, ...(problem?.code === null ? {} : to === 'working' ? { issue } : to === 'fixed' ? { release, ...(problem?.stateAt ? { since: problem.stateAt } : {}) } : {}) }),
      });
      if (!response.ok) throw new Error('move');
      setPreview(false);
      await load();
    } catch {
      setMoveFailed(true);
    } finally {
      setMoving(false);
    }
  };

  const title = ar ? 'بلاغات Bricks' : 'Brick reports';
  if (state === 'failed') return <LoadError label={title} retry={() => void load()} />;
  if (state === 'gone') return <EmptyCard kind="bot" title={ar ? 'سُحبت البلاغات' : 'Reports withdrawn'} text="" href="/admin/brick-reports" action={title} />;
  if (state === 'loading' || !problem) return <LoadingRows label={title} rows={3} />;
  const draft = issuePreview(problem);
  // An earlier report (no code) moves as it always did: Working on it, Mark fixed, Back to New, with no issue or release
  const earlier = problem.code === null;
  return (
    <div lang={ar ? 'ar-SA' : 'en-US'} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-1" data-testid="brick-report-page">
      <section className={styles.block}>
        <div className={styles.meta}>
          <b>{states(ar)[problem.state]}</b>
          <span>{ar ? 'أول ظهور' : 'First seen'} <bdi>{day(problem.firstSeenAt, ar)}</bdi></span>
          {problem.knownKeys > 0 && <span>{ar ? 'بمفتاح خاص' : 'Own key'} <bdi>{problem.ownKeys}/{problem.knownKeys}</bdi></span>}
          {problem.issue && <a href={problem.issue} target="_blank" rel="noreferrer">{ar ? 'المهمة' : 'Linked issue'}</a>}
        </div>
        <CaseSummary p={problem} ar={ar} explain />
        {problem.state === 'fixed' && !earlier && <p><bdi>{problem.release}</bdi> · {problem.live ? ar ? 'الإصلاح متاح' : 'Fix live' : ar ? 'بانتظار تأكيد الإصدار' : 'Waiting for live verification'}</p>}
      </section>
      <section className={styles.block}>
        <div className={styles.btns}>
          {problem.state === 'new' && !earlier && <button type="button" className={`${styles.tab} ${styles.go}`} data-testid="brick-report-preview-trigger" aria-expanded={preview} onClick={() => setPreview(!preview)}>{ar ? 'فتح مهمة' : 'Open an issue'}</button>}
          <button type="button" className={styles.tab} onClick={() => void navigator.clipboard.writeText(draft.title + '\n' + draft.body).then(() => setCopied(true)).catch(() => setMoveFailed(true))}>
            {copied ? ar ? 'تم النسخ' : 'Copied' : ar ? 'نسخ للمساعد' : 'Copy for an agent'}
          </button>
          {earlier && problem.state === 'new' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-working" onClick={() => void move('working')}>{ar ? 'قيد العمل' : 'Working on it'}</button>}
          {earlier && problem.state !== 'fixed' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-fixed" onClick={() => void move('fixed')}>{ar ? 'تم الإصلاح' : 'Mark fixed'}</button>}
          {(problem.state === 'new' || problem.state === 'working') && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-not-a-problem" onClick={() => void move('not_a_problem')}>{states(ar).not_a_problem}</button>}
          {problem.state !== 'new' && <button type="button" disabled={moving} className={styles.tab} onClick={() => void move('new')}>{ar ? 'إعادة إلى جديد' : 'Back to New'}</button>}
        </div>
        {preview && problem.state === 'new' && <div className={styles.draft} data-testid="brick-report-preview">
          <span className={styles.note}>{ar ? 'هذا ما سيُنشر على GitHub بالضبط: رموز وأعداد فقط.' : 'This is exactly what gets posted on GitHub. Codes and counts only.'}</span>
          <strong dir="ltr">{draft.title}</strong>
          <pre dir="ltr">{draft.body}</pre>
          {!byHand ? <div className={styles.btns}>
            <button type="button" disabled={moving} className={`${styles.tab} ${styles.go}`} data-testid="brick-report-create" onClick={() => void create()}>{ar ? 'إنشاء المهمة' : 'Create the issue'}</button>
            <button type="button" className={styles.tab} onClick={() => setPreview(false)}>{ar ? 'إلغاء' : 'Cancel'}</button>
          </div> : <>
            <p role="status">{ar ? 'تعذر إنشاؤها من هنا. افتحها على GitHub ثم الصق رابطها.' : 'Couldn’t create it from here. Open it on GitHub, then paste its link.'}</p>
            <a href={draft.url} target="_blank" rel="noreferrer">{ar ? 'فتح المسودة على GitHub' : 'Open the draft on GitHub'}</a>
            <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void move('working'); }}>
              <input type="url" dir="ltr" required value={issue} onChange={(e) => setIssue(e.target.value)} aria-label={ar ? 'رابط المهمة' : 'Issue link'} placeholder={ar ? 'رابط المهمة' : 'Issue link'} />
              <button disabled={moving} className={styles.tab}>{ar ? 'تحقق واربط' : 'Verify and link'}</button>
            </form>
          </>}
        </div>}
        {problem.state === 'working' && !earlier && <>
          <p>{ar ? 'يُرسل إشعار واحد إلى كل مالك بعد التأكد من توفر الإصلاح، وقد يُعاد إرساله إذا ضاع تأكيد التسليم.' : 'Each reporting owner is sent one message once the fix is live. It is sent again if its confirmation is lost.'}</p>
          <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void move('fixed'); }}>
            <label htmlFor="release">{ar ? 'إصدار الإصلاح' : 'Fix release'}</label>
            <input id="release" dir="ltr" required value={release} placeholder="v1.44.3" onChange={(e) => setRelease(e.target.value)} />
            <button className={styles.tab} disabled={moving}>{ar ? 'تم الإصلاح' : 'Mark fixed'}</button>
          </form>
        </>}
        {moveFailed && <p role="alert">{ar ? 'تعذر إتمام العملية. تحقق من التفاصيل وحاول مجددًا.' : 'Couldn’t complete this action. Check the details and try again.'}</p>}
      </section>
      <section className={styles.block}>
        <strong>{ar ? 'كل بلاغ · بتوقيتك' : 'Each report · your time'}</strong>
        {problem.occurrences.map((n,i) => <div key={i} className={styles.meta}>
          <bdi>{hourOf(n.hour, ar)}</bdi>
          <bdi>{n.version ?? '—'}</bdi>
          <span>{n.retried ? ar ? 'أعيدت المحاولة' : 'Retried' : ar ? 'المحاولة الأولى' : 'First try'}</span>
          <code>{n.code ?? '—'}</code>
          {n.eventUrl && <a className={styles.out} href={n.eventUrl} target="_blank" rel="noreferrer">{ar ? 'فتح في Sentry' : 'Open in Sentry'} ↗</a>}
        </div>)}
      </section>
    </div>
  );
}
