'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { PageHeader } from '@/app/admin/components/ds';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { authenticatedFetch } from '@/lib/client-auth';
import type { removedByUniverse } from '@/lib/library-platform-removals';
import type { openPlatformReports } from '@/lib/library-platform-reports';

type Stored = Awaited<ReturnType<typeof openPlatformReports>>;
type Row = Omit<Stored['reports'][number], 'createdAt'> & { createdAt: string };
type Removed = Omit<Awaited<ReturnType<typeof removedByUniverse>>['removed'][number], 'removedAt'> & { removedAt: string };
type Next = { number: number; createdAt: string };
type Queue = { reports: Row[]; next: Next | null; removed: Removed[]; removedNext: number | null };
type Change = { method: 'PATCH' | 'POST' | 'DELETE'; body: Record<string, unknown> };
type Input = { before?: Next; moreRemoved?: number; change?: Change };
// The same limit as the server's REASON_MAX
const REASON_MAX = 500;
const url = '/api/admin/library-reports';
const card = 'grid min-w-0 gap-2 rounded-xl border bg-card p-4 text-sm [overflow-wrap:anywhere] ph-no-capture';
const listen = (fn: () => void) => {
  window.addEventListener('languagechange', fn);
  return () => window.removeEventListener('languagechange', fn);
};

const libraryReportWords = {
  en: {
    title: 'Library reports', loading: 'Loading', empty: 'No reports waiting', failed: 'Couldn’t load the reports.', retry: 'Try again',
    universe: 'Universe', addedBy: 'Added by', reporter: 'Reported by', now: 'Now called', removed: 'Removed from the Library', deleted: 'Deleted',
    close: 'Close', more: 'More reports', remove: 'Remove the copy', reason: 'Reason',
    told: 'The universe’s admins and the person who added it see this. They don’t see who reported it.', cancel: 'Cancel',
    removedTitle: 'Removed by Universe', universeRemoved: 'Removed by Universe', putBack: 'Put back', moreRemoved: 'More removed copies',
    changeFailed: 'That didn’t work. Try again.',
    unread: 'Removed. Some of it couldn’t be read, so the same page could be added again.',
  },
  ar: {
    title: 'بلاغات المكتبة', loading: 'جارٍ التحميل', empty: 'لا بلاغات في الانتظار', failed: 'تعذّر تحميل البلاغات.', retry: 'حاول مرة أخرى',
    universe: 'الكون', addedBy: 'أضافها', reporter: 'أبلغ عنها', now: 'اسمها الآن', removed: 'أُزيلت من المكتبة', deleted: 'حُذفت',
    close: 'إغلاق', more: 'المزيد من البلاغات', remove: 'إزالة النسخة', reason: 'السبب',
    told: 'يرى هذا مديرو الكون ومن أضاف النسخة. ولا يرون من أبلغ عنها.', cancel: 'إلغاء',
    removedTitle: 'أزالتها Universe', universeRemoved: 'أزالتها Universe', putBack: 'إعادة', moreRemoved: 'المزيد من النسخ المُزالة',
    changeFailed: 'لم ينجح ذلك. حاول مرة أخرى.',
    unread: 'تمت الإزالة. تعذّرت قراءة جزء منها، لذا يمكن إضافة الصفحة نفسها مرة أخرى.',
  },
};

export default function LibraryReportsPage() {
  return useIsSuperAdmin() ? <ReportList /> : null;
}

