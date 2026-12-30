'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useIsSuperAdmin } from '@/app/admin/admin-bootstrap-context';
import { PageHeader } from '@/app/admin/components/ds';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/client-auth';
import { caseWords } from '@/lib/discover-case-words';
import type { CaseAction, openCases } from '@/lib/discover-cases';

type StoredQueue = Awaited<ReturnType<typeof openCases>>;
type Row = Omit<StoredQueue['cases'][number], 'createdAt' | 'reviewAt' | 'heldAt'> & { createdAt: string; reviewAt: string | null; heldAt: string | null };
type Queue = { cases: Row[]; next: number | null };
type Request = { before?: number; action?: CaseAction; row?: Row; sourceId?: string; holdGen?: number };
const url = '/api/admin/discover/cases';
const listen = (fn: () => void) => {
  window.addEventListener('languagechange', fn);
  return () => window.removeEventListener('languagechange', fn);
};

export default function DiscoverCasesPage() {
  return useIsSuperAdmin() ? <CaseList /> : null;
}

function CaseList() {
  const ar = useSyncExternalStore(listen, () => navigator.language.startsWith('ar'), () => false);
  const lang = ar ? 'ar' : 'en';
  const words = caseWords[lang];
  const replace = useReplacePage();
  const [queue, setQueue] = useState<Queue | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [source, setSource] = useState<Row['source']>(null);
  const latest = useRef(0);

  const run = useCallback(async ({ before, action, row, sourceId, holdGen }: Request = {}) => {
    const token = ++latest.current;
    const check = (response: Response) => {
      if (token !== latest.current) return false;
      if (response.status === 401 || response.status === 403) {
        setQueue(null);
        replace('/admin');
        return false;
      }
      if (!response.ok) throw new Error('cases');
      return true;
    };
    try {
      // Only the separately opened source can release its own hold. Acting on the copy never does.
      if (sourceId) {
        // The hold as the panel showed it: a hold that was lifted or replaced meanwhile is not released (409) and the list is read again.
        const path = '/api/admin/discover/listings/' + encodeURIComponent(sourceId) + '/hold/' + holdGen;
        const released = await authenticatedFetch(path, { method: 'DELETE' });
        if (released.status !== 409 && !check(released)) return;
      }
      if (row && action) {
        // The case as this page showed it. One that changed since (another admin, another tab) is refused, and the list below is read again.
        const body = JSON.stringify({ action, number: row.number, reviewAt: row.reviewAt, heldAt: row.heldAt, holdGen: row.holdGen, orphan: row.orphan, listingId: row.listingId });
        const done = await authenticatedFetch(url, { method: 'PATCH', body });
        if (done.status !== 404 && done.status !== 409 && !check(done)) return;
      }
      const response = await authenticatedFetch(before ? url + '?before=' + before : url, { cache: 'no-store' });
      if (!check(response)) return;
      const page: Queue = await response.json();
      if (token === latest.current) {
        setFailed(false);
        setQueue((prior) => before && prior ? { ...page, cases: [...prior.cases, ...page.cases] } : page);
      }
    } catch {
      if (token === latest.current) {
        setQueue(null);
        setFailed(true);
      }
    } finally {
      if (token === latest.current) {
        setSource(null);
        setPending(false);
      }
    }
  }, [replace]);

  useEffect(() => {
    const requests = latest;
    void run();
    return () => { requests.current++; };
  }, [run]);

  function request(input: Request = {}) {
    setPending(true);
    void run(input);
  }

  return (
    <section lang={lang} dir={ar ? 'rtl' : 'ltr'} className="grid min-w-0 gap-4" aria-busy={pending}>
      <PageHeader title={words.title} />
      {source ? (
        <article className="grid gap-3 rounded-xl border bg-card p-4 ph-no-capture" data-sentry-block>
          <p className="text-muted-foreground">{words.held}</p>
          <h2 className="font-semibold [overflow-wrap:anywhere]"><bdi>{source.shownTitle}</bdi> · <bdi>{source.id}</bdi></h2>
          <div className="flex flex-wrap gap-2">
            <Button disabled={pending} onClick={() => request({ sourceId: source.id, holdGen: source.holdGen })}>{words.release}</Button>
            <Button variant="outline" disabled={pending} onClick={() => setSource(null)}>{words.close}</Button>
          </div>
        </article>
      ) : failed ? (
        <div role="alert">
          <p>{words.failed}</p>
          <Button variant="outline" disabled={pending} onClick={() => request()}>{words.retry}</Button>
        </div>
      ) : !queue ? (
        <p role="status">{words.loading}</p>
      ) : queue.cases.length === 0 ? (
        <p role="status">{words.empty}</p>
      ) : (
        queue.cases.map((row) => (
          <article key={row.number} className="grid min-w-0 gap-2 rounded-xl border bg-card p-4 text-sm [overflow-wrap:anywhere] ph-no-capture" data-sentry-block>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-semibold"><bdi>#{row.number}</bdi> · <bdi>{row.title ?? row.itemId}</bdi></h2>
              <time className="text-muted-foreground" dateTime={new Date(row.createdAt).toISOString()}>{new Date(row.createdAt).toLocaleString(lang)}</time>
            </div>
            {row.reviewAt && <strong>{words.review} · {new Date(row.reviewAt).toLocaleString(lang)}</strong>}
            {row.reportedTitle && <p className="text-muted-foreground">{words.reportedAs} <bdi>{row.reportedTitle}</bdi></p>}
            {row.reason && row.reason !== 'review' && <p>{words[row.reason]}</p>}
            {row.refused && <p>{words.refused[row.refused]}</p>}
            {row.text && <p dir="auto" className="whitespace-pre-wrap">{row.text}</p>}
            {row.reporterId && <p className="text-muted-foreground">{words.reporter} <bdi>{row.reporterId}</bdi></p>}
            <div className="flex flex-wrap gap-2">
              {row.source && (
                <Button variant="outline" disabled={pending} onClick={() => setSource(row.source)}>
                  <bdi>{row.source.shownTitle}</bdi>
                </Button>
              )}
              {/* Beside a source that is still there, the holds from pages that are gone have their own Release (the source's hold stays) */}
              {row.openPath && (
                <Button asChild variant="outline">
                  <a href={row.openPath} target="_blank" rel="noopener noreferrer">{words.open}</a>
                </Button>
              )}
              {(!row.source || row.orphan !== null) && row.title !== null && (
                <Button disabled={pending} onClick={() => request({ action: row.held || row.refused ? 'release' : 'hold', row })}>
                  {row.refused ? words.approve : row.held ? words.release : words.hold}
                </Button>
              )}
              <Button variant="outline" disabled={pending} onClick={() => request({ action: 'close', row })}>{row.refused ? words.keepOff : words.close}</Button>
            </div>
          </article>
        ))
      )}
      {!source && queue?.next && <Button variant="outline" disabled={pending} onClick={() => request({ before: queue.next ?? undefined })}>{words.more}</Button>}
    </section>
  );
}
