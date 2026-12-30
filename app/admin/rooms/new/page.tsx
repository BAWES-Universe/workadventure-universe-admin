'use client';

import { useState, useEffect, Suspense, useMemo, useCallback, useContext, type ReactNode } from 'react';
import { DraftNotice } from '../../components/draft-notice';
import { useDraft } from '../../hooks/use-draft';
import { InContext, LoadError, LoadingRows, PageHeader } from '../../components/ds';
import { FORM_DRAFT_VERSION, addressFromName, scopedDraftKey, upgradeFormDraft } from '@/lib/drafts';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertCircle, ChevronDown, Loader2 } from 'lucide-react';
import { useWalkThrough, WALKED_FROM_KEY } from '@/components/templates/use-walk-through';
import { MapGrid, type GalleryMap } from '@/components/templates/MapGallery';
import { WorkAdventureContext } from '@/app/admin/workadventure-context';
import { useReplacePage } from '@/app/admin/orbit-frame-context';

interface World {
  id: string;
  name: string;
  slug?: string;
  universe: {
    id: string;
    name: string;
    slug?: string;
  };
}

type MapMode = 'template' | 'custom';

// What was typed survives leaving the page. The world comes from where you came from, so it isn't kept, unless it was
// picked here from several. Version 2 also remembers the map choice (template or custom, and which template map) and
// whether the address was edited by hand.
const BASE_ROOM_DRAFT = {
  v: FORM_DRAFT_VERSION,
  slug: '',
  name: '',
  description: '',
  mapUrl: '',
  // A new place starts with members only. Opening it up is the person's own choice.
  isPublic: false,
  privateFirst: true,
  addressEdited: false,
  mapMode: 'template' as MapMode,
  templateMapId: null as string | null,
  worldId: '',
};
type RoomDraft = typeof BASE_ROOM_DRAFT;

/** A saved room draft, of any version, in the current shape. A version 1 draft with a map URL was a custom map. */
function upgradeRoomDraft(saved: unknown, empty: RoomDraft): RoomDraft | null {
  const draft = upgradeFormDraft(saved, empty);
  if (!draft) return null;
  const old = saved as Record<string, unknown>;
  if (typeof old.mapMode !== 'string') {
    draft.mapMode = typeof old.mapUrl === 'string' && old.mapUrl.trim() !== '' ? 'custom' : 'template';
  }
  if (draft.mapMode !== 'custom') draft.mapMode = 'template';
  // A draft kept from when new rooms started public never held a choice to open it up.
  if (old.privateFirst !== true) draft.isPublic = false;
  draft.privateFirst = true;
  return draft;
}

