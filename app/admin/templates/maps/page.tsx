'use client';

/**
 * "Maps people can pick": what "Pick a map" offers, with one tap to hide or show a map, a check that every map still
 * loads, and adding one by its address.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertTriangle, BookOpen, CheckCircle2, DoorOpen, Loader2, MoreHorizontal, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { MapPicture } from '@/components/templates/MapGallery';
import { AddMapDialog, type MapTemplateChoice } from '@/components/templates/AddMapDialog';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import { listMaps, mapLine, type ListedMap, type MapRow } from '@/lib/map-list';
import { fileName, findMissing, readMap } from '@/lib/map-picture';
import { OWN_MAP } from '@/lib/old-map';
import { useWalkThrough } from '@/components/templates/use-walk-through';
import { cn } from '@/lib/utils';
import { LoadError, LoadingRows } from '../../components/ds';

/** What the check found for one map: still looking, every picture loads, or what is wrong. */
type Health = 'checking' | 'good' | { problem: string };

interface Template {
  id: string;
  isActive: boolean;
  visibility: string;
  category: { id: string; name: string };
}

export default function PickableMapsPage() {
  const router = useRouter();
  const replacePage = useReplacePage();
  const [rows, setRows] = useState<MapRow[] | null>(null);
  const [choices, setChoices] = useState<MapTemplateChoice[]>([]);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const [adding, setAdding] = useState(false);
  const [roomsOf, setRoomsOf] = useState<ListedMap | null>(null);
  const [goingBack, setGoingBack] = useState(false);
  const walk = useWalkThrough();
  const [busy, setBusy] = useState<string | null>(null);
  const [health, setHealth] = useState<Record<string, Health>>({});
  const checked = useRef(new Set<string>());

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const me = await authenticatedFetch('/api/auth/me');
      if (!me.ok) return router.push('/admin/login');
      if (!(await me.json()).user?.isSuperAdmin) return replacePage('/admin/templates');
      const [maps, templates] = await Promise.all([
        authenticatedFetch('/api/admin/templates/maps?rooms=1'),
        authenticatedFetch('/api/admin/templates'),
      ]);
      if (!maps.ok || !templates.ok) throw new Error('Failed to load the maps');
      // A map is added to a category through one of its templates: the first that is listed.
      const found = new Map<string, MapTemplateChoice>();
      for (const template of ((await templates.json()).templates ?? []) as Template[]) {
        if (template.isActive && template.visibility === 'public' && !found.has(template.category.id)) {
          found.set(template.category.id, { templateId: template.id, category: template.category.name });
        }
      }
      setChoices([...found.values()]);
      setRows((await maps.json()).maps ?? []);
    } catch {
      setFailed(true);
    }
  }, [router, replacePage]);

  useEffect(() => {
    void load();
  }, [load]);

  const maps = useMemo(() => listMaps(rows ?? []), [rows]);

  // Every map is checked once per visit, one after another, without fetching the pictures themselves.
  useEffect(() => {
    const urls = [...new Set(maps.map((map) => map.mapUrl))].filter((url) => !checked.current.has(url));
    if (!urls.length) return;
    urls.forEach((url) => checked.current.add(url));
    setHealth((current) => ({ ...current, ...Object.fromEntries(urls.map((url) => [url, 'checking' as const])) }));
    void (async () => {
      for (const url of urls) {
        let result: Health;
        try {
          const missing = await findMissing((await readMap(url)).images);
          result = missing.length
            ? { problem: `${missing.length === 1 ? '1 picture does' : `${missing.length} pictures do`} not load: ${missing.slice(0, 3).map(fileName).join(', ')}` }
            : 'good';
        } catch (error) {
          result = { problem: error instanceof Error ? error.message : 'It did not open.' };
        }
        setHealth((current) => ({ ...current, [url]: result }));
      }
    })();
  }, [maps]);

  async function setShown(map: ListedMap, shown: boolean) {
    setBusy(map.key);
    setProblem(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      for (const id of shown ? [map.show] : map.hide) {
        const response = await authenticatedFetch(`/api/admin/templates/maps/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: shown }),
        });
        if (!response.ok) throw new Error('Failed to update the map');
      }
      await load();
    } catch {
      setProblem(`${map.name} could not be ${shown ? 'shown' : 'hidden'}. Try again.`);
    } finally {
      setBusy(null);
    }
  }

  // The way back for the rooms that were moved onto our own copy of the old map.
  async function moveBack() {
    setGoingBack(false);
    setBusy('back');
    setProblem(null);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/templates/maps/old-map', { method: 'DELETE' });
      if (!response.ok) throw new Error((await response.json()).error || 'The rooms could not be moved back.');
      await load();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The rooms could not be moved back.');
    } finally {
      setBusy(null);
    }
  }

  const words = search.trim().toLowerCase();
  const listed = maps.filter((map) => !words || `${map.name} ${map.category} ${map.description ?? ''}`.toLowerCase().includes(words));
  const looking = listed.find((map) => map.key === picked) ?? listed[0];
  const shownCount = maps.filter((map) => map.shown).length;
  const results = maps.map((map) => health[map.mapUrl]);
  const broken = results.filter((result) => typeof result === 'object').length;
  const summary =
    `${shownCount} shown, ${maps.length - shownCount} hidden. ` +
    (results.some((result) => !result || result === 'checking')
      ? 'Checking that they load…'
      : broken
        ? `${broken === 1 ? '1 does' : `${broken} do`} not load fully.`
        : 'All of them load, checked today');

  const look = (map: ListedMap) => {
    const state = health[map.mapUrl];
    return (
      <>
        <MapPicture url={map.previewImageUrl} className="aspect-[16/10] w-full" />
        <div className="grid gap-4 p-5">
          <div className="grid gap-1">
            <h2 className="text-xl font-bold [overflow-wrap:anywhere]">{map.name}</h2>
            {map.description && <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{map.description}</p>}
          </div>
          <ul className="grid gap-2 text-sm">
            <li className="flex items-start gap-3">
              <DoorOpen className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              {map.roomCount === 0 ? 'No rooms use it' : map.roomCount === 1 ? '1 room uses it and keeps it' : `${map.roomCount} rooms use it and keep it`}
            </li>
            <li className="flex items-start gap-3 [overflow-wrap:anywhere]">
              {state === 'good' ? (
                <>
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                  Every picture loads
                </>
              ) : typeof state === 'object' ? (
                <>
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                  {state.problem}
                </>
              ) : (
                <>
                  <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
                  Checking that everything loads
                </>
              )}
            </li>
          </ul>
          <div className="flex flex-wrap gap-2">
            {walk && (
              <Button
                type="button"
                variant="outline"
                className="h-11 flex-1 rounded-full"
                onClick={() => {
                  setProblem(null);
                  walk(map.key, { from: 'check' }).catch((error) =>
                    setProblem(error instanceof Error ? error.message : 'That map could not be opened. Try again.'),
                  );
                }}
              >
                Walk through it
              </Button>
            )}
            <Button type="button" variant="outline" className="h-11 flex-1 rounded-full" disabled={!map.roomCount} onClick={() => setRoomsOf(map)}>
              See the rooms
            </Button>
          </div>
        </div>
      </>
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <h1 className="text-3xl font-bold">Maps people can pick</h1>
          <p className="text-muted-foreground" role="status">{rows ? summary : ' '}</p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="relative min-w-0 flex-1 sm:w-72">
            <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input placeholder="Search" aria-label="Search maps" value={search} onChange={(event) => setSearch(event.target.value)} className="h-11 rounded-full pl-11" />
          </div>
          <Button type="button" className="h-11 gap-2 rounded-full px-5" onClick={() => setAdding(true)} disabled={!rows}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add a map
          </Button>
        </div>
      </div>

      {problem && <p className="text-sm text-destructive" role="alert">{problem}</p>}

      {failed ? (
        <LoadError label="the maps" retry={() => void load()} />
      ) : !rows ? (
        <LoadingRows label="the maps" rows={3} />
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,32%)]">
          <ul className="divide-y overflow-hidden rounded-[18px] border bg-card">
            {listed.length === 0 && <li className="p-4 text-sm text-muted-foreground">No maps match.</li>}
            {listed.map((map) => (
              <li key={map.key} className={cn('flex items-center gap-3 p-3', looking?.key === map.key && 'bg-primary/10')}>
                <button
                  type="button"
                  aria-pressed={looking?.key === map.key}
                  onClick={() => {
                    setPicked(map.key);
                    // On a phone the look rises over the list; on a wide screen it is already beside it.
                    setSheet(!window.matchMedia?.('(min-width: 1024px)').matches);
                  }}
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MapPicture url={map.previewImageUrl} className="h-14 w-20 shrink-0 rounded-lg sm:h-[84px] sm:w-36" />
                  <span className="min-w-0">
                    <span className="block font-bold [overflow-wrap:anywhere]">{map.name}</span>
                    <span className="block text-sm text-muted-foreground [overflow-wrap:anywhere]">{mapLine(map)}</span>
                    {typeof health[map.mapUrl] === 'object' && (
                      <span className="flex items-center gap-1 text-sm text-amber-400">
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                        Does not load fully
                      </span>
                    )}
                  </span>
                </button>
                <span
                  className={cn(
                    'hidden shrink-0 rounded-full px-3 py-1 text-xs font-semibold sm:inline-block',
                    map.shown ? 'bg-emerald-500/10 text-emerald-400' : 'bg-foreground/5 text-muted-foreground',
                  )}
                >
                  {map.shown ? 'Shown' : 'Hidden'}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 shrink-0 rounded-full"
                  aria-label={`${map.shown ? 'Hide' : 'Show'} ${map.name}`}
                  disabled={busy !== null}
                  onClick={() => void setShown(map, !map.shown)}
                >
                  {map.shown ? 'Hide' : 'Show'}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="ghost" className="h-11 w-11 shrink-0 p-0" aria-label={`More for ${map.name}`}>
                      <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem asChild>
                      <Link href={`/admin/templates/maps/${map.key}`}>Edit</Link>
                    </DropdownMenuItem>
                    {map.mapUrl === OWN_MAP && map.roomCount > 0 && (
                      <DropdownMenuItem onSelect={() => setGoingBack(true)}>Move its rooms back to the old page</DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            ))}
          </ul>

          <div className="grid gap-5 lg:sticky lg:top-4">
            {looking && (
              <aside aria-label="Selected map" className="hidden overflow-hidden rounded-[18px] border bg-card lg:block">
                {look(looking)}
              </aside>
            )}
            <div className="grid gap-2 rounded-[18px] border bg-card p-5">
              <h2 className="text-lg font-bold">Adding a map</h2>
              <p className="text-sm text-muted-foreground">
                Paste its address. Universe takes the picture and checks that everything loads. Then you pick a category.
              </p>
              <Link href="/admin/templates/maps/guide" className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-violet-300 hover:underline">
                <BookOpen className="h-4 w-4" aria-hidden="true" />
                How to design a good map
              </Link>
            </div>
          </div>
        </div>
      )}

      <Sheet open={sheet && !!looking} onOpenChange={setSheet}>
        <SheetContent
          side="bottom"
          className="max-h-[88dvh] overflow-y-auto rounded-t-3xl p-0 [&>button]:z-10 [&>button]:grid [&>button]:h-11 [&>button]:w-11 [&>button]:place-items-center [&>button]:rounded-full [&>button]:bg-black/60 [&>button]:text-white [&>button]:opacity-100"
          aria-describedby={undefined}
        >
          {looking && (
            <>
              <SheetTitle className="sr-only">{looking.name}</SheetTitle>
              {look(looking)}
            </>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={!!roomsOf} onOpenChange={(open) => !open && setRoomsOf(null)}>
        <DialogContent className="max-h-[80dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Rooms on {roomsOf?.name}</DialogTitle>
            <DialogDescription>They keep it, whether it is shown or hidden.</DialogDescription>
          </DialogHeader>
          <ul className="grid gap-1">
            {roomsOf?.rooms.map((room) => (
              <li key={room.id}>
                <Link href={`/admin/rooms/${room.id}`} className="block rounded-lg px-3 py-2 hover:bg-muted">
                  <span className="block font-semibold [overflow-wrap:anywhere]">{room.name}</span>
                  <span className="block text-sm text-muted-foreground [overflow-wrap:anywhere]">
                    {room.world.universe.name} › {room.world.name}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>

      <Dialog open={goingBack} onOpenChange={setGoingBack}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Move the rooms back?</DialogTitle>
            <DialogDescription>
              They open the old map on the outside page again, and stay there. They look the same either way.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" className="h-11" onClick={() => setGoingBack(false)}>Cancel</Button>
            <Button type="button" className="h-11" onClick={() => void moveBack()}>Move them back</Button>
          </div>
        </DialogContent>
      </Dialog>

      <AddMapDialog
        open={adding}
        onOpenChange={setAdding}
        choices={choices}
        onAdded={() => void load()}
      />
    </div>
  );
}
