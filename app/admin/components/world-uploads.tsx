'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Loader2, Pencil, RefreshCw, Search, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { WorldUploadRow } from '@/lib/world-uploads';
import { EmptyCard } from './ds';
import styles from './ds/ds.module.css';
import { useUploadWords } from './world-upload-words';

const TILE = 32;
const FORMATS = 'image/png,image/jpeg,image/webp';

interface Data {
  canEdit: boolean;
  uploads: WorldUploadRow[];
}

type Change = Record<string, unknown> & { type: 'delete' | 'modify' | 'replace'; id: string };

function Rooms({ places }: { places: NonNullable<WorldUploadRow['places']> }) {
  return (
    <ul className="rounded-xl bg-muted/40 px-3 py-1 text-sm">
      {places.map((room, index) => (
        <li key={index} className="flex justify-between gap-3 py-1.5">
          <span className="min-w-0 truncate">{room.room}</span>
          <span className="tabular-nums">{room.count}</span>
        </li>
      ))}
    </ul>
  );
}

/** A world's uploads: replace, edit or delete one without walking through the rooms. */
export default function WorldUploads({ worldId }: { worldId: string }) {
  const t = useUploadWords();
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState('');
  const [opened, setOpened] = useState<string | null>(null);
  const [editing, setEditing] = useState<WorldUploadRow | null>(null);
  const [replacing, setReplacing] = useState<WorldUploadRow | null>(null);
  const [deleting, setDeleting] = useState<WorldUploadRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; undo?: { id: string; file: File } } | null>(null);
  const url = `/api/admin/worlds/${worldId}/uploads`;

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(url);
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      setData(body);
    } catch {
      setFailed(true);
    }
  }, [url]);

  useEffect(() => {
    load();
  }, [load]);

  async function change(body: Change, file?: File): Promise<boolean> {
    setBusy(true);
    setProblem(null);
    setDone(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const form = new FormData();
      form.set('change', JSON.stringify(body));
      if (file) form.set('file', file);
      const response = await authenticatedFetch(url, { method: 'POST', body: form });
      if (!response.ok) {
        setProblem(t.failure(response.status));
        return false;
      }
      await load();
      return true;
    } catch {
      setProblem(t.failure());
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (failed) return (
    <div {...t.attrs} className={styles.loadError} role="alert">
      <span>{t.loadError}</span>
      <button type="button" onClick={load}>{t.retry}</button>
    </div>
  );
  if (!data) return (
    <div {...t.attrs} className={styles.loadingRows} role="status" aria-label={t.loading}>
      <span className="orbit-skeleton" /><span className="orbit-skeleton" />
    </div>
  );

  const term = search.trim().toLowerCase();
  const shown = data.uploads.filter((upload) => upload.name.toLowerCase().includes(term));
  const close = () => {
    setEditing(null);
    setReplacing(null);
    setDeleting(null);
    setProblem(null);
  };

  return (
    <section {...t.attrs} className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t.intro} {!data.canEdit && t.ownOnly}
      </p>
      {done && (
        <div role="status" className="flex items-center justify-between gap-3 rounded-xl bg-muted/50 px-4 py-2 text-sm">
          <span>{done.message}</span>
          {done.undo && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={async () => {
                const { id, file } = done.undo!;
                if (await change({ type: 'replace', id, fileName: file.name }, file)) setDone({ message: t.restored });
              }}
            >
              {t.undo}
            </Button>
          )}
        </div>
      )}
      {problem && !editing && !replacing && !deleting && (
        <p role="alert" className="text-sm text-destructive">{problem}</p>
      )}
      {data.uploads.length === 0 ? (
        <EmptyCard kind="world" title={t.empty} text={t.emptyText} />
      ) : (
        <>
          <div className="relative max-w-sm">
            <Search aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              className="ps-9"
              placeholder={t.search}
              aria-label={t.search}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {shown.length === 0 && <p className="text-sm text-muted-foreground">{t.none}</p>}
          <ul className="divide-y">
            {shown.map((upload) => {
              const locked = upload.places === null;
              return (
                <li key={upload.id} data-testid="upload-row" className="py-3 sm:flex sm:items-center sm:gap-4">
                  <button
                    type="button"
                    aria-expanded={opened === upload.id}
                    onClick={() => setOpened(opened === upload.id ? null : upload.id)}
                    className="flex w-full min-w-0 items-center gap-3 text-start sm:pointer-events-none sm:flex-1"
                  >
                    <span className="grid h-14 w-14 shrink-0 place-items-center overflow-hidden rounded-xl bg-muted/50">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={upload.pictures[0]?.url} alt="" className="max-h-[80%] max-w-[80%] object-contain" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{upload.name}</span>
                      <span className="block truncate text-sm text-muted-foreground sm:hidden">
                        {t.places(upload.places)} · {t.owner(upload)}
                      </span>
                      <span className="hidden truncate text-sm text-muted-foreground sm:block">{upload.tags.join(', ')}</span>
                    </span>
                    <span className="hidden w-44 text-sm sm:block">{t.places(upload.places)}</span>
                    <span className="hidden w-28 truncate text-sm text-muted-foreground sm:block">{t.owner(upload)}</span>
                    <ChevronRight
                      aria-hidden="true"
                      className={cn('h-4 w-4 shrink-0 text-muted-foreground sm:hidden rtl:-scale-x-100', opened === upload.id && 'rotate-90')}
                    />
                  </button>
                  <div className={cn('justify-end gap-2 pt-2 sm:flex sm:pt-0', opened === upload.id ? 'flex' : 'hidden')}>
                    <Button variant="secondary" size="icon" className="rounded-full" aria-label={t.replaceOf(upload.name)} title={t.replace} disabled={locked || busy} onClick={() => { setDone(null); setReplacing(upload); }}>
                      <RefreshCw aria-hidden="true" />
                    </Button>
                    <Button variant="secondary" size="icon" className="rounded-full" aria-label={`${t.edit} ${upload.name}`} title={t.edit} disabled={busy} onClick={() => { setDone(null); setEditing(upload); }}>
                      <Pencil aria-hidden="true" />
                    </Button>
                    <Button variant="secondary" size="icon" className="rounded-full text-[#E96D51]" aria-label={`${t.remove} ${upload.name}`} title={t.remove} disabled={locked || busy} onClick={() => { setDone(null); setDeleting(upload); }}>
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {editing && (
        <EditUpload
          upload={editing}
          busy={busy}
          problem={problem}
          onClose={close}
          onSave={async (body) => {
            if (await change(body)) {
              close();
              setDone({ message: t.saved });
            }
          }}
        />
      )}
      {replacing && (
        <ReplacePicture
          upload={replacing}
          busy={busy}
          problem={problem}
          onClose={close}
          onReplace={async (id, file, before) => {
            if (await change({ type: 'replace', id, fileName: file.name }, file)) {
              close();
              setDone({ message: t.replaced, undo: before ? { id, file: before } : undefined });
            }
          }}
        />
      )}
      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && close()}>
        <AlertDialogContent {...t.attrs}>
          <AlertDialogHeader>
            <AlertDialogTitle>{t.deleteTitle(deleting?.name ?? '')}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting?.places?.length
                ? t.deletePlaced
                : t.deleteUnused}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {!!deleting?.places?.length && <Rooms places={deleting.places} />}
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t.keep}</AlertDialogCancel>
            <Button
              className="bg-[#E96D51] text-white hover:bg-[#E96D51]/90"
              disabled={busy}
              onClick={async () => {
                if (deleting && (await change({ type: 'delete', id: deleting.id }))) {
                  close();
                  setDone({ message: t.deleted });
                }
              }}
            >
              {busy && <Loader2 aria-hidden="true" className="animate-spin" />}
              {t.remove}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function ReplacePicture({ upload, busy: saving, problem, onClose, onReplace }: {
  upload: WorldUploadRow;
  busy: boolean;
  problem: string | null;
  onClose: () => void;
  onReplace: (id: string, file: File, before: File | undefined) => Promise<void>;
}) {
  const t = useUploadWords();
  const [preparing, setPreparing] = useState(false);
  const busy = saving || preparing;
  const [pictureId, setPictureId] = useState(upload.pictures[0].id);
  const picture = upload.pictures.find((each) => each.id === pictureId) ?? upload.pictures[0];
  const [chosen, setChosen] = useState<{ file: File; url: string } | null>(null);
  const [current, setCurrent] = useState<{ width: number; height: number } | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [wrongKind, setWrongKind] = useState(false);
  const total = upload.places?.reduce((sum, room) => sum + room.count, 0) ?? 0;
  const fits = !!size && !!current && size.width === current.width && size.height === current.height;

  useEffect(() => () => {
    if (chosen) URL.revokeObjectURL(chosen.url);
  }, [chosen]);

  /** The picture as it is now, kept so the change can be undone. */
  async function keep(): Promise<File | undefined> {
    try {
      const response = await fetch(picture.url);
      if (!response.ok) return undefined;
      const name = decodeURIComponent(picture.url.split('/').pop() ?? 'picture.png').slice(-60);
      const blob = await response.blob();
      return new File([blob], name, { type: blob.type });
    } catch {
      return undefined;
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent {...t.attrs}>
        <DialogHeader>
          <DialogTitle>{t.replace}</DialogTitle>
          <DialogDescription>{upload.name}</DialogDescription>
        </DialogHeader>
        {upload.pictures.length > 1 && (
          <div className="flex flex-wrap gap-2">
            {upload.pictures.map((each, index) => (
              <button
                key={each.id}
                type="button"
                disabled={busy}
                aria-pressed={each.id === picture.id}
                aria-label={t.picture(index + 1)}
                onClick={() => {
                  setPictureId(each.id);
                  setWrongKind(false);
                  setChosen(null);
                  setCurrent(null);
                  setSize(null);
                }}
                className={cn('grid h-11 w-11 place-items-center rounded-lg bg-muted/50', each.id === picture.id && 'ring-2 ring-primary')}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={each.url} alt="" className="max-h-[80%] max-w-[80%] object-contain" />
              </button>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3 text-center text-xs text-muted-foreground">
          <figure className="space-y-1">
            <span className="grid h-36 place-items-center overflow-hidden rounded-xl bg-muted/50">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                key={picture.url}
                src={picture.url}
                alt=""
                className="max-h-[80%] max-w-[80%] object-contain"
                onLoad={(event) => setCurrent({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              />
            </span>
            <figcaption>{t.now}</figcaption>
          </figure>
          <figure className="space-y-1">
            <label className={cn('grid h-36 cursor-pointer place-items-center overflow-hidden rounded-xl bg-muted/50', fits && 'ring-2 ring-primary')}>
              <input
                type="file"
                className="sr-only"
                accept={FORMATS}
                disabled={busy}
                data-testid="replace-file"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (!file) return;
                  setSize(null);
                  setWrongKind(!FORMATS.split(',').includes(file.type));
                  setChosen(FORMATS.split(',').includes(file.type) ? { file, url: URL.createObjectURL(file) } : null);
                }}
              />
              {chosen ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={chosen.url}
                  alt=""
                  className="max-h-[80%] max-w-[80%] object-contain"
                  onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
                />
              ) : (
                <span className="text-sm font-semibold text-foreground">{t.choose}</span>
              )}
            </label>
            <figcaption>{t.next}</figcaption>
          </figure>
        </div>
        {wrongKind && <p className="text-sm text-destructive">{t.formats}</p>}
        {size && current && (
          <p className={cn('text-sm', fits ? 'text-emerald-500' : 'text-destructive')}>
            {fits ? t.fits : <>{t.size}: <bdi dir="ltr">{current.width} × {current.height}</bdi></>}
          </p>
        )}
        {total === 0 ? (
          <p className="text-sm">{t.notPlaced}</p>
        ) : (
          <>
            <p className="text-sm">{t.changesIn(total)}</p>
            <Rooms places={upload.places!} />
          </>
        )}
        <p className="text-xs text-muted-foreground">{t.stays}</p>
        {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>{t.keepOld}</Button>
          <Button
            disabled={!fits || busy || !chosen}
            onClick={async () => {
              if (!chosen || busy || !fits) return;
              setPreparing(true);
              try {
                await onReplace(picture.id, chosen.file, await keep());
              } finally {
                setPreparing(false);
              }
            }}
          >
            {busy && <Loader2 aria-hidden="true" className="animate-spin" />}
            {t.confirm}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function EditUpload({ upload, busy, problem, onClose, onSave }: {
  upload: WorldUploadRow;
  busy: boolean;
  problem: string | null;
  onClose: () => void;
  onSave: (body: Change) => Promise<void>;
}) {
  const t = useUploadWords();
  const [name, setName] = useState(upload.name);
  const [category, setCategory] = useState(upload.tags.join(', '));
  const [grid, setGrid] = useState<number[][]>(() => upload.collisionGrid?.map((row) => [...row]) ?? []);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const image = useRef<HTMLImageElement>(null);
  const columns = size ? Math.max(1, Math.ceil(size.width / TILE)) : 0;
  const rows = size ? Math.max(1, Math.ceil(size.height / TILE)) : 0;
  const blocked = (row: number, column: number) => grid[row]?.[column] === 1;
  const cells = () => Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => (blocked(r, c) ? 1 : 0)));

  function toggle(row: number, column: number) {
    const next = cells();
    next[row][column] = next[row][column] ? 0 : 1;
    setGrid(next);
  }

  function save() {
    const any = grid.some((row) => row.includes(1));
    // As in the map editor: with nothing blocked it floats, unless it was saved with an empty grid on purpose
    const floating = !any && (upload.collisionGrid === undefined || upload.collisionGrid.some((row) => row.includes(1)));
    return onSave({
      type: 'modify',
      id: upload.id,
      name: name.trim() || upload.name,
      tags: category.split(/[,،]/).map((tag) => tag.trim()).filter(Boolean),
      depthOffset: upload.depthOffset,
      collisionGrid: floating ? undefined : size ? cells() : upload.collisionGrid,
    });
  }

  // As large as fits, in whole pixels of the picture
  const scale = size ? Math.min(4, Math.max(0.25, 256 / Math.max(columns * TILE, rows * TILE))) : 1;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent {...t.attrs}>
        <DialogHeader>
          <DialogTitle>{t.editUpload}</DialogTitle>
          <DialogDescription>{t.places(upload.places)}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="upload-name">{t.name}</Label>
          <Input id="upload-name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="upload-category">{t.category}</Label>
          <Input id="upload-category" value={category} onChange={(event) => setCategory(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium">{t.blocked}</p>
          <p className="text-xs text-muted-foreground">{t.toggle}</p>
          {/* A map has no reading direction: the squares stay left to right in Arabic too */}
          <div dir="ltr" className="mx-auto overflow-auto" style={{ width: columns * TILE * scale || undefined, maxWidth: '100%' }}>
            <div className="relative" style={{ width: columns * TILE * scale || undefined, height: rows * TILE * scale || undefined }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                ref={image}
                src={upload.pictures[0].url}
                alt=""
                style={{ width: size ? size.width * scale : undefined, imageRendering: 'pixelated' }}
                onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              />
              {Array.from({ length: rows }, (_, row) =>
                Array.from({ length: columns }, (_, column) => (
                  <button
                    key={`${row}-${column}`}
                    type="button"
                    aria-pressed={blocked(row, column)}
                    aria-label={t.cell(row + 1, column + 1)}
                    onClick={() => toggle(row, column)}
                    className={cn('absolute border border-white/30', blocked(row, column) && 'bg-red-500/50')}
                    style={{ left: column * TILE * scale, top: row * TILE * scale, width: TILE * scale, height: TILE * scale }}
                  />
                )),
              )}
            </div>
          </div>
        </div>
        {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>{t.cancel}</Button>
          <Button disabled={busy} onClick={save}>
            {busy && <Loader2 aria-hidden="true" className="animate-spin" />}
            {t.save}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
