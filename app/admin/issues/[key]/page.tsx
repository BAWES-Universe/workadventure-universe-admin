'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { EmptyCard, LoadError, LoadingRows } from '../../components/ds';
import { useArabic } from '../../brick-reports/CaseSummary';
import { issueCounts, issueWords, peopleCountAr } from '@/lib/issue-words';
import { REPORT_REPO } from '@/lib/report-codes';
import { leavesByItself, type IssueDetail, type IssueState } from '@/lib/issue-types';
import { Pills, atWords, lastWords } from '../IssueCard';
import shared from '../../brick-reports/brick-reports.module.css';
import styles from '../issues.module.css';

const FIX: Record<NonNullable<IssueDetail['fix']>['kind'], [string, string]> = {
  limit: ['Change this limit', 'تغيير هذا الحد'],
  ai: ['Open Universe AI', 'فتح Universe AI'],
  safety: ['Open the Safety page', 'فتح صفحة الأمان'],
  server: ['Open the Server page', 'فتح صفحة الخادم'],
  decisions: ['Open Decision models', 'فتح نماذج القرار'],
};
const LABELS: Record<string, [string, string]> = {
  reminder: ['Reminder', 'تذكير'],
  schedule: ['Briefing', 'إيجاز'],
  watch: ['Watch', 'مراقبة'],
  goal: ['Goal', 'هدف'],
  open: ['Not handled yet', 'لم يُعالج بعد'],
  dismissed: ['Dismissed', 'تم تجاهله'],
  banned: ['Banned', 'تم الحظر'],
  Speech: ['Speech', 'الصوت'],
  'discover-check': ['Page', 'الصفحة'],
  'picture-check': ['Pictures', 'الصور'],
};