function NewRoomPageContent() {
  const router = useRouter();
  const replacePage = useReplacePage();
  const searchParams = useSearchParams();
  const worldIdParam = searchParams.get('worldId');
  const templateMapIdParam = searchParams.get('templateMapId');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [worlds, setWorlds] = useState<World[]>([]);
  const [worldsStatus, setWorldsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [worldDetails, setWorldDetails] = useState<World | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [maps, setMaps] = useState<GalleryMap[] | null>(null);
  const [mapsFailed, setMapsFailed] = useState(false);
  // A map picked elsewhere (the template pages) that the public list does not carry.
  const [extraMap, setExtraMap] = useState<GalleryMap | null>(null);
  // Until the name is typed it is the map's own.
  const [nameEdited, setNameEdited] = useState(false);
  const walk = useWalkThrough();
  const game = useContext(WorkAdventureContext);

  const [formData, setFormData] = useState({
    worldId: worldIdParam || '',
    slug: '',
    name: '',
    description: '',
    mapUrl: '',
    templateMapId: templateMapIdParam || null as string | null,
    isPublic: false,
    addressEdited: false,
    mapMode: 'template' as MapMode,
  });

  const useTemplate = formData.mapMode === 'template';

  // A template map in the address is where the form starts, so it isn't a draft on its own.
  const emptyDraft = useMemo(() => ({ ...BASE_ROOM_DRAFT, templateMapId: templateMapIdParam }), [templateMapIdParam]);
  // A world picked here from several is part of the draft; the one from the address, or the only one, isn't.
  const keepsWorld = formData.worldId !== worldIdParam && worlds.length !== 1;
  const draftFields = useMemo(
    () => ({
      v: FORM_DRAFT_VERSION,
      slug: formData.addressEdited ? formData.slug : '',
      name: formData.name,
      description: formData.description,
      // A template's map URL comes from the template, so only a custom one is kept.
      mapUrl: formData.mapMode === 'custom' ? formData.mapUrl : '',
      isPublic: formData.isPublic,
      privateFirst: true,
      addressEdited: formData.addressEdited,
      mapMode: formData.mapMode,
      templateMapId: formData.mapMode === 'template' ? formData.templateMapId : null,
      worldId: keepsWorld ? formData.worldId : '',
    }),
    [formData.slug, formData.name, formData.description, formData.mapUrl, formData.isPublic, formData.addressEdited, formData.mapMode, formData.templateMapId, formData.worldId, keepsWorld],
  );
  const { discard: discardDraft, restored: draftRestored, revert: revertDraft } = useDraft(
    scopedDraftKey('room.new', worldIdParam),
    draftFields,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ({ v, privateFirst, worldId, mapMode, templateMapId, mapUrl, ...draft }) =>
      setFormData((prev) => {
        // A template map in the address wins over the draft's map choice.
        const custom = !templateMapIdParam && mapMode === 'custom';
        const mapId = templateMapIdParam || (custom ? null : templateMapId);
        return {
          ...prev,
          ...draft,
          worldId: worldId || worldIdParam || prev.worldId,
          mapMode: custom ? 'custom' : 'template',
          templateMapId: mapId,
          mapUrl: custom ? mapUrl : '',
        };
      }),
    emptyDraft,
    true,
    (saved) => upgradeRoomDraft(saved, emptyDraft),
  );

  const fetchMaps = useCallback(async () => {
    setMapsFailed(false);
    try {
      const response = await fetch('/api/templates/gallery');
      if (!response.ok) throw new Error('Failed to load the maps');
      setMaps((await response.json()).maps || []);
    } catch {
      setMapsFailed(true);
    }
  }, []);

  useEffect(() => {
    checkAuth();
    void fetchWorlds();
    void fetchMaps();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The world in the address: loading, then ready or failed (with Try again), never silently missing.
  const [worldDetailsStatus, setWorldDetailsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const fetchWorldDetails = useCallback(async () => {
    if (!worldIdParam) return;
    setWorldDetailsStatus('loading');
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/worlds/${worldIdParam}`);
      if (!response.ok) throw new Error('Failed to load the world');
      const data = await response.json();
      setWorldDetails(data);
      // A world already picked over the one in the address stays picked.
      setFormData(prev => (prev.worldId && prev.worldId !== worldIdParam ? prev : { ...prev, worldId: data.id }));
      setWorldDetailsStatus('ready');
    } catch {
      setWorldDetailsStatus('error');
    }
  }, [worldIdParam]);

  useEffect(() => {
    void fetchWorldDetails();
  }, [fetchWorldDetails]);

  // The only world is chosen for you; a choice you can't use any more goes back to the address's world, or to none.
  useEffect(() => {
    if (worldsStatus !== 'ready') return;
    setFormData((prev) => {
      if (prev.worldId === worldIdParam || worlds.some((world) => world.id === prev.worldId)) return prev;
      const worldId = worldIdParam || (worlds.length === 1 ? worlds[0].id : '');
      return prev.worldId === worldId ? prev : { ...prev, worldId };
    });
  }, [worlds, worldsStatus, worldIdParam]);

  // The map asked for, else the first on the list, so a name is all a room still needs.
  const listed = maps && extraMap && !maps.some((map) => map.id === extraMap.id) ? [extraMap, ...maps] : maps;
  const wantedId = useTemplate ? formData.templateMapId : null;
  const chosen = useTemplate ? ((wantedId ? listed?.find((map) => map.id === wantedId) : listed?.[0]) ?? null) : null;

  // A map that is not on the public list is asked for by itself; one that is gone is forgotten.
  useEffect(() => {
    if (!maps || !wantedId || maps.some((map) => map.id === wantedId) || extraMap?.id === wantedId) return;
    let dropped = false;
    void (async () => {
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch(`/api/admin/templates/maps/${wantedId}`);
        const map = response.ok ? (await response.json()).map : null;
        if (!map) throw new Error('That map is no longer listed');
        if (!dropped) {
          setExtraMap({
            id: map.id,
            name: map.name,
            tagline: map.tagline ?? null,
            description: map.description ?? null,
            mapUrl: map.mapUrl,
            previewImageUrl: map.previewImageUrl ?? null,
            sizeLabel: map.sizeLabel ?? null,
            category: { slug: map.template?.category?.slug ?? 'other', name: map.template?.category?.name ?? 'Other' },
          });
        }
      } catch (err) {
        console.error('Failed to load template map:', err);
        if (!dropped) setFormData((prev) => (prev.templateMapId === wantedId ? { ...prev, templateMapId: null } : prev));
      }
    })();
    // Another map picked meanwhile stays.
    return () => {
      dropped = true;
    };
  }, [maps, wantedId, extraMap]);

  async function checkAuth() {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/auth/me');
      if (!response.ok) {
        router.push('/admin/login');
        return;
      }
    } catch {
      router.push('/admin/login');
    }
  }

  async function fetchWorlds() {
    setWorldsStatus('loading');
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      // Rooms can be created in worlds whose universe you own or where you're an admin: the same rule the API applies.
      const response = await authenticatedFetch('/api/admin/worlds/managed');
      if (!response.ok) throw new Error('Failed to load worlds');
      const data = await response.json();
      setWorlds(data.worlds || []);
      setWorldsStatus('ready');
    } catch {
      setWorldsStatus('error');
    }
  }

  function chooseMap(map: GalleryMap) {
    setError(null);
    setFormData((prev) => ({ ...prev, mapMode: 'template', templateMapId: map.id }));
  }

  function chooseOwnMap() {
    setError(null);
    setFormData((prev) => ({ ...prev, mapMode: 'custom', templateMapId: null }));
  }

  function walkThrough(map: GalleryMap) {
    // Coming back lands on this form, with this map picked.
    chooseMap(map);
    try {
      sessionStorage.setItem(WALKED_FROM_KEY, worldIdParam ?? '');
    } catch {
      // Without tab storage, coming back asks for the world again.
    }
    walk?.(map.id, { worldId: formData.worldId || undefined }).catch((cause) => {
      setError(cause instanceof Error ? cause.message : 'That map could not be opened. Try again.');
    });
  }

  const name = nameEdited || formData.name ? formData.name : (chosen?.name ?? '');
  // The address follows the name until it's edited by hand. A name with no letters an address can hold borrows the map's.
  const slug = formData.addressEdited ? formData.slug : addressFromName(name) || addressFromName(chosen?.name ?? '') || 'room';

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    if (!formData.worldId && worlds.length > 0) {
      setError('Choose the world this room belongs to.');
      return;
    }
    if (useTemplate && !chosen) {
      setError('Pick a map.');
      return;
    }
    if (!useTemplate && !formData.mapUrl.trim()) {
      setError('Paste the link to your map.');
      return;
    }
    if (!name.trim()) {
      setError('Give the room a name.');
      return;
    }
    if (!slug) {
      setError('Give the room an address, under More options.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');

      // Nowhere to build yet: a universe and a world of their own are made with the room.
      let worldId = formData.worldId;
      if (!worldId) {
        const response = await authenticatedFetch('/api/admin/worlds/own', { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Your place could not be made. Try again.');
        worldId = data.world.id;
        setWorlds([data.world]);
        setFormData((prev) => ({ ...prev, worldId }));
      }

      let room: { id: string; slug: string; world?: { slug: string; universe: { slug: string } } } | null = null;
      // An address nobody typed steps aside for one that is taken: lantern-souk, then lantern-souk-2.
      for (let n = 1; !room; n += 1) {
        const response = await authenticatedFetch('/api/admin/rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worldId,
            slug: n === 1 ? slug : `${slug.slice(0, 96)}-${n}`,
            name: name.trim(),
            description: formData.description || null,
            isPublic: formData.isPublic,
            // A listed map's address comes from the list.
            ...(chosen ? { templateMapId: chosen.id } : { mapUrl: formData.mapUrl.trim() }),
          }),
        });
        if (response.ok) {
          room = await response.json();
          break;
        }
        const data = await response.json().catch(() => ({}));
        if (response.status !== 409 || formData.addressEdited || n >= 9) {
          throw new Error(data.message || data.error || 'Failed to create room');
        }
      }

      discardDraft();
      replacePage(`/admin/rooms/${room!.id}`);
      // In the game, walk straight in. Outside it there is nowhere to walk, and the room's page shows.
      if (game?.wa && room!.world) {
        const path = [room!.world.universe.slug, room!.world.slug, room!.slug].map(encodeURIComponent).join('/');
        game.navigateToRoom(`/@/${path}`).catch((cause) => console.error('[NewRoom] Could not walk in:', cause));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create room');
    } finally {
      setLoading(false);
    }
  }

  // Where it can go: the worlds you run, and the one the page came from even if it is not on that list.
  const choices = worldDetails && !worlds.some((world) => world.id === worldDetails.id) ? [worldDetails, ...worlds] : worlds;
  const selectedWorld = choices.find((world) => world.id === formData.worldId);
  // The map and the form only once it is known where the room can go: not while loading, and not after a failure.
  const worldKnown = worldIdParam ? worldDetailsStatus === 'ready' : worldsStatus === 'ready';
  const pill =
    'h-11 w-full min-w-0 appearance-none truncate rounded-full border border-input bg-background pl-4 pr-10 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring';

  return (
    <div className="space-y-5">
      <PageHeader
        kind="room"
        title="New room"
        context={
          selectedWorld ? (
            <InContext
              parts={[
                { label: selectedWorld.universe.name, href: `/admin/universes/${selectedWorld.universe.id}`, kind: 'universe' },
                { label: selectedWorld.name, href: `/admin/worlds/${selectedWorld.id}`, kind: 'world' },
              ]}
            />
          ) : (
            <span>Pick a map, name it, walk in.</span>
          )
        }
      />

      {!worldIdParam && worldsStatus === 'loading' && <LoadingRows label="your worlds" />}
      {!worldIdParam && worldsStatus === 'error' && <LoadError label="your worlds" retry={fetchWorlds} />}
      {worldIdParam && worldDetailsStatus === 'loading' && <LoadingRows label="the world" rows={1} />}
      {worldIdParam && worldDetailsStatus === 'error' && <LoadError label="the world" retry={() => void fetchWorldDetails()} />}

      {worldKnown && (
        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          {mapsFailed ? (
            <LoadError label="the maps" retry={() => void fetchMaps()} />
          ) : !listed ? (
            <LoadingRows label="the maps" rows={3} />
          ) : (
            <MapGrid
              maps={listed}
              chosen={useTemplate ? (chosen?.id ?? wantedId ?? '') : null}
              onChoose={chooseMap}
              onOwnMap={chooseOwnMap}
              onTry={walk && formData.worldId ? walkThrough : undefined}
            />
          )}

          <div className="sticky bottom-0 z-20 -mx-1 space-y-3 rounded-t-3xl border bg-card/95 p-4 shadow-lg backdrop-blur sm:bottom-4 sm:mx-0 sm:rounded-3xl sm:p-3">
            {draftRestored && (
              <DraftNotice
                onDiscard={() => {
                  setNameEdited(false);
                  revertDraft();
                }}
              />
            )}
            {error && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>Error</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {!useTemplate && (
              <Input
                id="mapUrl"
                type="url"
                aria-label="Map link"
                className="h-11"
                value={formData.mapUrl}
                onChange={(e) => setFormData((prev) => ({ ...prev, mapUrl: e.target.value }))}
                placeholder="Paste a map link, like https://example.com/map.tmj"
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="name"
                aria-label="Room name"
                maxLength={200}
                className="h-11 min-w-0 basis-full sm:flex-1 sm:basis-48"
                value={name}
                onChange={(e) => {
                  setNameEdited(true);
                  setFormData((prev) => ({ ...prev, name: e.target.value }));
                }}
                placeholder="Room name"
              />
              {choices.length > 1 && (
                <span className="relative block min-w-0 basis-full sm:basis-56">
                  <select
                    aria-label="Where it goes"
                    className={pill}
                    value={formData.worldId}
                    onChange={(e) => setFormData((prev) => ({ ...prev, worldId: e.target.value }))}
                  >
                    <option value="" disabled>
                      Choose a world
                    </option>
                    {choices.map((world) => (
                      <option key={world.id} value={world.id}>
                        {world.universe.name} › {world.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2" aria-hidden="true" />
                </span>
              )}
              <span className="relative block min-w-0 flex-1 sm:w-48 sm:flex-none">
                <select
                  aria-label="Who can enter"
                  className={pill}
                  value={formData.isPublic ? 'anyone' : 'members'}
                  onChange={(e) => setFormData((prev) => ({ ...prev, isPublic: e.target.value === 'anyone' }))}
                >
                  <option value="members">Members only</option>
                  <option value="anyone">Anyone can enter</option>
                </select>
                <ChevronDown className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2" aria-hidden="true" />
              </span>
              <Button type="button" variant="ghost" className="h-11" onClick={() => setMoreOpen(true)}>
                More options
              </Button>
              <Button
                type="submit"
                className="h-12 w-full rounded-full px-6 sm:ml-auto sm:h-11 sm:w-auto"
                disabled={loading || (useTemplate && !chosen)}
              >
                {loading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Creating...
                  </>
                ) : game?.wa ? (
                  'Create and walk in'
                ) : (
                  'Create room'
                )}
              </Button>
            </div>
            {formData.isPublic && (
              <p className="text-xs text-muted-foreground">Anyone can enter, if its world and universe are public too.</p>
            )}
          </div>
        </form>
      )}

      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <SheetContent side="bottom" className="max-h-[88dvh] overflow-y-auto rounded-t-3xl sm:mx-auto sm:max-w-lg" aria-describedby={undefined}>
          <SheetHeader>
            <SheetTitle>More options</SheetTitle>
          </SheetHeader>
          <div className="space-y-4 p-4">
            <div className="space-y-2">
              <Label htmlFor="description">Description</Label>
              <Textarea
                id="description"
                rows={3}
                value={formData.description}
                onChange={(e) => setFormData((prev) => ({ ...prev, description: e.target.value }))}
                placeholder="A brief description of this room"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="slug">Address</Label>
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                Opens at{' '}
                <code className="rounded bg-muted px-1 text-foreground">
                  /@/{selectedWorld?.universe.slug || 'universe'}/{selectedWorld?.slug || 'world'}/{slug}
                </code>
              </p>
              <Input
                id="slug"
                className="h-11"
                value={formData.addressEdited ? formData.slug : slug}
                onChange={(e) => {
                  const typed = e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
                  setFormData((prev) => ({ ...prev, slug: typed, addressEdited: true }));
                }}
              />
              <p className="text-xs text-muted-foreground">Lowercase letters, numbers and dashes. Must be unique within the world.</p>
            </div>
            <Button type="button" className="h-11 w-full rounded-full" onClick={() => setMoreOpen(false)}>
              Done
            </Button>
            <Button type="button" variant="ghost" className="h-11 w-full" asChild>
              <Link href={formData.worldId ? `/admin/worlds/${formData.worldId}` : '/admin'} onClick={discardDraft}>
                Cancel this room
              </Link>
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** Coming back from a walk-through: the same form as before, in the world its address named. */
function AfterWalking({ children }: { children: ReactNode }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const walked = searchParams.get('walked') !== null && !searchParams.get('worldId');
  useEffect(() => {
    if (!walked) return;
    let worldId = '';
    try {
      worldId = sessionStorage.getItem(WALKED_FROM_KEY) ?? '';
    } catch {
      // Nothing kept: the page asks for the world.
    }
    const params = new URLSearchParams(searchParams.toString());
    if (worldId) params.set('worldId', worldId);
    else params.delete('walked');
    router.replace(`/admin/rooms/new?${params}`);
  }, [walked, router, searchParams]);
  return walked ? null : <>{children}</>;
}

export default function NewRoomPage() {
  return (
    <Suspense fallback={
      <div className="space-y-8">
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      </div>
    }>
      <AfterWalking>
        <NewRoomPageContent />
      </AfterWalking>
    </Suspense>
  );
}
