'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { issuePreview, onlyFailed } from '@/lib/report-codes';
import { reportSentence, areaName } from '@/lib/report-words';
import { compareReports } from '@/lib/report-facts';
import { publicIssueAllowed } from '@/lib/report-level';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { EmptyCard, LoadError, LoadingRows } from '../components/ds';
import type { ProblemDetail } from './brick-reports-types';
import { factWords, kindWords, levelWords, screenWords, states } from './brick-reports-words';
import { day, hourOf, useArabic, wordsOf } from './shared';
import { agentText, differingLine, modelOf, sharedLine } from './report-lines';
import { LevelBars } from './Level';
import { useInbox } from './list-data';
import { closedAs, dayOrToday, headlineOf, releaseOf, who } from './row-words';
import { Bits } from './ReportList';
import { CloseSheet, FixedSheet, LevelSheet, SameAsSheet } from './sheets';
import { moveProblem, type Change } from './moves';
import styles from './brick-reports.module.css';

type Open = 'close' | 'fixed' | 'same' | 'level' | null;

/** Why the problem has its level, in the lines of the card. */
export function levelLines(problem: ProblemDetail, ar: boolean): string[] {
  const t = screenWords(ar);
  const byRules = problem.levelByHand && problem.rulesLevel ? t.byTheRules(levelWords(ar)[problem.rulesLevel]) : null;
  if (problem.why === 'fact') return [...problem.facts.map((fact) => factWords(ar)[fact].line), byRules ?? t.whyFact];
  const counted = [
    ...(problem.stoppedReports > 0 ? [t.stoppedIn(problem.stoppedReports, problem.times), t.stoppedWeek(problem.stoppedPeople)] : []),
    ...(problem.slowedPeople > 0 && (problem.why === 'slowed' || problem.why === 'low') ? [t.slowedWeek(problem.slowedPeople)] : []),
  ];
  const why = { three: t.whyThree, back: t.whyBack, stopped: t.whyStopped, slowed: t.whySlowed, low: t.whyLow, idea: '' }[problem.why];
  return [...counted, byRules ?? why].filter(Boolean);
}

/**
 * One problem (pictures "Decide, and close it" and "What happens next"): what it is, how urgent and why, what to do, and what its
 * reports share. `onChanged` reads the list beside it again; `onGrouped` follows it into the problem it was moved to.
 */
/** An issue that was opened but could not be linked, carried to the problem the view follows into, by that problem's id. */
const unlinkedIssues = new Map<string, string>();

