'use client';

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronRight, Plus } from 'lucide-react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { Editor } from './editor';
import { Cover, key, type Item, type Row } from './parts';
import { galleryWords } from './words';

const listen = (fn: () => void) => {
  window.addEventListener('languagechange', fn);
  return () => window.removeEventListener('languagechange', fn);
};

async function request(body: object) {
  const { authenticatedFetch } = await import('@/lib/client-auth');
  const response = await authenticatedFetch('/api/admin/discover/collections', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
  });
  if (!response.ok) {
    const answer = await response.json?.().catch(() => undefined);
    throw Object.assign(new Error(String(response.status)), { code: answer?.error as string | undefined });
  }
  return response.json();
}

export default function DiscoverCollections() {
  const replace = useReplacePage();
  const serial = useRef(0);
  const [result, setResult] = useState<{ rows: Row[]; items: Item[] } | null>(null);
  const [pending, setPending] = useState(true);
  const [failure, setFailure] = useState<'error' | 'changedElsewhere' | 'refused' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // Counted up to open the editor afresh, without the edits it held
  const [fresh, setFresh] = useState(0);
  const arabic = useSyncExternalStore(listen, () => navigator.language.startsWith('ar'), () => false);
  const w = arabic ? galleryWords.ar : galleryWords.en;
  const locale = arabic ? 'ar' : 'en';

  /** Sends a change, when there is one, then reads everything again. False when the change was not taken. */
  const refresh = useCallback(async (body?: object, made?: (id: string) => void) => {
    const call = ++serial.current;
    setPending(true);
    setFailure(null);
    let sent = !body;
    try {
      if (body) {
        const answer = await request(body);
        sent = true;
        if (answer?.collection?.id) made?.(answer.collection.id);
      }
      const [rows, work] = await Promise.all([request({ action: 'mine' }), request({ action: 'candidates' })]);
      if (call === serial.current) setResult({ rows: rows.collections, items: work.items });
    } catch (error) {
      if (call !== serial.current) return sent;
      const status = error instanceof Error ? error.message : '';
      if (['401', '403'].includes(status)) {
        setResult(null);
        replace('/admin');
      } else if (!sent && (error as { code?: string }).code === 'changed') setFailure('changedElsewhere');
      // A refused change leaves the page as it is, with what was typed
      else if (!sent && status.startsWith('4')) setFailure('refused');
      else setFailure('error');
    } finally {
      if (call === serial.current) setPending(false);
    }
    return sent;
  }, [replace]);
  const invalidate = useCallback(() => { serial.current++; }, []);
  useEffect(() => {
    void refresh();
    return invalidate;
  }, [refresh, invalidate]);

  const row = result?.rows.find(one => one.id === open);
  return (
    <div className="grid min-w-0 gap-5" dir={arabic ? 'rtl' : 'ltr'}>
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {w[failure]}{' '}
          {failure !== 'refused' && (
            <button type="button" className="font-semibold underline" onClick={() => { if (failure === 'changedElsewhere') setFresh(n => n + 1); void refresh(); }}>
              {failure === 'error' ? w.retry : w.reload}
            </button>
          )}
        </p>
      )}
      {pending && <progress aria-label={w.heading} />}
      {result && row && (
        <Editor key={row.id + ':' + fresh} row={row} items={result.items} words={w} locale={locale} busy={pending}
          back={() => { setOpen(null); setFailure(null); }} act={body => refresh(body)} save={body => refresh(body)} />
      )}
      {result && !row && (
        <>
          <header className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="orbit-display text-2xl">{w.heading}</h1>
            {!creating && (
              <button type="button" className="inline-flex min-h-11 items-center gap-2 rounded-full orbit-brand-fill px-5 text-sm font-semibold" disabled={pending} onClick={() => setCreating(true)}>
                <Plus className="size-4" aria-hidden="true" />{w.create}
              </button>
            )}
          </header>
          {creating && (
            <form className="grid gap-3 rounded-2xl border border-border bg-card p-4" onSubmit={event => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              void refresh({ action: 'create', title: data.get('title'), intro: data.get('intro') }, setOpen).then(made => { if (made) setCreating(false); });
            }}>
              <label className="text-sm">{w.title}<input className="mt-1 w-full rounded-xl border border-border bg-background p-2.5" name="title" required dir="auto" maxLength={120} /></label>
              <label className="text-sm">{w.intro}<input className="mt-1 w-full rounded-xl border border-border bg-background p-2.5" name="intro" dir="auto" maxLength={280} /></label>
              <span className="flex gap-2">
                <button className="min-h-11 rounded-full orbit-brand-fill px-6 text-sm font-semibold" disabled={pending}>{w.createIt}</button>
                <button type="button" className="min-h-11 rounded-full border border-border px-5 text-sm font-semibold" onClick={() => setCreating(false)}>{w.cancel}</button>
              </span>
            </form>
          )}
          <ul className="grid min-w-0 gap-2">
            {result.rows.map(one => (
              <li key={one.id}>
                <button type="button" className="flex w-full min-w-0 items-center gap-3 rounded-2xl border border-border bg-card p-3 text-start hover:bg-muted" disabled={pending} onClick={() => setOpen(one.id)}>
                  <span aria-hidden="true" className="grid size-14 shrink-0 grid-cols-2 gap-0.5 overflow-hidden rounded-xl bg-muted">
                    {one.entries.filter(item => !item.unavailable).slice(0, 4).map(item => <Cover key={key(item)} item={item} className="size-full rounded-none" />)}
                  </span>
                  <span className="grid min-w-0 flex-1">
                    <strong className="truncate"><bdi>{one.title}</bdi></strong>
                    <span className="text-[13px] text-muted-foreground">
                      {one.entries.length === 1 ? w.oneItem : w.items.replace('{n}', one.entries.length.toLocaleString(locale))}
                      {' · '}{w[one.state]}{one.pinned && ` · ${w.shelf}`}
                    </span>
                    {one.entries.some(item => item.reviewReplacement) && <span className="text-[13px] font-semibold text-amber-600 dark:text-amber-300">{w.changedTag}</span>}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
