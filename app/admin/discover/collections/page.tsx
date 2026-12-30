'use client';

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { galleryWords } from './words';

type Item = {
  kind: string; subjectId: string; version: number; title: string; makerName: string | null;
  listingId: string | null; epoch: number | null; reviewReplacement: boolean; unavailable: boolean;
};
type Row = {
  id: string; title: string; intro: string; entries: Item[]; pinned: boolean;
  state: 'public' | 'private' | 'checking' | 'needs_changes' | 'cant_verify';
};
type Words = typeof galleryWords.en;
const button = 'rounded-full border border-current px-3 py-1.5 text-sm font-medium disabled:opacity-50';
const input = 'min-w-0 w-full rounded-lg border bg-transparent p-2';
const ref = ({ kind, subjectId }: Item) => ({ kind, subjectId });
const key = (item: Item) => item.kind + ':' + item.subjectId;
// What a curator reviewed: the work and the exact listing (its version, listing and epoch). A different listing needs a new review.
const reviewed = (item: Item) => ({ ...ref(item), version: item.version, listingId: item.listingId, epoch: item.epoch });
const reviewKey = (item: Item) => [key(item), item.version, item.listingId, item.epoch].join(':');
const listen = (fn: () => void) => {
  window.addEventListener('languagechange', fn);
  return () => window.removeEventListener('languagechange', fn);
};

async function request(body: object) {
  const { authenticatedFetch } = await import('@/lib/client-auth');
  const response = await authenticatedFetch('/api/admin/discover/collections', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function Fields({ words, row, apply }: { words: Words; row?: Row; apply: (values: object) => void }) {
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      apply({ title: data.get('title'), intro: data.get('intro') });
    }}>
      <label className="min-w-0 flex-1 basis-40">{words.title}
        <input className={input} name="title" required dir="auto" maxLength={120} defaultValue={row?.title} />
      </label>
      <label className="min-w-0 flex-1 basis-52">{words.intro}
        <input className={input} name="intro" dir="auto" maxLength={280} defaultValue={row?.intro} />
      </label>
      <button className={button}>{row ? words.save : words.create}</button>
    </form>
  );
}

function Shelf({ row, items, words: w, send }: { row: Row; items: Item[]; words: Words; send: (body: object) => void }) {
  const [review, setReview] = useState<string | null>(null);
  const apply = (action: string, extra?: object) => send({ action, id: row.id, ...extra });
  const move = (from: number, to: number) => {
    const order = row.entries.map(ref);
    [order[from], order[to]] = [order[to], order[from]];
    apply('reorder', { order });
  };
  const choices = items.filter(item => !row.entries.some(entry => key(item) === key(entry)));
  return (
    <section className="grid min-w-0 gap-4 rounded-2xl border p-4">
      <h2 className="break-words text-lg font-semibold"><bdi>{row.title}</bdi> · {w[row.state]}</h2>
      <Fields words={w} row={row} apply={fields => apply('rename', fields)} />
      <ol className="grid min-w-0 gap-3">
        {row.entries.map((item, i) => (
          <li key={key(item)} className="flex flex-wrap items-center gap-2">
            <strong className="min-w-0 flex-1 basis-40 break-words">
              <bdi>{item.unavailable ? w.unavailable : item.title}</bdi>
              {item.makerName && <> · <bdi>{item.makerName}</bdi></>}
            </strong>
            {item.reviewReplacement && !item.unavailable && (review === reviewKey(item)
              ? <>
                  <span className="text-sm">{w.version} {item.version}</span>
                  {/* A template has no page of its own to open: it is looked at in the game before it is used */}
                  {item.kind === 'artifact' && (
                    <a className="text-sm underline" target="_blank" rel="noopener noreferrer"
                      href={`/a/${encodeURIComponent(item.subjectId)}/v/${item.version}`}>{w.preview}</a>
                  )}
                  <button className={button} onClick={() => apply('replace', reviewed(item))}>{w.use}</button>
                </>
              : <button className={button} onClick={() => setReview(reviewKey(item))}>{w.review}</button>)}
            <button className={button} disabled={!i} onClick={() => move(i, i - 1)}>{w.up}</button>
            <button className={button} disabled={i === row.entries.length - 1} onClick={() => move(i, i + 1)}>{w.down}</button>
            <button className={button} onClick={() => apply('remove', ref(item))}>{w.remove}</button>
          </li>
        ))}
      </ol>
      {choices.length > 0 && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          const selected = new FormData(event.currentTarget).get('work');
          const item = choices.find(item => key(item) === selected);
          if (item) apply('add', { ...ref(item), version: item.version });
        }}>
          <label className="min-w-0 flex-1 basis-48">{w.select}
            <select name="work" className={input}>
              {choices.map(item => <option key={key(item)} value={key(item)}>{[item.title, item.makerName].filter(Boolean).join(' · ')}</option>)}
            </select>
          </label>
          <button className={button}>{w.add}</button>
        </form>
      )}
      <div className="flex flex-wrap gap-2">
        <button disabled={!row.entries.length} className={button} onClick={() => apply('pin', { pinned: !row.pinned })}>
          {row.pinned ? w.unpin : w.pin}
        </button>
        {row.state !== 'private' && <button className={button} onClick={() => apply('private')}>{w.withdraw}</button>}
        <button className={button} onClick={() => { if (window.confirm(w.confirm)) apply('delete'); }}>{w.delete}</button>
      </div>
    </section>
  );
}

export default function DiscoverCollections() {
  const replace = useReplacePage();
  const serial = useRef(0);
  const [result, setResult] = useState<{ rows: Row[]; items: Item[] } | null>(null);
  const [pending, setPending] = useState(true);
  const [failed, setFailed] = useState(false);
  const arabic = useSyncExternalStore(listen, () => navigator.language.startsWith('ar'), () => false);
  const w = arabic ? galleryWords.ar : galleryWords.en;
  const refresh = useCallback(async (body?: object) => {
    const call = ++serial.current;
    setPending(true);
    setFailed(false);
    try {
      if (body) await request(body);
      const [rows, work] = await Promise.all([request({ action: 'mine' }), request({ action: 'candidates' })]);
      if (call === serial.current) setResult({ rows: rows.collections, items: work.items });
    } catch (error) {
      if (call !== serial.current) return;
      setResult(null);
      if (error instanceof Error && ['401', '403'].includes(error.message)) replace('/admin');
      else setFailed(true);
    } finally {
      if (call === serial.current) setPending(false);
    }
  }, [replace]);
  const invalidate = useCallback(() => { serial.current++; }, []);
  useEffect(() => {
    void refresh();
    return invalidate;
  }, [refresh, invalidate]);
  return (
    <div className="grid min-w-0 gap-5" dir={arabic ? 'rtl' : 'ltr'}>
      <h1 className="orbit-display text-2xl font-bold">{w.heading}</h1>
      {failed && <p role="alert">{w.error} <button className={button} onClick={() => void refresh()}>{w.retry}</button></p>}
      {pending && <progress aria-label={w.heading} />}
      {result && (
        <fieldset className="grid min-w-0 gap-5" disabled={pending}>
          <Fields key={result.rows.length} words={w} apply={fields => void refresh({ action: 'create', ...fields })} />
          {result.rows.map(row => <Shelf key={row.id} row={row} items={result.items} words={w} send={body => void refresh(body)} />)}
        </fieldset>
      )}
    </div>
  );
}
