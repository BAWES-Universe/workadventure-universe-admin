'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { issuePreview } from '@/lib/report-codes';
import { reportHeadline, reportSentence } from '@/lib/report-words';
import { compareReports } from '@/lib/report-facts';
import { day, hourOf, useArabic, wordsOf } from '../CaseSummary';
import { agentText, differingLine, modelOf, sharedLine } from '../report-lines';
import { countOf, figure, screenWords, states } from '../brick-reports-words';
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
        body: JSON.stringify({ state: to, ...(problem?.code === null ? {} : to === 'working' ? { issue } : to === 'fixed' ? { release, ...(problem?.stateAt ? { since: problem.stateAt } : {}) } : {}) }),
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
  const earlier = problem.code === null;
  const sentence = problem.code ? reportSentence(wordsOf(problem), ar) : '';
  const { share, differ } = compareReports(problem.occurrences, problem.code);
  return (
    <div lang={ar ? 'ar-SA' : 'en-US'} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-1" data-testid="brick-report-page">
      <Link href="/admin/brick-reports" className={styles.back}><ChevronLeft aria-hidden className="h-4 w-4 rtl:rotate-180" />{t.brickReports}</Link>
      <section className={styles.block}>
        <div className={styles.meta}>
          <b>{states(ar)[problem.state]}</b>
          <span>{t.firstSeen} <bdi>{day(problem.firstSeenAt, ar)}</bdi>{problem.firstVersion && <>{ar ? '، ' : ', '}<bdi dir="ltr">{problem.firstVersion}</bdi></>}</span>
          <span className={styles.chip} data-tone={problem.stoppedWork ? 'back' : undefined}>{problem.stoppedWork ? t.stoppedWork : t.workContinued}</span>
          {earlier && <span className={styles.chip}>{t.earlierReport}</span>}
          {problem.cameBack && <span>{t.cameBack}</span>}
          {problem.rising && <span>{t.rising}</span>}
          {problem.issue && <a href={problem.issue} target="_blank" rel="noreferrer">{t.linkedIssue}</a>}
        </div>
        <h2 className={styles.title}>{problem.code || ar ? reportHeadline(wordsOf(problem), ar) : problem.title}</h2>
        {sentence && <p>{sentence}</p>}
        <div className={styles.meta}>
          <b>{countOf.reports(problem.times, ar)}</b>
          <span><bdi>{countOf.bricks(problem.bricks, ar)}</bdi> · <bdi>{countOf.people(problem.people, ar)}</bdi></span>
          <span>{t.retried} {figure(problem.retried, ar)}</span>
          <span>{t.lastSeen} <bdi>{day(problem.lastSeenAt, ar)}</bdi></span>
        </div>
        {problem.state === 'fixed' && !earlier && <p><bdi>{problem.release}</bdi> · {problem.live ? t.fixLive : t.waitingForLiveVerification}</p>}
      </section>
      {share.length > 0 && <section className={styles.block} data-testid="brick-report-share">
        <strong>{t.whatTheyShare}</strong>
        <div className={styles.share}>
          {share.map((one) => {
            const [label, count] = sharedLine(one, ar);
            return <React.Fragment key={one.key}><span>{label}</span><em>{count}</em><div className={styles.bar} aria-hidden><i style={{ width: (one.n / one.known) * 100 + '%' }} /></div></React.Fragment>;
          })}
        </div>
      </section>}
      {differ.length > 0 && <section className={styles.block} data-testid="brick-report-differ">
        <strong>{t.whereTheyDiffer}</strong>
        <dl className={styles.why}>
          {differ.map((one) => {
            const [label, values] = differingLine(one, ar);
            return <React.Fragment key={one.key}><dt>{label}</dt><dd><bdi>{values}</bdi></dd></React.Fragment>;
          })}
        </dl>
      </section>}
      <section className={styles.block}>
        <div className={styles.btns}>
          {problem.state === 'new' && !earlier && <button type="button" className={`${styles.tab} ${styles.go}`} data-testid="brick-report-preview-trigger" aria-expanded={preview} onClick={() => togglePreview(!preview)}>{t.openAnIssue}</button>}
          <button type="button" className={styles.tab} onClick={() => void navigator.clipboard.writeText(agentText(problem, problem.occurrences.slice(0, 20))).then(() => { setCopied(true); setMoveFailed(false); }).catch(() => setMoveFailed(true))}>
            {copied ? t.copied : t.copyForAnAgent}
          </button>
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
          <p>{t.eachReportingOwnerIs}</p>
          <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void move('fixed'); }}>
            <label htmlFor="release">{t.fixRelease}</label>
            <input id="release" dir="ltr" required value={release} placeholder="v0.6.0" onChange={(e) => setRelease(e.target.value)} />
            <button className={styles.tab} disabled={moving}>{t.markFixed}</button>
          </form>
        </>}
        {moveFailed && <p role="alert">{t.couldntCompleteThisAction}</p>}
      </section>
      <section className={styles.block}>
        <strong>{t.eachReportYourTime}</strong>
        <div>
          {problem.occurrences.map((n) => <Link key={n.reference} href={`/admin/brick-reports/report/${n.reference}`} className={styles.rr} data-testid="brick-report-row">
            <span><bdi dir="ltr">{n.reference}</bdi><small><bdi>{hourOf(n.hour, ar)}</bdi>{modelOf(n, ar) && <> · <bdi>{modelOf(n, ar)}</bdi></>}</small></span>
            <ChevronRight aria-hidden className="h-4 w-4 rtl:rotate-180" />
          </Link>)}
        </div>
      </section>
    </div>
  );
}