const money = (micros: number) => `$${(micros / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

export default function IssuePage() {
  const key = decodeURIComponent(useParams<{ key: string }>().key);
  const replacePage = useReplacePage();
  const [issue, setIssue] = useState<IssueDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'gone' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [asked, setAsked] = useState(false);
  const [told, setTold] = useState<'changed' | 'unavailable' | 'busy' | 'by_hand' | 'failed' | null>(null);
  // An issue that was opened but could not be linked here
  const [opened, setOpened] = useState<string | null>(null);
  const latest = useRef(0);
  const ar = useArabic();
  const say = (en: string, arabic: string) => (ar ? arabic : en);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setState((now) => (now === 'ready' ? now : 'loading'));
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/issues/${encodeURIComponent(key)}`);
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) return replacePage('/admin');
      if (response.status === 404) return setState('gone');
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as IssueDetail;
      if (mine !== latest.current) return;
      setIssue(next);
      setState('ready');
    } catch {
      if (mine === latest.current) setState('failed');
    }
  }, [key, replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const send = async (path: string, method: 'PATCH' | 'POST', body: object) => {
    if (busy) return;
    setBusy(true);
    setTold(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/issues/${encodeURIComponent(key)}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) {
        const answer = (await response.json().catch(() => ({}))) as { error?: string; issue?: string };
        if (answer.issue) setOpened(answer.issue);
        if (answer.error === 'no_github') return setTold('by_hand');
        if (answer.error === 'changed' || answer.error === 'unavailable' || answer.error === 'busy') setTold(answer.error);
        else if (!answer.issue) setTold('failed');
        return await load();
      }
      setPreview(false);
      await load();
    } catch {
      setTold(method === 'POST' ? 'unavailable' : 'failed');
    } finally {
      setBusy(false);
    }
  };
  const resume = async () => {
    if (busy) return;
    setBusy(true);
    setTold(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/workbench/resume', { method: 'POST' });
      if (!response.ok) return setTold('failed');
      replacePage('/admin/issues');
    } catch {
      setTold('failed');
    } finally {
      setBusy(false);
    }
  };
  const move = (to: IssueState) => void send('', 'PATCH', { state: to, seenAt: issue?.lastAt });

  const title = say('Issues', 'المشكلات');
  if (state === 'failed') return <LoadError label={title} retry={() => void load()} />;
  if (state === 'gone') return <EmptyCard kind="bot" title={say('Nothing left here', 'لم يبق شيء هنا')} text="" href="/admin/issues" action={title} />;
  if (state === 'loading' || !issue) return <LoadingRows label={title} rows={3} />;

  const words = issueWords(issue);
  const draft = issue.draft;
  // A stop that is still on has no people or list of times, and leaves the page on its own. A stopped model has no list either
  const stop = leavesByItself(issue);
  const noLists = stop || issue.code.startsWith('model_stopped');
  const handledElsewhere = issue.source === 'player' || stop;
  const resets = issue.meter ? new Date(issue.meter.resetsAt).toLocaleDateString(ar ? 'ar-SA-u-ca-gregory' : 'en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }) : '';
  return (
    <div lang={ar ? 'ar-SA' : 'en-US'} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-1" data-testid="issue-page">
      <Pills issue={issue} ar={ar} />
      <h1 className={shared.title}>{ar ? words.titleAr : words.title}</h1>

      <section className={shared.block} data-testid="issue-why">
        <h2 className={styles.heading}>{say('Why', 'السبب')}</h2>
        <p dir="auto">{ar ? words.causeAr : words.cause}</p>
        {issue.meter && (
          <>
            <div className={styles.bar} role="img" aria-label={`${money(issue.meter.usedMicros)} / ${money(issue.meter.limitMicros)}`}>
              <i style={{ width: `${Math.min(100, issue.meter.limitMicros ? (issue.meter.usedMicros / issue.meter.limitMicros) * 100 : 100)}%` }} />
            </div>
            <p className={shared.note}>
              <bdi>{money(issue.meter.usedMicros)} {say('of', 'من')} {money(issue.meter.limitMicros)}</bdi> · {say('starts again', 'يبدأ من جديد')} {resets}
            </p>
          </>
        )}
        {issue.backup && (
          <p className={shared.note}>
            {issue.backup.goodAt ? (
              <>
                {say('Last good backup', 'آخر نسخة سليمة')} <bdi>{atWords(issue.backup.goodAt, ar)}</bdi>
              </>
            ) : (
              say('No good backup yet.', 'لا توجد نسخة سليمة بعد.')
            )}
          </p>
        )}
        {stop && issue.source === 'pages' && <p className={shared.note}>{issueCounts(issue, ar)}</p>}
        {issue.models.length > 0 && <p className={shared.note}>{say('Model', 'النموذج')}: <bdi dir="ltr">{issue.models.join(', ')}</bdi></p>}
        {issue.fix && (
          <div className={shared.btns}>
            <Link href={issue.fix.href} className={`${shared.tab} ${shared.go} ${styles.action}`} data-testid="issue-fix">{FIX[issue.fix.kind][ar ? 1 : 0]}</Link>
          </div>
        )}
        {issue.resume && (
          <>
            <p className={shared.note}>
              {say('Stopped since', 'متوقفة منذ')} <bdi>{atWords(issue.lastAt, ar)}</bdi>
            </p>
            <div className={shared.btns}>
              {asked ? (
                <>
                  <button type="button" disabled={busy} className={`${shared.tab} ${shared.go}`} data-testid="issue-resume-yes" onClick={() => void resume()}>{say('Yes, turn them on', 'نعم، أعد تشغيلها')}</button>
                  <button type="button" className={shared.tab} onClick={() => setAsked(false)}>{say('Cancel', 'إلغاء')}</button>
                </>
              ) : (
                <button type="button" className={`${shared.tab} ${shared.go}`} data-testid="issue-resume" onClick={() => setAsked(true)}>{say('Turn code jobs back on', 'إعادة تشغيل مهام البرمجة')}</button>
              )}
            </div>
            {told === 'failed' && <p role="alert">{say('Couldn’t complete this action. Try again.', 'تعذر إتمام العملية. حاول مجددًا.')}</p>}
          </>
        )}
      </section>

      {!noLists && <>
      <section className={shared.block} data-testid="issue-who">
        <h2 className={styles.heading}>{say('Who', 'من')}</h2>
        {issue.who.length > 0 ? (
          issue.who.map((one, index) => (
            <p key={index} className={styles.line}>
              <span dir="auto">{one.name}</span>
              <span>{one.times} {say(one.times === 1 ? 'time' : 'times', 'مرة')}{one.brick ? <> · <bdi>{one.brick}</bdi></> : null}</span>
            </p>
          ))
        ) : (
          <p className={shared.note}>
            {[
              issue.people ? say(issue.people === 1 ? '1 person' : `${issue.people} people`, peopleCountAr(issue.people)) : null,
              issue.bricks ? say(issue.bricks === 1 ? '1 Brick' : `${issue.bricks} Bricks`, `${issue.bricks} Bricks`) : null,
            ].filter(Boolean).join(' · ') || say('Not recorded', 'غير مسجل')}
            {'. '}
            {say('Names are not shown here.', 'لا تُعرض الأسماء هنا.')}
          </p>
        )}
      </section>

      <section className={shared.block} data-testid="issue-each">
        <h2 className={styles.heading}>{say('Each time', 'كل مرة')}</h2>
        {issue.each.map((one, index) => (
          <p key={index} className={styles.line}>
            <span><bdi>{atWords(one.at, ar)}</bdi></span>
            <span>{one.label ? <bdi>{LABELS[one.label]?.[ar ? 1 : 0] ?? one.label}</bdi> : null}{one.times > 1 ? ` · ${one.times} ${say('times that day', 'مرات في ذلك اليوم')}` : ''}</span>
          </p>
        ))}
        {issue.times > issue.each.reduce((sum, one) => sum + one.times, 0) && <p className={shared.note}>{say('The most recent are shown.', 'تظهر الأحدث فقط.')}</p>}
        <p className={styles.code}>{say('Code', 'الرمز')} <code dir="ltr">{issue.code}</code> · {say('last', 'آخر مرة')} {lastWords(issue.lastAt, ar)}</p>
      </section>
      </>}

      {!handledElsewhere && (
        <section className={shared.block}>
          <div className={shared.btns}>
            {issue.state === 'new' && draft && <button type="button" className={shared.tab} aria-expanded={preview} data-testid="issue-open" onClick={() => { setPreview(!preview); setTold(null); }}>{say('Open an issue', 'فتح مهمة')}</button>}
            {issue.issue && <a className={`${shared.tab} ${styles.action}`} href={issue.issue} target="_blank" rel="noreferrer">{say('See the issue', 'عرض المهمة')}</a>}
            {issue.state === 'new' && <button type="button" disabled={busy} className={shared.tab} data-testid="issue-working" onClick={() => move('working')}>{say('Working on it', 'قيد العمل')}</button>}
            {(issue.state === 'new' || issue.state === 'working') && <button type="button" disabled={busy} className={shared.tab} data-testid="issue-fixed" onClick={() => move('fixed')}>{say('Mark fixed', 'تم الإصلاح')}</button>}
            {(issue.state === 'new' || issue.state === 'working') && <button type="button" disabled={busy} className={shared.tab} data-testid="issue-not-a-problem" onClick={() => move('not_a_problem')}>{say('Not a problem', 'ليست مشكلة')}</button>}
            {issue.state !== 'new' && <button type="button" disabled={busy} className={shared.tab} data-testid="issue-new" onClick={() => move('new')}>{say('Back to New', 'إعادة إلى جديد')}</button>}
          </div>
          {preview && issue.state === 'new' && draft && (
            <div className={shared.draft} data-testid="issue-preview">
              <span className={shared.note}>{say('This is exactly what gets posted on GitHub. Codes and counts only.', 'هذا ما سيُنشر على GitHub بالضبط: رموز وأعداد فقط.')}</span>
              <strong dir="ltr">{draft.title}</strong>
              <pre dir="ltr">{draft.body}</pre>
              {told === 'by_hand' ? (
                <>
                  <p role="status">{say('Couldn’t create it from here. Open it on GitHub instead.', 'تعذر إنشاؤها من هنا. افتحها على GitHub.')}</p>
                  <a href={`https://github.com/${REPORT_REPO}/issues/new?${new URLSearchParams(draft)}`} target="_blank" rel="noreferrer">{say('Open the draft on GitHub', 'فتح المسودة على GitHub')}</a>
                </>
              ) : (
                <div className={shared.btns}>
                  <button type="button" disabled={busy} className={`${shared.tab} ${shared.go}`} data-testid="issue-create" onClick={() => void send('/issue', 'POST', draft)}>{say('Create the issue', 'إنشاء المهمة')}</button>
                  <button type="button" className={shared.tab} onClick={() => setPreview(false)}>{say('Cancel', 'إلغاء')}</button>
                </div>
              )}
            </div>
          )}
          {opened && <p role="alert">{say('The issue was opened but isn’t linked here: ', 'أُنشئت المهمة لكنها غير مربوطة هنا: ')}<a href={opened} target="_blank" rel="noreferrer">{say('Open the issue', 'فتح المهمة')}</a></p>}
          {told === 'changed' && <p role="status">{say('The counts changed since you opened the draft. Check it, then press Create again.', 'تغيرت الأعداد منذ فتحت المسودة. راجعها ثم اضغط إنشاء مرة أخرى.')}</p>}
          {told === 'unavailable' && <p role="alert">{say('GitHub didn’t answer. Press Create again: it won’t open a second one.', 'لم يرد GitHub. اضغط إنشاء مرة أخرى: لن تُفتح مهمة ثانية.')}</p>}
          {told === 'busy' && <p role="status">{say('The issue is already being created. Wait a moment, then try again.', 'المهمة قيد الإنشاء بالفعل. انتظر قليلًا ثم أعد المحاولة.')}</p>}
          {told === 'failed' && <p role="alert">{say('Couldn’t complete this action. Try again.', 'تعذر إتمام العملية. حاول مجددًا.')}</p>}
        </section>
      )}
    </div>
  );
}
