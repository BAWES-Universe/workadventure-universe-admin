'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { EmptyCard, LoadError, LoadingRows } from '../../../components/ds';
import { reportHeadline, reportSentence } from '@/lib/report-words';
import { isCutOff, personsWork } from '@/lib/report-facts';
import type { ProblemDetail } from '@/lib/brick-reports';
import { hourOf, useArabic, wordsOf } from '../../shared';
import { screenWords } from '../../brick-reports-words';
import { agentText, factLines, replySentence, technicalLines, type Report } from '../../report-lines';
import styles from '../../brick-reports.module.css';

/** The sentence for one report: the problem's own, except that one cut-off reply "wasn't finished". */
const SO_NOT_FINISHED: Record<string, [string, string]> = {
  make_artifact_cut_off: ['The reply reached the longest length allowed, so the page wasn’t finished.', 'بلغ الرد أقصى طول مسموح، فلم تكتمل الصفحة.'],
  change_artifact_cut_off: ['The reply reached the longest length allowed, so the change wasn’t finished.', 'بلغ الرد أقصى طول مسموح، فلم يكتمل التعديل.'],
  make_file_cut_off: ['The reply reached the longest length allowed, so the file wasn’t finished.', 'بلغ الرد أقصى طول مسموح، فلم يكتمل الملف.'],
};

const tokens = (n: number, ar: boolean) => n.toLocaleString(ar ? 'ar-SA' : 'en-GB');

/** One report, opened by the number on its receipt. Product-only, like the problem it belongs to. */
export default function BrickReportByNumberPage() {
  const { number } = useParams<{ number: string }>();
  const replacePage = useReplacePage();
  const [found, setFound] = useState<{ problem: ProblemDetail; report: Report } | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'gone' | 'failed'>('loading');
  const [copy, setCopy] = useState<'no' | 'done' | 'failed'>('no');
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setState('loading');
    setCopy('no');
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/brick-reports/report/${encodeURIComponent(decodeURIComponent(number))}`);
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
      const next = (await response.json()) as { problem: ProblemDetail; report: Report };
      if (mine !== latest.current) return;
      setFound(next);
      setState('ready');
    } catch {
      if (mine === latest.current) setState('failed');
    }
  }, [number, replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const ar = useArabic();
  const t = screenWords(ar);
  const frame = { lang: ar ? 'ar-SA' : 'en-US', dir: ar ? 'rtl' : 'ltr', className: 'grid min-w-0 gap-1' } as const;
  if (state === 'failed') return <div {...frame}><LoadError label={t.brickReports} retry={() => void load()} /></div>;
  if (state === 'gone') return <div {...frame}><EmptyCard kind="bot" title={t.noSuchReport} text="" href="/admin/brick-reports" action={t.brickReports} /></div>;
  if (state === 'loading' || !found) return <LoadingRows label={t.brickReports} rows={3} />;

  const { problem, report } = found;
  // This report's own reason: grouped in, it may not be the problem's
  const code = report.code ?? problem.code;
  const sentence = (code ? SO_NOT_FINISHED[code]?.[ar ? 1 : 0] : undefined) ?? (code ? reportSentence(wordsOf({ ...problem, code }), ar) : '');
  const work = personsWork(report, code, problem.operation, problem.failure);
  const used = replySentence(report, ar);
  const reply = report.reply;
  const whole = reply ? Math.max(reply.used, reply.thinking ?? 0) : 0;
  return (
    <div {...frame} data-testid="brick-report-one">
      <section className={styles.block}>
        <div className={styles.meta}>
          <b><bdi dir="ltr">{report.reference}</bdi></b>
          <span><bdi>{hourOf(report.hour, ar)}</bdi></span>
          <span className={styles.chip} data-tone={problem.stoppedWork ? 'back' : undefined}>{problem.stoppedWork ? t.stoppedWork : t.workContinued}</span>
        </div>
        <h2 className={styles.title}>{code || ar ? reportHeadline(wordsOf({ ...problem, code }), ar) : problem.title}</h2>
        {sentence && <p>{sentence}</p>}
      </section>
      {work && <section className={styles.block}><div className={styles.pair}><span>{t.personsWork}</span><b>{t.work[work]}</b></div></section>}
      {reply && isCutOff(code) && <section className={styles.block}>
        <strong>{t.howTheReplyWasUsed}</strong>
        {reply.thinking ? <>
          <div className={styles.bar} aria-hidden><i style={{ width: (reply.thinking / whole) * 100 + '%' }} /><i style={{ width: (1 - reply.thinking / whole) * 100 + '%' }} /></div>
          <div className={styles.key}><span><i />{t.thinking} {tokens(reply.thinking, ar)}</span><span><i />{t.writing} {tokens(whole - reply.thinking, ar)}</span></div>
        </> : null}
        {used && <p className={styles.note}>{used}</p>}
      </section>}
      <section className={styles.block}>
        <dl className={styles.why}>{factLines(problem, report, ar).map(([label, value]) => <React.Fragment key={label}><dt>{label}</dt><dd><bdi>{value}</bdi></dd></React.Fragment>)}</dl>
      </section>
      <Link href={`/admin/brick-reports/${problem.id}`} className={styles.go2} data-testid="brick-report-same-problem">
        <span><b>{t.sameProblem}</b><small>{t.reportsFromBricks(problem.times, problem.bricks)}</small></span>
        <ChevronRight aria-hidden className="h-4 w-4 rtl:rotate-180" />
      </Link>
      <details className={styles.block} data-testid="brick-report-technical">
        <summary className={styles.go3}>
          <span><b>{t.technicalDetails}</b><small>{t.technicalSummary}</small></span>
          <ChevronDown aria-hidden className="h-4 w-4" />
        </summary>
        <dl className={styles.why}>{technicalLines(problem, report, ar).map(([label, value]) => <React.Fragment key={label}><dt>{label}</dt><dd><bdi>{value}</bdi></dd></React.Fragment>)}</dl>
        {report.eventUrl && <a href={report.eventUrl} target="_blank" rel="noreferrer">{t.openInSentry} ↗</a>}
      </details>
      <div className={styles.btns}>
        <button type="button" className={styles.tab} onClick={() => void navigator.clipboard.writeText(agentText(problem, [report])).then(() => setCopy('done')).catch(() => setCopy('failed'))}>
          {copy === 'done' ? t.copied : t.copyForAnAgent}
        </button>
      </div>
      {copy === 'failed' && <p role="alert">{t.couldntCompleteThisAction}</p>}
    </div>
  );
}