export function ProblemView({ id, undone = 0, onChanged, onGrouped }: { id: string; undone?: number; onChanged?: () => void; onGrouped?: (into: string) => void }) {
  const replacePage = useReplacePage();
  const [problem, setProblem] = useState<ProblemDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'gone' | 'failed'>('loading');
  const [moving, setMoving] = useState(false);
  const [moveFailed, setMoveFailed] = useState(false);
  const [sheet, setSheet] = useState<Open>(null);
  const latest = useRef(0);
  // An answer that arrives after the operator chose another problem must not move them off it
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const others = useInbox(sheet === 'same');
  const unlinkedIssue = useRef<string | null>(unlinkedIssues.get(id) ?? null);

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
      // It was moved into another problem: what is shown, and pressed, is that one
      if (next.id && next.id !== id && mounted.current) {
        if (unlinkedIssue.current) unlinkedIssues.set(next.id, unlinkedIssue.current);
        onGrouped?.(next.id);
      }
    } catch {
      if (mine === latest.current) setState('failed');
    }
  }, [id, replacePage, onGrouped]);

  // Read again after an Undo in the list beside it, which can give this problem back what it held
  useEffect(() => {
    void load();
  }, [load, undone]);

  const ar = useArabic();
  const t = screenWords(ar);
  const [preview, setPreview] = useState(false);
  const [issue, setIssue] = useState('');
  const [copied, setCopied] = useState(false);
  // Their GitHub connection couldn't open it: offer the draft on GitHub and the link box instead
  const [byHand, setByHand] = useState(false);
  // What Create found out: the counts moved, GitHub didn't answer, or it opened an issue the report could no longer take
  const [told, setTold] = useState<{ why: 'changed' | 'unavailable' | 'busy' } | { why: 'unlinked'; issue: string } | null>(() => {
    const issue = unlinkedIssues.get(id);
    return issue ? { why: 'unlinked', issue } : null;
  });
  // It stays until the operator leaves the problem
  useEffect(() => () => void unlinkedIssues.delete(id), [id]);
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
        else if (answer.issue) {
          unlinkedIssue.current = answer.issue;
          setTold({ why: 'unlinked', issue: answer.issue });
        }
        else setMoveFailed(true);
        return await load();
      }
      setPreview(false);
      await load();
      onChanged?.();
    } catch {
      // The answer never came: pressing Create again finds what was opened, if anything was
      setTold({ why: 'unavailable' });
    } finally {
      setMoving(false);
    }
  };
  const act = async (change: Change) => {
    if (moving) return;
    setMoving(true);
    setMoveFailed(false);
    const answer = await moveProblem(id, change);
    // Refused because it moved on (another operator, or its reports were taken back): show it as it is now, to look at again
    if (answer !== 'failed') await load();
    if (answer === 'done') {
      setPreview(false);
      setSheet(null);
      onChanged?.();
    } else {
      setSheet(null);
      setMoveFailed(true);
    }
    setMoving(false);
  };

  const title = t.brickReports;
  const frame = { lang: ar ? 'ar-SA' : 'en-US', dir: ar ? 'rtl' : 'ltr' } as const;
  // The issue is public whatever became of the report: its address stays on screen until the operator leaves, so it can be closed
  const unlinked = told?.why === 'unlinked' && <p role="alert">{t.theIssueWasOpened}<a href={told.issue} target="_blank" rel="noreferrer">{t.openTheIssue}</a></p>;
  if (state === 'failed' || state === 'gone') return (
    <div {...frame} className="grid min-w-0 gap-1">
      {unlinked}
      {state === 'failed' ? <LoadError label={title} retry={() => void load()} /> : <EmptyCard kind="bot" title={t.reportsWithdrawn} text="" href="/admin/brick-reports" action={title} />}
    </div>
  );
  if (state === 'loading' || !problem) return <LoadingRows label={title} rows={3} />;
  const draft = issuePreview(problem);
  // An earlier report (no code) moves as it always did: Start work and close, with no issue
  const earlier = problem.code === null;
  const sentence = problem.code ? reportSentence(wordsOf(problem), ar) : '';
  const { share, differ } = compareReports(problem.occurrences, problem.code);
  const open = problem.state === 'new' || problem.state === 'working';
  const stillOpen = problem.tab !== 'closed';
  const closedBy = who(problem.closedBy, ar);
  const release = releaseOf(problem, ar);
  const suggestion = open ? problem.suggestion : null;
  return (
    <div {...frame} className={styles.detail} data-testid="brick-report-page">
      <section className={styles.block}>
        <div className={styles.meta}>
          <b>{states(ar)[problem.state]}</b>
          <span>{areaName(problem.area, ar)} · {kindWords(ar)[problem.kind]}</span>
          <span className={styles.chip} data-tone={problem.stoppedWork ? 'back' : undefined}>{problem.stoppedWork ? t.stoppedWork : t.workContinued}</span>
          {earlier && <span className={styles.chip}>{t.earlierReport}</span>}
          {problem.cameBack && <span className={styles.alert}>{t.problemReturned}</span>}
          {problem.rising && <span className={styles.rising}>{t.rising}</span>}
          {problem.issue && <a href={problem.issue} target="_blank" rel="noreferrer">{t.linkedIssue}</a>}
        </div>
        <h2 className={styles.title}>{headlineOf(problem, ar)}</h2>
        {sentence && <p>{sentence}</p>}
        <div className={styles.meta}>
          <b>{t.reportsCount(problem.times)}</b>
          <span>{t.firstSeen} <bdi>{dayOrToday(problem.firstSeenAt, ar)}</bdi></span>
          <span>{t.lastSeen} <bdi>{dayOrToday(problem.lastSeenAt, ar)}</bdi></span>
        </div>
        {problem.state === 'fixed' && stillOpen && release && <p data-testid="brick-report-waiting"><Bits bits={[{ text: t.fixReady, tone: 'good' }, { text: t.waitingFor(release) }, { text: t.toldWhenLive }]} /></p>}
        {!stillOpen && <p data-testid="brick-report-closed"><Bits bits={[closedAs(problem, ar), ...(problem.state === 'quiet' ? [{ text: t.closedByItself }] : closedBy ? [{ text: closedBy }] : []), ...(problem.closedAt ? [{ text: day(problem.closedAt, ar) }] : [])]} /></p>}
        {problem.done && <p className={styles.note}>{t.whatWasDone}: <bdi>{problem.done}</bdi></p>}
      </section>
      <div className={styles.btns}>
        {problem.state === 'new' && !earlier && publicIssueAllowed(problem.facts) && <button type="button" className={`${styles.tab} ${styles.go}`} data-testid="brick-report-preview-trigger" aria-expanded={preview} onClick={() => togglePreview(!preview)}>{t.openAnIssue}</button>}
        {open && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-close" onClick={() => setSheet('close')}>{t.close}</button>}
        {problem.state === 'new' && earlier && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-earlier-working" onClick={() => void act({ state: 'working' })}>{t.workingOnIt}</button>}
        {problem.state !== 'new' && <button type="button" disabled={moving} className={styles.tab} data-testid="brick-report-reopen" onClick={() => void act({ state: 'new' })}>{problem.state === 'working' ? t.backToNew : t.openAgain}</button>}
        <button type="button" className={styles.tab} onClick={() => void navigator.clipboard.writeText(agentText(problem, problem.occurrences.slice(0, 20))).then(() => { setCopied(true); setMoveFailed(false); }).catch(() => setMoveFailed(true))}>
          {copied ? t.copied : t.copyForAnAgent}
        </button>
      </div>
      {told?.why === 'changed' && <p role="status">{t.theCountsChangedSince}</p>}
      {told?.why === 'unavailable' && <p role="alert">{t.githubDidntAnswerPress}</p>}
      {told?.why === 'busy' && <p role="status">{t.thisIssueIsAlready}</p>}
      {unlinked}
      {moveFailed && <p role="alert">{t.couldntCompleteThisAction}</p>}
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
          <form className={styles.editor} onSubmit={(e) => { e.preventDefault(); void act({ state: 'working', issue }); }}>
            <input type="url" dir="ltr" required value={issue} onChange={(e) => setIssue(e.target.value)} aria-label={t.issueLink} placeholder={t.issueLink} />
            <button disabled={moving} className={styles.tab}>{t.verifyAndLink}</button>
          </form>
        </>}
      </div>}
      <div className={styles.cols}>
        <div>
          {stillOpen && problem.level && <section className={styles.block} data-testid="brick-report-level">
            <div className={styles.pair}>
              <span className={styles.level}><LevelBars level={problem.level} /><b>{levelWords(ar)[problem.level]}{problem.levelByHand && <>{ar ? '، ' : ', '}{t.setBy_(problem.levelBy && !problem.levelBy.you ? problem.levelBy.name : null)}</>}</b></span>
              <button type="button" className={styles.tab} onClick={() => setSheet('level')} data-testid="brick-report-change-level">{t.change}</button>
            </div>
            {levelLines(problem, ar).map((line) => <p key={line} className={styles.because}>{line}</p>)}
            {problem.levelByHand && <div className={styles.btns}><button type="button" disabled={moving} className={styles.tab} onClick={() => void act({ level: null })} data-testid="brick-report-automatic">{t.backToAutomatic}</button></div>}
          </section>}
          {suggestion && <section className={`${styles.block} ${styles.same}`} data-testid="brick-report-suggestion">
            <strong>{t.sameLooks}</strong>
            <p><Link href={`/admin/brick-reports/${suggestion.id}`}>{headlineOf(suggestion, ar)}</Link> · {t.reportsCount(suggestion.times)}. {onlyFailed(suggestion) ? t.sameThatOne : t.sameThisOne}</p>
            <div className={styles.btns}>
              <button type="button" disabled={moving} className={styles.tab} onClick={() => void act({ pair: suggestion.id, same: true })} data-testid="brick-report-group">{t.groupThem}</button>
              <button type="button" disabled={moving} className={styles.tab} onClick={() => void act({ pair: suggestion.id, same: false })} data-testid="brick-report-not-same">{t.notTheSame}</button>
            </div>
          </section>}
        </div>
        <div>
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
        </div>
      </div>
      <section className={styles.block}>
        <strong>{t.eachReportYourTime}</strong>
        <div>
          {problem.occurrences.map((n) => <Link key={n.reference} href={`/admin/brick-reports/report/${n.reference}`} className={styles.rr} data-testid="brick-report-row">
            <span><bdi dir="ltr">{n.reference}</bdi><small><bdi>{hourOf(n.hour, ar)}</bdi>{modelOf(n, ar) && <> · <bdi>{modelOf(n, ar)}</bdi></>}</small></span>
            <ChevronRight aria-hidden className="h-4 w-4 rtl:rotate-180" />
          </Link>)}
        </div>
      </section>
      <CloseSheet
        open={sheet === 'close'}
        onOpenChange={(on) => setSheet(on ? 'close' : null)}
        ar={ar}
        busy={moving}
        choose={(way) => (way === 'fixed' ? setSheet('fixed') : way === 'same_as' ? setSheet('same') : void act({ state: way }))}
      />
      <FixedSheet
        open={sheet === 'fixed'}
        onOpenChange={(on) => setSheet(on ? 'fixed' : null)}
        ar={ar}
        busy={moving}
        versions={problem.versions}
        earlier={earlier}
        fix={(change) => void act({ ...change, ...(problem.stateAt ? { since: problem.stateAt } : {}) })}
      />
      <SameAsSheet open={sheet === 'same'} onOpenChange={(on) => setSheet(on ? 'same' : null)} ar={ar} busy={moving} rows={others.inbox?.problems ?? null} failed={others.failed} retry={() => void others.reload()} self={problem.id} choose={(other) => void act({ state: 'same_as', other })} />
      <LevelSheet open={sheet === 'level'} onOpenChange={(on) => setSheet(on ? 'level' : null)} ar={ar} busy={moving} current={problem.level} byHand={problem.levelByHand} choose={(level) => void act({ level })} />
    </div>
  );
}
