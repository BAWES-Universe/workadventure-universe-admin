'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { PageHeader } from '@/app/admin/components/ds';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import type { openPlatformReports } from '@/lib/library-platform-reports';

type Stored = Awaited<ReturnType<typeof openPlatformReports>>;
type Row = Omit<Stored['reports'][number], 'createdAt'> & { createdAt: string };
type Queue = { reports: Row[]; next: number | null };
const url = '/api/admin/library-reports';
const listen = (fn: () => void) => {
  window.addEventListener('languagechange', fn);
  return () => window.removeEventListener('languagechange', fn);
};

const libraryReportWords = {
  en: {
    title: 'Library reports', loading: 'Loading', empty: 'No reports waiting', failed: 'Couldn’t load the reports.', retry: 'Try again',
    universe: 'Universe', addedBy: 'Added by', reporter: 'Reported by', now: 'Now called', removed: 'Removed from the Library', deleted: 'Deleted',
    close: 'Close', more: 'More reports',
  },
  ar: {
    title: 'بلاغات المكتبة', loading: 'جارٍ التحميل', empty: 'لا بلاغات في الانتظار', failed: 'تعذّر تحميل البلاغات.', retry: 'حاول مرة أخرى',
    universe: 'الكون', addedBy: 'أضافها', reporter: 'أبلغ عنها', now: 'اسمها الآن', removed: 'أُزيلت من المكتبة', deleted: 'حُذفت',
    close: 'إغلاق', more: 'المزيد من البلاغات',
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
  const latest = useRef(0);

  const run = useCallback(async ({ before, close }: { before?: number; close?: number } = {}) => {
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
      if (close) {
        const done = await authenticatedFetch(url, { method: 'PATCH', body: JSON.stringify({ number: close }) });
        // Closed meanwhile by another admin: the list below is read again
        if (done.status !== 404 && !check(done)) return;
      }
      const response = await authenticatedFetch(before ? url + '?before=' + before : url, { cache: 'no-store' });
      if (!check(response)) return;
      const page: Queue = await response.json();
      if (token === latest.current) {
        setFailed(false);
        setQueue((prior) => before && prior ? { ...page, reports: [...prior.reports, ...page.reports] } : page);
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

  function request(input: { before?: number; close?: number } = {}) {
    setPending(true);
    void run(input);
  }

  return (
    <section lang={lang} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-4" aria-busy={pending}>
      <PageHeader title={words.title} />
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
          <article key={row.number} className="grid min-w-0 gap-2 rounded-xl border bg-card p-4 text-sm [overflow-wrap:anywhere] ph-no-capture" data-sentry-block>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-semibold"><bdi>#{row.number}</bdi> · <bdi>{row.title}</bdi></h2>
              <time className="text-muted-foreground" dateTime={new Date(row.createdAt).toISOString()}>{new Date(row.createdAt).toLocaleString(lang)}</time>
            </div>
            {row.nowTitle && <p className="text-muted-foreground">{words.now} <bdi>{row.nowTitle}</bdi></p>}
            {row.universe && <p>{words.universe} <bdi>{row.universe}</bdi></p>}
            {row.addedBy && <p className="text-muted-foreground">{words.addedBy} <bdi>{row.addedBy}</bdi></p>}
            <p className="text-muted-foreground">{words.reporter} <bdi>{row.reporterId}</bdi></p>
            {row.copy !== 'there' && <strong>{words[row.copy]}</strong>}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={pending} onClick={() => request({ close: row.number })}>{words.close}</Button>
            </div>
          </article>
        ))
      )}
      {queue?.next && <Button variant="outline" disabled={pending} onClick={() => request({ before: queue.next ?? undefined })}>{words.more}</Button>}
    </section>
  );
}
