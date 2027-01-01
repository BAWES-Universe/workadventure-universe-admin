'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, GripVertical, MoreHorizontal, Pin, Play, Search, TriangleAlert } from 'lucide-react';
import { usePageBack } from '@/app/admin/orbit-frame-context';
import { Cover, Credit, key, type Item, type Row } from './parts';
import type { Words } from './words';

/** What the curator has changed and not saved. Null until they change something. */
type Draft = { title: string; intro: string; order: string[]; added: Item[]; removed: Pick<Item, 'kind' | 'subjectId'>[] };

const pill = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-full border border-border px-4 text-sm font-semibold disabled:opacity-50';
const main = 'inline-flex min-h-11 items-center justify-center rounded-full orbit-brand-fill px-6 text-sm font-semibold disabled:opacity-50';
const field = 'mt-1 w-full min-w-0 rounded-xl border border-border bg-background p-2.5 text-sm';
const menuItem = 'block w-full rounded-lg px-3 py-2.5 text-start text-sm hover:bg-muted';

/** A small menu under its button: a tap elsewhere or Escape puts it away. */
function Menu({ label, small, children }: { label: string; small?: boolean; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <span ref={anchor} className="relative shrink-0" onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return;
      setOpen(false);
      button.current?.focus();
    }}>
      <button ref={button} type="button" aria-label={label} aria-expanded={open}
        className={`grid place-items-center rounded-full hover:bg-muted ${small ? 'size-9' : 'size-11 border border-border'}`}
        onClick={() => setOpen(value => !value)}>
        <MoreHorizontal className="size-5" aria-hidden="true" />
      </button>
      {open && <div className="absolute end-0 top-full z-20 mt-1 w-56 rounded-xl border border-border bg-popover p-1.5 shadow-xl">{children(() => setOpen(false))}</div>}
    </span>
  );
}

function when(words: Words, locale: string, iso: string) {
  const date = new Date(iso);
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  const said = date.toDateString() === new Date().toDateString()
    ? words.today.replace('{time}', () => time)
    : date.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
  return words.published.replace('{when}', () => said);
}