function ReportList() {
  const ar = useSyncExternalStore(listen, () => navigator.language.startsWith('ar'), () => false);
  const lang = ar ? 'ar' : 'en';
  const words = libraryReportWords[lang];
  const replace = useReplacePage();
  const [queue, setQueue] = useState<Queue | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [changeFailed, setChangeFailed] = useState(false);
  const [unread, setUnread] = useState(false);
  // The report whose copy is being removed, and the reason typed for it
  const [removing, setRemoving] = useState<{ number: number; reason: string } | null>(null);
  const latest = useRef(0);

  const run = useCallback(async ({ before, moreRemoved, change }: Input = {}) => {
    const token = ++latest.current;
    const check = (response: Response) => {
      if (token !== latest.current) return false;
      if (response.status === 401 || response.status === 403) {
        setQueue(null);
        replace('/admin');
        return false;
      }
      if (!response.ok) throw new Error('reports');
      return true;
    };
    try {
      if (change) {
        const done = await authenticatedFetch(url, { method: change.method, body: JSON.stringify(change.body) }).catch(() => null);
        // Done meanwhile by another admin (404): the list below is read again
        if (done && done.status !== 404 && (done.status === 401 || done.status === 403) && !check(done)) return;
        const worked = !!done && (done.ok || done.status === 404);
        if (token !== latest.current) return;
        setChangeFailed(!worked);
        // What was typed stays when it did not go through
        if (!worked) return;
        setRemoving(null);
        if (change.method === 'POST' && done?.ok) setUnread(!!(await done.json()).unread);
      }
      const query = before ? '?before=' + before.number + '&beforeAt=' + encodeURIComponent(before.createdAt) : moreRemoved !== undefined ? '?removed=' + moreRemoved : '';
      const response = await authenticatedFetch(url + query, { cache: 'no-store' });
      if (!check(response)) return;
      const page: Queue = await response.json();
      if (token === latest.current) {
        setFailed(false);
        setQueue((prior) => {
          if (prior && before) return { ...prior, reports: [...prior.reports, ...page.reports], next: page.next };
          if (prior && moreRemoved !== undefined) return { ...prior, removed: [...prior.removed, ...page.removed], removedNext: page.removedNext };
          return page;
        });
      }
    } catch {
      if (token === latest.current) {
        setQueue(null);
        setFailed(true);
      }
    } finally {
      if (token === latest.current) setPending(false);
    }
  }, [replace]);

  useEffect(() => {
    const requests = latest;
    void run();
    return () => { requests.current++; };
  }, [run]);

  function request(input: Input = {}) {
    setPending(true);
    setChangeFailed(false);
    setUnread(false);
    void run(input);
  }

  return (
    <section lang={lang} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-4" aria-busy={pending}>
      <PageHeader title={words.title} />
      {changeFailed && <p role="alert">{words.changeFailed}</p>}
      {unread && <p role="alert">{words.unread}</p>}
      {failed ? (
        <div role="alert">
          <p>{words.failed}</p>
          <Button variant="outline" disabled={pending} onClick={() => request()}>{words.retry}</Button>
        </div>
      ) : !queue ? (
        <p role="status">{words.loading}</p>
      ) : queue.reports.length === 0 ? (
        <p role="status">{words.empty}</p>
      ) : (
        queue.reports.map((row) => (
          <article key={row.number} className={card} data-sentry-block>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-semibold"><bdi>#{row.number}</bdi> · <bdi>{row.title}</bdi></h2>
              <time className="text-muted-foreground" dateTime={new Date(row.createdAt).toISOString()}>{new Date(row.createdAt).toLocaleString(lang)}</time>
            </div>
            {row.nowTitle && <p className="text-muted-foreground">{words.now} <bdi>{row.nowTitle}</bdi></p>}
            {row.universe && <p>{words.universe} <bdi>{row.universe}</bdi></p>}
            {row.addedBy && <p className="text-muted-foreground">{words.addedBy} <bdi>{row.addedBy}</bdi></p>}
            <p className="text-muted-foreground">{words.reporter} <bdi>{row.reporterId}</bdi></p>
            {row.copy !== 'there' && <strong>{row.copy === 'universe' ? words.universeRemoved : words[row.copy]}</strong>}
            {removing?.number === row.number ? (
              <form
                className="grid gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  request({ change: { method: 'POST', body: { itemId: row.itemId, reason: removing.reason.trim() } } });
                }}
              >
                <label className="grid gap-1 font-medium">
                  {words.reason}
                  <Textarea autoFocus required dir="auto" maxLength={REASON_MAX} value={removing.reason} onChange={(event) => setRemoving({ number: row.number, reason: event.target.value })} />
                </label>
                <p className="text-muted-foreground">{words.told}</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" variant="destructive" disabled={pending || !removing.reason.trim()}>{words.remove}</Button>
                  <Button type="button" variant="ghost" disabled={pending} onClick={() => setRemoving(null)}>{words.cancel}</Button>
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={pending} onClick={() => request({ change: { method: 'PATCH', body: { number: row.number, createdAt: row.createdAt } } })}>{words.close}</Button>
                {/* Also when the universe removed it itself: its managers could still put that back */}
                {(row.copy === 'there' || row.copy === 'removed') && (
                  <Button variant="destructive" disabled={pending} onClick={() => setRemoving({ number: row.number, reason: '' })}>{words.remove}</Button>
                )}
              </div>
            )}
          </article>
        ))
      )}
      {queue?.next && <Button variant="outline" disabled={pending} onClick={() => request({ before: queue.next ?? undefined })}>{words.more}</Button>}
      {!!queue?.removed.length && <h2 className="text-base font-semibold">{words.removedTitle}</h2>}
      {queue?.removed.map((row) => (
        <article key={row.itemId} className={card} data-sentry-block>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-semibold"><bdi>{row.title}</bdi></h3>
            <time className="text-muted-foreground" dateTime={row.removedAt}>{new Date(row.removedAt).toLocaleString(lang)}</time>
          </div>
          <p>{words.universe} <bdi>{row.universe}</bdi></p>
          <p className="text-muted-foreground">{words.addedBy} <bdi>{row.addedBy}</bdi></p>
          <p>{words.reason}: <bdi>{row.reason}</bdi></p>
          <div>
            <Button variant="outline" disabled={pending} onClick={() => request({ change: { method: 'DELETE', body: { itemId: row.itemId } } })}>{words.putBack}</Button>
          </div>
        </article>
      ))}
      {!!queue?.removedNext && <Button variant="outline" disabled={pending} onClick={() => request({ moreRemoved: queue.removedNext ?? undefined })}>{words.moreRemoved}</Button>}
    </section>
  );
}
