'use client';

/**
 * "Pick a map": every map a new room can start from, shown by what the room is for. Pick one to look at it, walk
 * through it, or use it. On a wide screen the look sits beside the maps; on a phone it rises from the bottom.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ChevronLeft, Lock, Map as MapIcon, MonitorSmartphone, PersonStanding, Ruler, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { useOwnBack } from '@/app/admin/orbit-frame-context';
import { LoadError, LoadingRows } from '@/app/admin/components/ds';
import { cn } from '@/lib/utils';

export interface GalleryMap {
  id: string;
  name: string;
  tagline: string | null;
  description: string | null;
  mapUrl: string;
  previewImageUrl: string | null;
  sizeLabel: string | null;
  category: { slug: string; name: string };
}

const WIDE = '(min-width: 1024px)';

function useWide(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia?.(WIDE);
      query?.addEventListener('change', changed);
      return () => query?.removeEventListener('change', changed);
    },
    () => window.matchMedia?.(WIDE).matches ?? false,
    () => false,
  );
}

/** A map's picture, or a plain tile when it has none or it does not load: never a broken image. */
export function MapPicture({ url, className, imageClassName }: { url: string | null; className?: string; imageClassName?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className={cn('relative block overflow-hidden bg-muted', className)}>
      {url && failed !== url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt=""
          loading="lazy"
          className={cn('h-full w-full object-cover', imageClassName)}
          onError={() => setFailed(url)}
        />
      ) : (
        <span className="grid h-full w-full place-items-center">
          <MapIcon className="h-7 w-7 text-muted-foreground" aria-hidden="true" />
        </span>
      )}
    </span>
  );
}

