'use client';

/**
 * The maps a new room can start from, shown by what the room is for. "New room" shows them as a grid to pick from;
 * "Look closer" shows one large, with its details and a walk through it.
 */

import { useState, useSyncExternalStore } from 'react';
import { Check, Eye, Link2, Lock, Map as MapIcon, MonitorSmartphone, PersonStanding, Ruler, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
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
            Starts with members only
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

const CARD =
  'block h-full w-full overflow-hidden rounded-[18px] border-2 bg-card text-left outline-none transition-colors hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring';
const PICKED = 'border-violet-400 hover:border-violet-400';

/**
 * Search, what the room is for, and every map with its picture. One is picked at a time, or "your own map" (`chosen`
 * null). A purpose with no map is not offered.
 */
export function MapGrid({
  maps,
  chosen,
  onChoose,
  onOwnMap,
  onTry,
}: {
  maps: GalleryMap[];
  chosen: string | null;
  onChoose: (map: GalleryMap) => void;
  onOwnMap: () => void;
  onTry?: (map: GalleryMap) => void;
}) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('all');
  const [looking, setLooking] = useState<GalleryMap | null>(null);
  const wide = useWide();

  const categories = [...new Map(maps.map((map) => [map.category.slug, map.category.name]))];
  const words = search.trim().toLowerCase();
  const shown = maps.filter(
    (map) =>
      (category === 'all' || map.category.slug === category) &&
      (!words || [map.name, map.tagline, map.description, map.category.name].some((text) => text?.toLowerCase().includes(words))),
  );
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-64">
          <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            placeholder="Search maps"
            aria-label="Search maps"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            // Enter would send the whole form: the room is made only with its own button.
            onKeyDown={(event) => event.key === 'Enter' && event.preventDefault()}
            className="h-11 rounded-full pl-11"
          />
        </div>
        <div className="flex max-w-full gap-2 overflow-x-auto pb-1 sm:flex-wrap" role="group" aria-label="What the room is for">
          {chip('all', 'All')}
          {categories.map(([slug, name]) => chip(slug, name))}
        </div>
      </div>

      {shown.length === 0 && <p className="py-2 text-sm text-muted-foreground">No maps match. Try another word or another filter.</p>}
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {shown.map((map) => (
          <li key={map.id} className="relative min-w-0">
            <button type="button" aria-pressed={chosen === map.id} onClick={() => onChoose(map)} className={cn(CARD, chosen === map.id && PICKED)}>
              <MapPicture url={map.previewImageUrl} className="aspect-[16/10] w-full" />
              <span className="block p-3 sm:px-4">
                <span className="block text-sm font-bold [overflow-wrap:anywhere] sm:text-base">{map.name}</span>
                {map.tagline && (
                  <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere] sm:text-sm">{map.tagline}</span>
                )}
              </span>
            </button>
            {chosen === map.id && (
              <>
                <span className="pointer-events-none absolute right-2 top-2 grid h-7 w-7 place-items-center rounded-full bg-white text-black">
                  <Check className="h-4 w-4" strokeWidth={3} aria-hidden="true" />
                </span>
                <button
                  type="button"
                  aria-label={`Look closer at ${map.name}`}
                  onClick={() => setLooking(map)}
                  className="absolute left-2 top-2 grid h-11 w-11 place-items-center rounded-full bg-black/60 text-white outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Eye className="h-5 w-5" aria-hidden="true" />
                </button>
              </>
            )}
          </li>
        ))}
        <li className="min-w-0">
          <button type="button" aria-pressed={chosen === null} onClick={onOwnMap} className={cn(CARD, 'border-dashed', chosen === null && PICKED)}>
            <span className="grid aspect-[16/10] w-full place-items-center">
              <Link2 className="h-7 w-7 text-muted-foreground" aria-hidden="true" />
            </span>
            <span className="block p-3 sm:px-4">
              <span className="block text-sm font-bold sm:text-base">Your own map</span>
              <span className="block text-xs text-muted-foreground sm:text-sm">Paste a map link</span>
            </span>
          </button>
        </li>
      </ul>

      <Sheet open={!!looking} onOpenChange={(open) => !open && setLooking(null)}>
        {/* The sheet's close button sits over the picture, so it gets a plate of its own. */}
        <SheetContent
          side={wide ? 'right' : 'bottom'}
          className={cn(
            'overflow-y-auto p-0 [&>button]:z-10 [&>button]:grid [&>button]:h-11 [&>button]:w-11 [&>button]:place-items-center [&>button]:rounded-full [&>button]:bg-black/60 [&>button]:text-white [&>button]:opacity-100',
            wide ? 'w-full sm:max-w-md' : 'max-h-[88dvh] rounded-t-3xl',
          )}
          aria-describedby={undefined}
        >
          {looking && (
            <>
              <SheetTitle className="sr-only">{looking.name}</SheetTitle>
              <Look
                key={looking.id}
                map={looking}
                onUse={(map) => {
                  setLooking(null);
                  onChoose(map);
                }}
                onTry={onTry}
              />
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