function Review({ row, item, words: w, locale, busy, use, remove, close }: {
  row: Row; item: Item; words: Words; locale: string; busy: boolean; use: () => void; remove: () => void; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node || node.open) return;
    if (node.showModal) node.showModal();
    else node.open = true;
  }, []);
  const heading = (item.makerName ? w.changedBy : w.itemChanged).replace('{name}', () => item.makerName ?? '').replace('{title}', () => item.title);
  return (
    <dialog ref={dialog} aria-label={item.unavailable ? w.unavailable : heading} onClose={close}
      onClick={event => event.target === event.currentTarget && close()}
      className="m-auto w-[min(100%,28rem)] rounded-3xl border border-border bg-popover p-0 text-foreground backdrop:bg-black/70 max-sm:mb-0 max-sm:rounded-b-none">
      <div className="grid gap-3 p-5">
        {item.unavailable ? <p>{w.unavailable}</p> : (
          <>
            <h2 className="orbit-display text-xl"><bdi>{heading}</bdi></h2>
            <p className="text-sm text-muted-foreground">{w.hiddenUntil.replace('{collection}', () => row.title)}</p>
            <div className="relative">
              <Cover item={item} className="h-56 w-full rounded-2xl" />
              {/* A template has no page of its own: it is tried in the game */}
              {item.kind === 'artifact' && (
                <a className="absolute start-1/2 top-1/2 inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-white/25 bg-neutral-950/95 px-5 py-2.5 text-sm font-semibold text-white rtl:translate-x-1/2"
                  target="_blank" rel="noopener noreferrer" href={`/a/${encodeURIComponent(item.subjectId)}/v/${item.version}`}>
                  <Play className="size-4" aria-hidden="true" />{w.tryIt}
                </a>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Credit words={w} item={item} />
              {item.listedAt && <span className="text-[13px] text-muted-foreground">{when(w, locale, item.listedAt)}</span>}
            </div>
            <button type="button" className={main} disabled={busy} onClick={use}>{w.useNew}</button>
          </>
        )}
        <button type="button" className="min-h-11 text-sm font-semibold text-destructive" disabled={busy} onClick={remove}>{w.removeFrom}</button>
        <button type="button" className="min-h-11 text-sm text-muted-foreground" onClick={close}>{w.close}</button>
      </div>
    </dialog>
  );
}

export function Editor({ row, items, words: w, locale, busy, back, act, save }: {
  row: Row; items: Item[]; words: Words; locale: string; busy: boolean; back: () => void;
  /** A change that happens at once: pin, make private, delete, use a new version, remove what was reviewed. */
  act: (body: object) => Promise<boolean>;
  save: (body: object) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [search, setSearch] = useState('');
  const [searching, setSearching] = useState(false);
  const [fields, setFields] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [moved, setMoved] = useState('');
  const [lifted, setLifted] = useState<string | null>(null);
  const list = useRef<HTMLOListElement>(null);

  const stored = row.entries.map(key);
  const current: Draft = draft ?? { title: row.title, intro: row.intro, order: stored, added: [], removed: [] };
  const byKey = new Map([...current.added, ...row.entries].map(item => [key(item), item]));
  const rows = current.order.flatMap(id => byKey.get(id) ?? []);
  const dirty = !!draft && (draft.title.trim() !== row.title || draft.intro.trim() !== row.intro || draft.removed.length > 0 || draft.order.join() !== stored.join());
  const change = (next: Partial<Draft>) => setDraft({ ...current, ...next });

  const choices = items.filter(item => !current.order.includes(key(item)) &&
    item.title.toLocaleLowerCase(locale).includes(search.trim().toLocaleLowerCase(locale)));

  const move = (from: number, to: number) => {
    if (from < 0 || to < 0 || to >= rows.length || from === to) return;
    const order = rows.map(key);
    const [one] = order.splice(from, 1);
    order.splice(to, 0, one);
    change({ order });
    setMoved(w.movedTo.replace('{title}', () => rows[from].title).replace('{n}', (to + 1).toLocaleString(locale)).replace('{total}', rows.length.toLocaleString(locale)));
  };
  const drag = (event: React.PointerEvent, id: string) => {
    if (lifted !== id || !list.current) return;
    const middles = Array.from(list.current.children, child => {
      const box = child.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    // The row lands after every other row whose middle the pointer has passed
    const from = current.order.indexOf(id);
    move(from, middles.filter((middle, i) => i !== from && event.clientY > middle).length);
  };
  const takeOut = (item: Item) => {
    const wasStored = stored.includes(key(item));
    change({
      order: current.order.filter(id => id !== key(item)),
      added: current.added.filter(one => key(one) !== key(item)),
      removed: wasStored ? [...current.removed, { kind: item.kind, subjectId: item.subjectId }] : current.removed,
    });
  };
  const putIn = (item: Item) => {
    const back = stored.includes(key(item));
    change({
      order: [...current.order, key(item)],
      added: back ? current.added : [...current.added, item],
      removed: current.removed.filter(one => key(one) !== key(item)),
    });
    setSearch('');
    setSearching(false);
  };

  const done = async () => {
    const entries = rows.map(item => (stored.includes(key(item))
      ? { kind: item.kind, subjectId: item.subjectId }
      : { kind: item.kind, subjectId: item.subjectId, add: true }));
    const saved = await save({ action: 'save', id: row.id, title: current.title.trim(), intro: current.intro.trim(), entries, removed: current.removed });
    if (saved) setDraft(null);
  };
  const leave = () => {
    if (!dirty || window.confirm(w.leave)) back();
  };
  // The bar's own Back, so the page never shows two
  const inBar = usePageBack(w.back, leave);

  const looked = reviewing ? row.entries.find(item => key(item) === reviewing && item.reviewReplacement) : undefined;
  const drop = async (item: Item) => {
    if (!await act({ action: 'remove', id: row.id, kind: item.kind, subjectId: item.subjectId })) return;
    // It is gone from what is stored, so the unsaved edits no longer speak of it
    setDraft(value => value && { ...value, order: value.order.filter(id => id !== key(item)) });
    setReviewing(null);
  };

  return (
    <div className="grid min-w-0 gap-4">
      {!inBar && <div><button type="button" className={pill} onClick={leave}><ChevronLeft className="size-4 rtl:rotate-180" aria-hidden="true" />{w.back}</button></div>}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="orbit-display min-w-0 flex-1 break-words text-2xl lg:flex-none"><bdi>{current.title || row.title}</bdi></h1>
        <span className="order-3 flex basis-full flex-wrap gap-2 lg:order-none lg:basis-auto">
          <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${row.state === 'public' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-muted'}`}>
            {row.state === 'public' && <i className="size-1.5 rounded-full bg-emerald-500" />}{w[row.state]}
          </span>
          {row.pinned && <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-xs font-semibold"><Pin className="size-3" aria-hidden="true" />{w.shelf}</span>}
        </span>
        <span className="ms-auto flex items-center gap-2">
          {dirty && (
            <>
              <span className="text-sm text-muted-foreground" role="status">{w.notSaved}</span>
              <button type="button" className={main} disabled={busy || !current.title.trim()} onClick={() => void done()}>{w.save}</button>
            </>
          )}
          <Menu label={w.more}>
            {close => (
              <>
                {!!row.entries.length && (
                  <button type="button" className={menuItem} disabled={busy} onClick={() => { close(); void act({ action: 'pin', id: row.id, pinned: !row.pinned }); }}>
                    {row.pinned ? w.unpin : w.pin}
                  </button>
                )}
                {row.state !== 'private' && <button type="button" className={menuItem} disabled={busy} onClick={() => { close(); void act({ action: 'private', id: row.id }); }}>{w.withdraw}</button>}
                <button type="button" className={`${menuItem} text-destructive`} disabled={busy} onClick={() => {
                  close();
                  if (window.confirm(w.confirm)) void act({ action: 'delete', id: row.id }).then(gone => { if (gone) back(); });
                }}>{w.delete}</button>
              </>
            )}
          </Menu>
        </span>
      </header>

      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="grid min-w-0 gap-3">
          <div onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setSearching(false); }}
            onKeyDown={event => { if (event.key === 'Escape') { setSearch(''); setSearching(false); } }}>
            <label className="flex items-center gap-2 rounded-xl border border-border bg-card px-3">
              <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input type="search" dir="auto" aria-label={w.add} placeholder={w.add} value={search} className="min-h-11 w-full min-w-0 bg-transparent text-sm outline-none"
                onFocus={() => setSearching(true)} onChange={event => { setSearch(event.target.value); setSearching(true); }} />
            </label>
            {searching && (
              <ul className="mt-1 max-h-72 overflow-y-auto rounded-xl border border-border bg-popover p-1.5">
                {choices.map(item => (
                  <li key={key(item)}>
                    <button type="button" className={`${menuItem} flex items-center gap-3`} disabled={busy} onClick={() => putIn(item)}>
                      <Cover item={item} className="h-9 w-13" />
                      <span className="grid min-w-0"><bdi className="truncate font-semibold">{item.title}</bdi><Credit words={w} item={item} /></span>
                    </button>
                  </li>
                ))}
                {!choices.length && <li className="px-3 py-2 text-sm text-muted-foreground">{w.nothingFound}</li>}
              </ul>
            )}
          </div>

          {rows.length ? (
            <ol ref={list} className="divide-y divide-border rounded-2xl border border-border bg-card">
              {rows.map((item, i) => {
                const id = key(item);
                const title = item.unavailable ? w.unavailable : item.title;
                return (
                  <li key={id} className={`grid grid-cols-[1.5rem_4rem_minmax(0,1fr)_auto_auto] items-center gap-x-3 px-3 py-2.5 [grid-template-areas:'handle_cover_info_info_menu'_'._note_note_review_review'] lg:[grid-template-areas:'handle_cover_info_review_menu'_'handle_cover_note_review_menu'] ${lifted === id ? 'bg-muted' : ''}`}>
                    <button type="button" className="grid min-h-11 w-6 shrink-0 cursor-grab touch-none place-items-center text-muted-foreground [grid-area:handle]" disabled={busy}
                      aria-label={w.dragToMove.replace('{title}', () => title)}
                      onKeyDown={event => {
                        const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
                        if (!step) return;
                        event.preventDefault();
                        move(i, i + step);
                        // The row moves in the page: the keyboard stays on its handle
                        const handle = event.currentTarget;
                        requestAnimationFrame(() => handle.focus());
                      }}
                      onPointerDown={event => { if (event.button > 0) return; event.currentTarget.setPointerCapture?.(event.pointerId); setLifted(id); }}
                      onPointerMove={event => drag(event, id)}
                      onPointerUp={() => setLifted(null)}
                      onPointerCancel={() => setLifted(null)}>
                      <GripVertical className="size-4" aria-hidden="true" />
                    </button>
                    {!item.unavailable && <Cover item={item} className="h-11 w-16 [grid-area:cover]" />}
                    <span className="grid min-w-0 gap-0.5 [grid-area:info]">
                      <strong className="truncate text-[15px]"><bdi>{title}</bdi></strong>
                      <Credit words={w} item={item} />
                    </span>
                    {item.reviewReplacement && (
                      <button type="button" className={`${pill} mt-2 border-amber-500/60 bg-amber-500/15 text-amber-700 [grid-area:review] lg:mt-0 dark:text-amber-300`} disabled={busy}
                        onClick={() => setReviewing(id)}>{w.review}</button>
                    )}
                    <span className="[grid-area:menu]"><Menu small label={w.rowMore.replace('{title}', () => title)}>
                      {close => (
                        <>
                          {item.kind === 'artifact' && !item.unavailable && (
                            <a className={menuItem} target="_blank" rel="noopener noreferrer" onClick={close}
                              href={`/a/${encodeURIComponent(item.subjectId)}/v/${item.version}`}>{w.open}</a>
                          )}
                          <button type="button" className={menuItem} disabled={busy} onClick={() => { close(); takeOut(item); }}>{w.remove}</button>
                        </>
                      )}
                    </Menu></span>
                    {item.reviewReplacement && (
                      <p className="mt-2 flex min-w-0 items-start gap-1.5 text-[13px] font-semibold text-amber-600 [grid-area:note] lg:mt-1 dark:text-amber-300">
                        <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />{w.newVersion}
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : <p className="rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{w.empty}</p>}
          <p className="text-[13px] text-muted-foreground">{w.order}</p>
          <p className="sr-only" aria-live="polite">{moved}</p>
        </div>

        <aside className="grid min-w-0 gap-3">
          {/* On a phone the two fields sit behind one row; beside the list there is room for them */}
          <button type="button" className="flex items-center gap-3 rounded-2xl border border-border bg-card p-3 text-start lg:hidden" aria-expanded={fields} onClick={() => setFields(value => !value)}>
            <span className="grid min-w-0 flex-1"><strong className="text-sm">{w.titleAndIntro}</strong><bdi className="truncate text-[13px] text-muted-foreground">{current.intro || current.title}</bdi></span>
            <ChevronRight className={`size-4 shrink-0 ${fields ? 'rotate-90' : 'rtl:rotate-180'}`} aria-hidden="true" />
          </button>
          <div className={`${fields ? 'grid' : 'hidden'} gap-3 rounded-2xl border border-border bg-card p-4 lg:grid`}>
            <label className="text-xs font-semibold text-muted-foreground">{w.title}
              <input className={field} dir="auto" maxLength={120} required value={current.title} onChange={event => change({ title: event.target.value })} />
            </label>
            <label className="text-xs font-semibold text-muted-foreground">{w.intro}
              <textarea className={field} dir="auto" maxLength={280} rows={3} value={current.intro} onChange={event => change({ intro: event.target.value })} />
            </label>
          </div>
          <div className="hidden gap-2 rounded-2xl border border-border bg-card p-4 lg:grid">
            <span className="text-xs font-semibold text-muted-foreground">{w.preview}</span>
            <strong dir="auto">{current.title}</strong>
            <span className="text-[13px] text-muted-foreground" dir="auto">{current.intro}</span>
            <span className="grid grid-cols-2 gap-2">
              {rows.filter(item => !item.unavailable && !item.reviewReplacement).slice(0, 2).map(item => (
                <span key={key(item)} className="grid min-w-0 content-start gap-1">
                  <Cover item={item} titled className="aspect-video w-full" />
                  <strong className="truncate text-[13px]"><bdi>{item.title}</bdi></strong>
                  <Credit words={w} item={item} />
                </span>
              ))}
            </span>
          </div>
        </aside>
      </div>

      {looked && (
        <Review row={row} item={looked} words={w} locale={locale} busy={busy} close={() => setReviewing(null)}
          use={() => void act({ action: 'replace', id: row.id, kind: looked.kind, subjectId: looked.subjectId, version: looked.version, listingId: looked.listingId ?? undefined, epoch: looked.epoch ?? undefined })
            .then(used => { if (used) setReviewing(null); })}
          remove={() => void drop(looked)} />
      )}
    </div>
  );
}