function Look({ map, onUse, onTry }: { map: GalleryMap; onUse: (map: GalleryMap) => void; onTry?: (map: GalleryMap) => void }) {
  const [close, setClose] = useState(false);
  return (
    <>
      <div className="relative">
        <MapPicture url={map.previewImageUrl} className="aspect-[16/10] w-full" imageClassName={close ? 'scale-[2]' : undefined} />
        {map.previewImageUrl && (
          <div className="absolute bottom-3 left-3 flex gap-2" role="group" aria-label="Views">
            {[false, true].map((closeUp) => (
              <button
                key={String(closeUp)}
                type="button"
                aria-label={closeUp ? 'Close up' : 'Whole map'}
                aria-pressed={close === closeUp}
                onClick={() => setClose(closeUp)}
                className={cn(
                  'h-11 w-16 overflow-hidden rounded-lg border-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  close === closeUp ? 'border-white' : 'border-white/30',
                )}
              >
                <MapPicture url={map.previewImageUrl} className="h-full w-full" imageClassName={closeUp ? 'scale-[2]' : undefined} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="grid gap-4 p-5 sm:p-6">
        <div className="grid gap-1">
          <h2 className="text-2xl font-bold [overflow-wrap:anywhere]">{map.name}</h2>
          {map.description && <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{map.description}</p>}
        </div>
        <ul className="grid gap-2 text-sm">
          {map.sizeLabel && (
            <li className="flex items-center gap-3">
              <Ruler className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              {map.sizeLabel.charAt(0).toUpperCase() + map.sizeLabel.slice(1).toLowerCase()} size
            </li>
          )}
          <li className="flex items-center gap-3">
            <MonitorSmartphone className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            Works on computer and phone
          </li>
          <li className="flex items-center gap-3">
            <Lock className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            Starts with only the people you invite
          </li>
        </ul>
        <div className="grid gap-2">
          <Button type="button" className="h-12 rounded-full" onClick={() => onUse(map)}>
            Use {map.name}
          </Button>
          {onTry && (
            <Button type="button" variant="outline" className="h-12 gap-2 rounded-full" onClick={() => onTry(map)}>
              <PersonStanding className="h-4 w-4" aria-hidden="true" />
              Walk through it first
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

export function MapGallery({
  onBack,
  onUse,
  onOwnMap,
  onTry,
}: {
  onBack: () => void;
  onUse: (map: GalleryMap) => void;
  onOwnMap: () => void;
  onTry?: (map: GalleryMap) => void;
}) {
  const [maps, setMaps] = useState<GalleryMap[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('all');
  const [picked, setPicked] = useState<string | null>(null);
  const wide = useWide();
  const inShell = useOwnBack('New room', onBack);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const response = await fetch('/api/templates/gallery');
      if (!response.ok) throw new Error('Failed to load the maps');
      const data = await response.json();
      setMaps(data.maps || []);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const categories = [...new Map((maps ?? []).map((map) => [map.category.slug, map.category.name]))];
  const words = search.trim().toLowerCase();
  const shown = (maps ?? []).filter(
    (map) =>
      (category === 'all' || map.category.slug === category) &&
      (!words || [map.name, map.tagline, map.description, map.category.name].some((text) => text?.toLowerCase().includes(words))),
  );
  // A wide screen always has one to look at; a phone only the one tapped.
  const looking = shown.find((map) => map.id === picked) ?? (wide ? shown[0] : undefined);
  const chip = (slug: string, name: string) => (
    <Button
      key={slug}
      type="button"
      variant={category === slug ? 'default' : 'outline'}
      aria-pressed={category === slug}
      className="h-11 shrink-0 rounded-full px-5"
      onClick={() => setCategory(slug)}
    >
      {name}
    </Button>
  );

  return (
    <div className="space-y-5">
      {!inShell && (
        <Button type="button" variant="outline" className="h-11 gap-1 rounded-full pr-5" onClick={onBack}>
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          New room
        </Button>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <h1 className="text-3xl font-bold">Pick a map</h1>
          <p className="text-muted-foreground">You can build on it and change it later.</p>
        </div>
        <div className="relative w-full sm:w-80">
          <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            placeholder="Search maps"
            aria-label="Search maps"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-11 rounded-full pl-11"
          />
        </div>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1 sm:flex-wrap" role="group" aria-label="What the room is for">
        {chip('all', 'All')}
        {categories.map(([slug, name]) => chip(slug, name))}
        <Button type="button" variant="outline" className="h-11 shrink-0 rounded-full px-5" onClick={onOwnMap}>
          Your own map
        </Button>
      </div>

      {failed ? (
        <LoadError label="the maps" retry={() => void load()} />
      ) : !maps ? (
        <LoadingRows label="the maps" rows={3} />
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(320px,32%)]">
          {shown.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">No maps match. Try another word or another filter.</p>
          ) : (
            <ul className="grid grid-cols-2 gap-3 xl:grid-cols-3">
              {shown.map((map) => (
                <li key={map.id} className="min-w-0">
                  <button
                    type="button"
                    aria-pressed={looking?.id === map.id}
                    onClick={() => setPicked(map.id)}
                    className={cn(
                      'block h-full w-full overflow-hidden rounded-[18px] border-2 bg-card text-left outline-none transition-colors hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring',
                      looking?.id === map.id && 'border-violet-400 hover:border-violet-400',
                    )}
                  >
                    <MapPicture url={map.previewImageUrl} className="aspect-[16/10] w-full" />
                    <span className="block p-3 sm:px-4">
                      <span className="block text-sm font-bold [overflow-wrap:anywhere] sm:text-base">{map.name}</span>
                      {map.tagline && (
                        <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere] sm:text-sm">{map.tagline}</span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {wide && looking && (
            <aside aria-label="Selected map" className="sticky top-4 overflow-hidden rounded-[18px] border bg-card">
              <Look key={looking.id} map={looking} onUse={onUse} onTry={onTry} />
            </aside>
          )}
        </div>
      )}

      <Sheet open={!wide && !!looking} onOpenChange={(open) => !open && setPicked(null)}>
        {/* The sheet's close button sits over the picture, so it gets a plate of its own. */}
        <SheetContent
          side="bottom"
          className="max-h-[88dvh] overflow-y-auto rounded-t-3xl p-0 [&>button]:z-10 [&>button]:grid [&>button]:h-11 [&>button]:w-11 [&>button]:place-items-center [&>button]:rounded-full [&>button]:bg-black/60 [&>button]:text-white [&>button]:opacity-100"
          aria-describedby={undefined}
        >
          {!wide && looking && (
            <>
              <SheetTitle className="sr-only">{looking.name}</SheetTitle>
              <Look key={looking.id} map={looking} onUse={onUse} onTry={onTry} />
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
