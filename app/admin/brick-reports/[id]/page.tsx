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
  const [nowWords, setNowWords] = useState('');
  const [tryLink, setTryLink] = useState('');
  const [copied, setCopied] = useState(false);
  // Their GitHub connection couldn't open it: offer the draft on GitHub and the link box instead
  const [byHand, setByHand] = useState(false);
  // What Create found out: the counts moved, GitHub didn't answer, or it opened an issue the report could no longer take
  const [told, setTold] = useState<{ why: 'changed' | 'unavailable' | 'busy' } | { why: 'unlinked'; issue: string } | null>(null);
  const togglePreview = (open: boolean) => {
    setPreview(open);
    setByHand(false);
    setTold(null);
  };
  const create = async (draft: { title: string; body: string }) => {
    if (moving) return;
    setMoving(true);
    setMoveFailed(false);
    setTold(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports/${encodeURIComponent(id)}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: draft.title, body: draft.body }),
      });
      if (!response.ok) {
        const answer = (await response.json().catch(() => ({}))) as { error?: string; issue?: string };
        if (answer.error === 'no_github') return setByHand(true);
        if (answer.error === 'unavailable' || answer.error === 'busy') return setTold({ why: answer.error });
        if (answer.error === 'changed') setTold({ why: 'changed' });
        else if (answer.issue) setTold({ why: 'unlinked', issue: answer.issue });
        else setMoveFailed(true);
        return await load();
      }
      setPreview(false);
      await load();
    } catch {
      // The answer never came: pressing Create again finds what was opened, if anything was
      setTold({ why: 'unavailable' });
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
        body: JSON.stringify({
          state: to,
          ...(problem?.code === null && !problem.suggestion ? {} : to === 'working' && !problem?.suggestion ? { issue } : to === 'fixed' ? { release, ...(problem?.stateAt ? { since: problem.stateAt } : {}), ...(nowWords.trim() ? { nowWords: nowWords.trim() } : {}), ...(tryLink.trim() ? { tryLink: tryLink.trim() } : {}) } : {}),
        }),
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
  const earlier = problem.code === null && !problem.suggestion;
  const suggestion = problem.suggestion;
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
        {suggestion && <div data-testid="brick-suggestion-detail">
          <strong>{ar ? 'ما الذي سيتغير' : 'What would change'}</strong>
          <p dir="auto">{problem.change}</p>
          {problem.words && <>
            <strong>{ar ? 'كلمات المرسل كما هي' : 'Their exact words'}</strong>
            <p dir="auto">{problem.words}</p>
          </>}
          <p className={styles.note}>{problem.wantsToHear ? ar ? 'المرسل ينتظر أن يعرف عندما يصبح متاحًا.' : 'The sender asked to hear when it is live.' : ar ? 'المرسل لم يطلب أن يعرف.' : 'The sender did not ask to hear back.'}</p>
        </div>}
        {problem.state === 'fixed' && !earlier && <p><bdi>{problem.release}</bdi> · {problem.live ? ar ? 'الإصلاح متاح' : 'Fix live' : ar ? 'بانتظار تأكيد الإصدار' : 'Waiting for live verification'}</p>}
      </section>
      <section className={styles.block}>
        <div className={styles.btns}>
          {problem.state === 'new' && suggestion && <button type="button" disabled={moving} className={`${styles.tab} ${styles.go}`} data-testid="brick-suggestion-working" onClick={() => void move('working')}>{ar ? 'قيد العمل' : 'Working on it'}</button>}
          {problem.state === 'new' && !earlier && !suggestion && <button type="button" className={`${styles.tab} ${styles.go}`} data-testid="brick-report-preview-trigger" aria-expanded={preview} onClick={() => togglePreview(!preview)}>{ar ? 'فتح مهمة' : 'Open an issue'}</button>}
          {!suggestion && <button type="button" className={styles.tab} onClick={() => void navigator.clipboard.writeText(draft.title + '\n' + draft.body).then(() => setCopied(true)).catch(() => setMoveFailed(true))}>
            {copied ? ar ? 'تم النسخ' : 'Copied' : ar ? 'نسخ للمساعد' : 'Copy for an agent'}
          </button>}
          {earlier && problem.state === 'new' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-working" onClick={() => void move('working')}>{ar ? 'قيد العمل' : 'Working on it'}</button>}
          {earlier && problem.state !== 'fixed' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-fixed" onClick={() => void move('fixed')}>{ar ? 'تم الإصلاح' : 'Mark fixed'}</button>}
          {(problem.state === 'new' || problem.state === 'working') && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-not-a-problem" onClick={() => void move('not_a_problem')}>{states(ar).not_a_problem}</button>}
          {problem.state !== 'new' && <button type="button" disabled={moving} className={styles.tab} onClick={() => void move('new')}>{ar ? 'إعادة إلى جديد' : 'Back to New'}</button>}
        </div>
        {told?.why === 'changed' && <p role="status">{ar ? 'تغيرت الأعداد منذ فتحت المسودة. راجعها ثم اضغط إنشاء مرة أخرى.' : 'The counts changed since you opened the draft. Check it, then press Create again.'}</p>}
        {told?.why === 'unavailable' && <p role="alert">{ar ? 'لم يرد GitHub. اضغط إنشاء مرة أخرى: لن تُفتح مهمة ثانية.' : 'GitHub didn’t answer. Press Create again: it won’t open a second one.'}</p>}
        {told?.why === 'busy' && <p role="status">{ar ? 'المهمة قيد الإنشاء بالفعل. انتظر قليلًا ثم أعد المحاولة.' : 'This issue is already being created. Wait a moment, then try again.'}</p>}
        {told?.why === 'unlinked' && <p role="alert">{ar ? 'أُنشئت المهمة، لكن حالة البلاغ تغيرت فلم تُربط به: ' : 'The issue was opened, but the report moved meanwhile, so it isn’t linked: '}<a href={told.issue} target="_blank" rel="noreferrer">{ar ? 'فتح المهمة' : 'Open the issue'}</a></p>}
        {preview && problem.state === 'new' && <div className={styles.draft} data-testid="brick-report-preview">
          <span className={styles.note}>{ar ? 'هذا ما سيُنشر على GitHub بالضبط: رموز وأعداد فقط.' : 'This is exactly what gets posted on GitHub. Codes and counts only.'}</span>
          <strong dir="ltr">{draft.title}</strong>
          <pre dir="ltr">{draft.body}</pre>
          {!byHand ? <div className={styles.btns}>
            <button type="button" disabled={moving} className={`${styles.tab} ${styles.go}`} data-testid="brick-report-create" onClick={() => void create(draft)}>{ar ? 'إنشاء المهمة' : 'Create the issue'}</button>
            <button type="button" className={styles.tab} onClick={() => togglePreview(false)}>{ar ? 'إلغاء' : 'Cancel'}</button>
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
          <p>{suggestion ? ar ? 'تُرسل رسالة واحدة إلى المرسل بعد التأكد من توفره، فقط إن طلب ذلك.' : 'The sender is sent one message once it is live, only if they asked to hear.' : ar ? 'يُرسل إشعار واحد إلى كل مالك بعد التأكد من توفر الإصلاح، وقد يُعاد إرساله إذا ضاع تأكيد التسليم.' : 'Each reporting owner is sent one message once the fix is live. It is sent again if its confirmation is lost.'}</p>
          <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void move('fixed'); }}>
            <label htmlFor="release">{ar ? 'إصدار الإصلاح' : 'Fix release'}</label>
            <input id="release" dir="ltr" required value={release} placeholder="v1.44.3" onChange={(e) => setRelease(e.target.value)} />
            {suggestion && <>
              <label htmlFor="now-words">{ar ? 'أكمل: «يمكنك الآن …» بلغة الاقتراح' : 'Finish “You can now …” in the suggestion’s language'}</label>
              <input id="now-words" dir="auto" maxLength={120} required={problem.wantsToHear} value={nowWords} placeholder={ar ? 'ترتيب الملفات حسب التاريخ' : 'sort files by date'} onChange={(e) => setNowWords(e.target.value)} />
              <label htmlFor="try-link">{ar ? 'رابط «جرّبه» (اختياري، وإلا تُفتح صفحة Brick)' : '“Try it” link (optional, else the Brick’s page)'}</label>
              <input id="try-link" type="url" pattern="https://.*" dir="ltr" maxLength={300} value={tryLink} onChange={(e) => setTryLink(e.target.value)} />
            </>}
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
