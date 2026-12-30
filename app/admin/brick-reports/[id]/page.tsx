'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { issuePreview } from '@/lib/report-codes';
import { CaseSummary, day, hourOf, useArabic } from '../CaseSummary';
import { screenWords, states } from '../brick-reports-words';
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
  const t = screenWords(ar);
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
      if (!response.ok) {
        // Refused because the case moved on (another operator, or its reports were taken back): show it as it is now, to look at again
        if (response.status === 409 || response.status === 404) await load();
        throw new Error('move');
      }
      setPreview(false);
      await load();
    } catch {
      setMoveFailed(true);
    } finally {
      setMoving(false);
    }
  };

  const title = t.brickReports;
  // The issue is public whatever became of the report: its address stays on screen until the operator leaves, so it can be closed
  const unlinked = told?.why === 'unlinked' && <p role="alert">{t.theIssueWasOpened}<a href={told.issue} target="_blank" rel="noreferrer">{t.openTheIssue}</a></p>;
  if (state === 'failed' || state === 'gone') return (
    <div lang={ar ? 'ar-SA' : 'en-US'} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-1">
      {unlinked}
      {state === 'failed' ? <LoadError label={title} retry={() => void load()} /> : <EmptyCard kind="bot" title={t.reportsWithdrawn} text="" href="/admin/brick-reports" action={title} />}
    </div>
  );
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
          <span>{t.firstSeen} <bdi>{day(problem.firstSeenAt, ar)}</bdi></span>
          {problem.knownKeys > 0 && <span>{t.ownKeyOf(problem.ownKeys, problem.knownKeys)}</span>}
          {problem.issue && <a href={problem.issue} target="_blank" rel="noreferrer">{t.linkedIssue}</a>}
        </div>
        <CaseSummary p={problem} ar={ar} explain />
        {suggestion && <div data-testid="brick-suggestion-detail">
          <strong>{t.whatWouldChange}</strong>
          <p dir="auto">{problem.change}</p>
          {problem.words && <>
            <strong>{t.theirExactWords}</strong>
            <p dir="auto">{problem.words}</p>
          </>}
          <p className={styles.note}>{problem.wantsToHear ? t.theSenderAskedToHear : t.theSenderDidNotAsk}</p>
        </div>}
        {problem.state === 'fixed' && !earlier && <p><bdi>{problem.release}</bdi> · {problem.live ? t.fixLive : t.waitingForLiveVerification}</p>}
      </section>
      <section className={styles.block}>
        <div className={styles.btns}>
          {problem.state === 'new' && suggestion && <button type="button" disabled={moving} className={`${styles.tab} ${styles.go}`} data-testid="brick-suggestion-working" onClick={() => void move('working')}>{t.workingOnIt}</button>}
          {problem.state === 'new' && !earlier && !suggestion && <button type="button" className={`${styles.tab} ${styles.go}`} data-testid="brick-report-preview-trigger" aria-expanded={preview} onClick={() => togglePreview(!preview)}>{t.openAnIssue}</button>}
          {!suggestion && <button type="button" className={styles.tab} onClick={() => void navigator.clipboard.writeText(draft.title + '\n' + draft.body).then(() => { setCopied(true); setMoveFailed(false); }).catch(() => setMoveFailed(true))}>
            {copied ? t.copied : t.copyForAnAgent}
          </button>}
          {earlier && problem.state === 'new' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-working" onClick={() => void move('working')}>{t.workingOnIt}</button>}
          {earlier && problem.state !== 'fixed' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-fixed" onClick={() => void move('fixed')}>{t.markFixed}</button>}
          {(problem.state === 'new' || problem.state === 'working') && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-not-a-problem" onClick={() => void move('not_a_problem')}>{states(ar).not_a_problem}</button>}
          {problem.state !== 'new' && <button type="button" disabled={moving} className={styles.tab} onClick={() => void move('new')}>{t.backToNew}</button>}
        </div>
        {told?.why === 'changed' && <p role="status">{t.theCountsChangedSince}</p>}
        {told?.why === 'unavailable' && <p role="alert">{t.githubDidntAnswerPress}</p>}
        {told?.why === 'busy' && <p role="status">{t.thisIssueIsAlready}</p>}
        {unlinked}
        {preview && problem.state === 'new' && <div className={styles.draft} data-testid="brick-report-preview">
          <span className={styles.note}>{t.thisIsExactlyWhat}</span>
          <strong dir="ltr">{draft.title}</strong>
          <pre dir="ltr">{draft.body}</pre>
          {!byHand ? <div className={styles.btns}>
            <button type="button" disabled={moving} className={`${styles.tab} ${styles.go}`} data-testid="brick-report-create" onClick={() => void create(draft)}>{t.createTheIssue}</button>
            <button type="button" className={styles.tab} onClick={() => togglePreview(false)}>{t.cancel}</button>
          </div> : <>
            <p role="status">{t.couldntCreateItFrom}</p>
            <a href={draft.url} target="_blank" rel="noreferrer">{t.openTheDraftOn}</a>
            <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void move('working'); }}>
              <input type="url" dir="ltr" required value={issue} onChange={(e) => setIssue(e.target.value)} aria-label={t.issueLink} placeholder={t.issueLink} />
              <button disabled={moving} className={styles.tab}>{t.verifyAndLink}</button>
            </form>
          </>}
        </div>}
        {problem.state === 'working' && !earlier && <>
          <p>{suggestion ? t.theSenderIsSent : t.eachReportingOwnerIs}</p>
          <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void move('fixed'); }}>
            <label htmlFor="release">{t.fixRelease}</label>
            <input id="release" dir="ltr" required value={release} placeholder="v0.6.0" onChange={(e) => setRelease(e.target.value)} />
            {suggestion && <>
              <label htmlFor="now-words">{t.finishYouCanNow}</label>
              <input id="now-words" dir="auto" maxLength={120} required={problem.wantsToHear} value={nowWords} placeholder={t.sortFilesByDate} onChange={(e) => setNowWords(e.target.value)} />
              <label htmlFor="try-link">{t.tryItLink}</label>
              <input id="try-link" type="url" pattern="https://.*" dir="ltr" maxLength={300} value={tryLink} onChange={(e) => setTryLink(e.target.value)} />
            </>}
            <button className={styles.tab} disabled={moving}>{t.markFixed}</button>
          </form>
        </>}
        {moveFailed && <p role="alert">{t.couldntCompleteThisAction}</p>}
      </section>
      <section className={styles.block}>
        <strong>{t.eachReportYourTime}</strong>
        {problem.occurrences.map((n,i) => <div key={i} className={styles.meta}>
          <bdi>{hourOf(n.hour, ar)}</bdi>
          <bdi>{n.version ?? '—'}</bdi>
          <span>{n.retried ? t.retried : t.firstTry}</span>
          <code>{n.code ?? '—'}</code>
          {n.eventUrl && <a className={styles.out} href={n.eventUrl} target="_blank" rel="noreferrer">{t.openInSentry} ↗</a>}
        </div>)}
      </section>
    </div>
  );
}
