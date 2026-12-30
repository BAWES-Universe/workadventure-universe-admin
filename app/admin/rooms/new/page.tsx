'use client';

import { useState, useEffect, useRef, Suspense, useMemo, useCallback, type ReactNode } from 'react';
import { DraftNotice } from '../../components/draft-notice';
import { useDraft } from '../../hooks/use-draft';
import { EmptyCard, InContext, KindIcon, LoadError, LoadingRows, PageHeader, Place, SectionHeader, SettingSwitch, Settings } from '../../components/ds';
import { FORM_DRAFT_VERSION, addressFromName, scopedDraftKey, upgradeFormDraft } from '@/lib/drafts';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertCircle, Loader2 } from 'lucide-react';
import { useWalkThrough, WALKED_FROM_KEY } from '@/components/templates/use-walk-through';
import { MapGallery, MapPicture, type GalleryMap } from '@/components/templates/MapGallery';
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
  const [addressOpen, setAddressOpen] = useState(false);
  const slugInput = useRef<HTMLInputElement>(null);

  // "Pick a map" opens by itself when the world is already settled and there is no map yet; after that, or once a
  // world has been picked here from several, only when asked for.
  // "Back to maps", after walking through one, opens it again.
  const [gallery, setGallery] = useState<'auto' | 'open' | 'closed'>(searchParams.get('pick') ? 'open' : 'auto');
  const walk = useWalkThrough();
  const [selectedMapId, setSelectedMapId] = useState<string | null>(templateMapIdParam);
  const [, setSelectedMapUrl] = useState<string | null>(null);
  const [selectedMapPreviewImageUrl, setSelectedMapPreviewImageUrl] = useState<string | null>(null);
  const [selectedMapName, setSelectedMapName] = useState<string | null>(null);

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
  function setUseTemplate(value: boolean) {
    setFormData((prev) => ({ ...prev, mapMode: value ? 'template' : 'custom' }));
  }

  // A template map in the address is where the form starts, so it isn't a draft on its own.
  const emptyDraft = useMemo(() => ({ ...BASE_ROOM_DRAFT, templateMapId: templateMapIdParam }), [templateMapIdParam]);
  // A world picked here from several is part of the draft; one from the address, or the only one, isn't.
  const keepsWorld = !worldIdParam && worlds.length !== 1;
  const draftFields = useMemo(
    () => ({
      v: FORM_DRAFT_VERSION,
      slug: formData.slug,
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
          worldId: worldIdParam || worldId || prev.worldId,
          mapMode: custom ? 'custom' : 'template',
          templateMapId: mapId,
          // A template map's URL is loaded with the map (below); keep it when the map is the one already loaded.
          mapUrl: custom ? mapUrl : mapId && mapId === prev.templateMapId ? prev.mapUrl : '',
        };
      }),
    emptyDraft,
    true,
    (saved) => upgradeRoomDraft(saved, emptyDraft),
  );

  useEffect(() => {
    checkAuth();
    if (!worldIdParam) {
      fetchWorlds();
    }
    if (templateMapIdParam) {
      fetchTemplateMap(templateMapIdParam);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateMapIdParam]);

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
      setFormData(prev => ({ ...prev, worldId: data.id }));
      setWorldDetailsStatus('ready');
    } catch {
      setWorldDetailsStatus('error');
    }
  }, [worldIdParam]);

  useEffect(() => {
    void fetchWorldDetails();
  }, [fetchWorldDetails]);

  useEffect(() => {
    if (addressOpen) slugInput.current?.focus();
  }, [addressOpen]);

  // Without a world in the address: the only one is chosen for you; a choice you can't use any more is cleared.
  useEffect(() => {
    if (worldIdParam || worldsStatus !== 'ready') return;
    setFormData((prev) => {
      if (worlds.some((world) => world.id === prev.worldId)) return prev;
      const worldId = worlds.length === 1 ? worlds[0].id : '';
      return prev.worldId === worldId ? prev : { ...prev, worldId };
    });
  }, [worlds, worldsStatus, worldIdParam]);

  // A restored draft's template map: load it, so its card shows and its map URL is set.
  const requestedMapId = useRef<string | null>(templateMapIdParam);
  useEffect(() => {
    const mapId = formData.templateMapId;
    if (formData.mapMode !== 'template' || !mapId || mapId === selectedMapId || mapId === requestedMapId.current) return;
    requestedMapId.current = mapId;
    fetchTemplateMap(mapId);
  }, [formData.mapMode, formData.templateMapId, selectedMapId]);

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

  async function fetchTemplateMap(mapId: string) {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/templates/maps/${mapId}`);
      const map = response.ok ? (await response.json()).map : null;
      // Another map was picked while this one was on its way: that one stays.
      if (requestedMapId.current !== mapId) return;
      if (!map) throw new Error('That map is no longer listed');
      setSelectedMapId(map.id);
      setSelectedMapUrl(map.mapUrl);
      setSelectedMapPreviewImageUrl(map.previewImageUrl || null);
      setSelectedMapName(map.name);
      setFormData(prev => ({
        ...prev,
        templateMapId: map.id,
        mapUrl: map.mapUrl,
        // Don't pre-fill name and description - let user enter them
      }));
    } catch (err) {
      console.error('Failed to load template map:', err);
      if (requestedMapId.current !== mapId) return;
      // Without the map there is nothing to create from: forget it, so "Pick a map" opens.
      setSelectedMapId(null);
      setFormData(prev => (prev.templateMapId === mapId ? { ...prev, templateMapId: null, mapUrl: '' } : prev));
    }
  }

  function handleUseMap(map: GalleryMap) {
    requestedMapId.current = map.id;
    setGallery('closed');
    setSelectedMapId(map.id);
    setSelectedMapUrl(map.mapUrl);
    setSelectedMapPreviewImageUrl(map.previewImageUrl);
    setSelectedMapName(map.name);
    setFormData(prev => ({ ...prev, mapMode: 'template', templateMapId: map.id, mapUrl: map.mapUrl }));
  }

  function clearMap() {
    setSelectedMapId(null);
    setSelectedMapUrl(null);
    setSelectedMapPreviewImageUrl(null);
    setSelectedMapName(null);
    setFormData(prev => ({ ...prev, templateMapId: null, mapUrl: '' }));
  }

  // Looking again keeps the map already chosen until another one is used.
  function openGallery() {
    setGallery('open');
  }

  function walkThrough(map: GalleryMap) {
    try {
      sessionStorage.setItem(WALKED_FROM_KEY, worldIdParam ?? '');
    } catch {
      // Without tab storage, coming back asks for the world again.
    }
    setError(null);
    walk?.(map.id, { worldId: formData.worldId }).catch((cause) => {
      setGallery('closed');
      setError(cause instanceof Error ? cause.message : 'That map could not be opened. Try again.');
    });
  }

  function useOwnMap() {
    setGallery('closed');
    clearMap();
    setUseTemplate(false);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    if (!formData.worldId) {
      setError('Choose the world this room belongs to.');
      return;
    }

    if (!formData.mapUrl || formData.mapUrl.trim() === '') {
      setError('Map URL is required');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');

      // Build request body
      const requestBody: Record<string, unknown> = {
        worldId: formData.worldId,
        slug: formData.slug,
        name: formData.name,
        description: formData.description || null,
        isPublic: formData.isPublic,
      };

      // Handle mapUrl and templateMapId
      // If using template (templateMapId exists and is valid UUID), use it and let API set mapUrl
      // Otherwise, use the manually entered mapUrl
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const templateMapIdValue = formData.templateMapId ? String(formData.templateMapId).trim() : '';

      if (templateMapIdValue && uuidRegex.test(templateMapIdValue)) {
        // Valid templateMapId - API will fetch and use the mapUrl from template
        requestBody.templateMapId = templateMapIdValue;
        // Don't send mapUrl when using template - API will set it
      } else {
        // No valid templateMapId - use manually entered mapUrl
        requestBody.mapUrl = formData.mapUrl.trim();
      }

      const response = await authenticatedFetch('/api/admin/rooms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.message || data.error || 'Failed to create room');
      }

      const room = await response.json();
      discardDraft();
      replacePage(`/admin/rooms/${room.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create room');
    } finally {
      setLoading(false);
    }
  }

  const selectedWorld = worlds.find(w => w.id === formData.worldId);
  const displayWorld = worldDetails || selectedWorld;
  const noWorld = !worldIdParam && worldsStatus === 'ready' && worlds.length === 0;
  // The map and the form only once there is a world to add the room to: not while loading, and not after a failure.
  const worldKnown = worldIdParam ? worldDetailsStatus === 'ready' : worldsStatus === 'ready' && worlds.length > 0;
  const picking = !worldIdParam && worlds.length > 1;
  const showAddressInput = addressOpen || formData.addressEdited || (formData.name.trim() !== '' && formData.slug === '');

  const noMap = useTemplate && !formData.templateMapId && !selectedMapId;
  if (worldKnown && (gallery === 'open' || (gallery === 'auto' && !picking && formData.worldId && noMap))) {
    return (
      <MapGallery
        onBack={() => setGallery('closed')}
        onUse={handleUseMap}
        onOwnMap={useOwnMap}
        onTry={walk && formData.worldId ? walkThrough : undefined}
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        kind="room"
        title="New room"
        context={
          displayWorld ? (
            <InContext
              parts={[
                { label: displayWorld.universe.name, href: `/admin/universes/${displayWorld.universe.id}`, kind: 'universe' },
                { label: displayWorld.name, href: `/admin/worlds/${displayWorld.id}`, kind: 'world' },
              ]}
            />
          ) : (
            <span>A room belongs to a world, and opens on its own map.</span>
          )
        }
      />

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Error</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!worldIdParam && worldsStatus === 'loading' && <LoadingRows label="your worlds" />}
      {!worldIdParam && worldsStatus === 'error' && <LoadError label="your worlds" retry={fetchWorlds} />}
      {worldIdParam && worldDetailsStatus === 'loading' && <LoadingRows label="the world" rows={1} />}
      {worldIdParam && worldDetailsStatus === 'error' && <LoadError label="the world" retry={() => void fetchWorldDetails()} />}
      {noWorld && (
        <EmptyCard
          kind="world"
          title="A room lives in a world."
          text="You don’t run a world yet. Create one, then add this room to it."
          href="/admin/worlds/new"
          action="Create a world"
          testId="room-needs-world"
        />
      )}
      {picking && (
        <WorldChoice
          worlds={worlds}
          value={formData.worldId}
          onChange={(worldId) => setFormData((prev) => ({ ...prev, worldId }))}
        />
      )}

      {worldKnown && (
        <section aria-labelledby="room-map" className="space-y-4">
          <SectionHeader id="room-map" title="Map" />
          {useTemplate && selectedMapId && selectedMapName ? (
            <Card className="overflow-hidden shadow-none">
              <MapPicture url={selectedMapPreviewImageUrl} className="h-48 w-full" />
              <CardContent className="flex flex-wrap items-center justify-between gap-2 p-4">
                <p className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{selectedMapName}</p>
                <Button type="button" variant="outline" className="h-11" onClick={openGallery}>
                  Change map
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" className="h-11" onClick={openGallery}>
                Pick a map
              </Button>
              {useTemplate && (
                <Button type="button" variant="outline" className="h-11" onClick={useOwnMap}>
                  Your own map
                </Button>
              )}
            </div>
          )}
        </section>
      )}

      {/* Room Form - Only show when not using template, or when template map is selected */}
      {worldKnown && (useTemplate ? (selectedMapId !== null && selectedMapId !== '') : true) && (
        <Card>
          <CardContent className="p-4 sm:p-6">
            <form onSubmit={handleSubmit} className="space-y-6">
            {draftRestored && <DraftNotice onDiscard={revertDraft} />}
            <div className="space-y-2">
              <Label htmlFor="name">
                Name <span className="text-destructive">*</span>
              </Label>
              <Input
                id="name"
                required
                className="h-11"
                value={formData.name}
                onChange={(e) => {
                  const newName = e.target.value;
                  setFormData((prev) => ({
                    ...prev,
                    name: newName,
                    // The address follows the name until it's edited by hand.
                    slug: prev.addressEdited ? prev.slug : addressFromName(newName),
                  }));
                }}
                placeholder="Lobby"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor={showAddressInput ? 'slug' : undefined}>
                Address <span className="text-destructive">*</span>
              </Label>
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                Opens at{' '}
                <code className="rounded bg-muted px-1 text-foreground">
                  /@/{displayWorld?.universe.slug || 'universe'}/{displayWorld?.slug || 'world'}/{formData.slug || 'lobby'}
                </code>
              </p>
              {showAddressInput ? (
                <>
                  <Input
                    id="slug"
                    ref={slugInput}
                    required
                    className="h-11"
                    value={formData.slug}
                    onChange={(e) => {
                      const slug = e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
                      setFormData((prev) => ({ ...prev, slug, addressEdited: true }));
                    }}
                    placeholder="lobby"
                  />
                  <p className="text-xs text-muted-foreground">
                    Lowercase letters, numbers and dashes. Must be unique within the world.
                  </p>
                </>
              ) : (
                <Button type="button" variant="outline" className="h-11" onClick={() => setAddressOpen(true)}>
                  Change address
                </Button>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="description">Description</Label>
              <Textarea
                id="description"
                rows={3}
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                placeholder="A brief description of this room"
              />
            </div>

            {/* Map URL - Hidden when using template (set automatically) */}
            {!useTemplate || !selectedMapId ? (
              <div className="space-y-2">
                <Label htmlFor="mapUrl">
                  Map URL <span className="text-destructive">*</span>
                </Label>
                <p className="text-sm text-muted-foreground">
                  External TMJ map URL for this room (e.g., https://example.com/map.tmj). Each room must have its own map.
                </p>
                <Input
                  id="mapUrl"
                  type="url"
                  required
                  className="h-11"
                  value={formData.mapUrl}
                  onChange={(e) => {
                    setFormData({ ...formData, mapUrl: e.target.value });
                  }}
                  placeholder="https://example.com/room-map.tmj"
                />
              </div>
            ) : null}

            <Settings label="Visibility">
              <SettingSwitch
                id="isPublic"
                label="Public"
                hint="Anyone can enter, if its world and universe are public too. Off: members only."
                checked={formData.isPublic}
                onChange={(checked) => setFormData({ ...formData, isPublic: checked })}
              />
            </Settings>

            <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" className="h-11" asChild>
                <Link href={formData.worldId ? `/admin/worlds/${formData.worldId}` : '/admin'} onClick={discardDraft}>
                  Cancel
                </Link>
              </Button>
              <Button type="submit" className="h-11" disabled={loading || !formData.worldId}>
                {loading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Creating...
                  </>
                ) : (
                  'Create room'
                )}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
      )}
    </div>
  );
}

/** Which of your worlds the room goes in: every one visible at once, a card each, nothing to drop down. */
function WorldChoice({
  worlds,
  value,
  onChange,
}: {
  worlds: World[];
  value: string;
  onChange: (worldId: string) => void;
}) {
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-2 text-sm font-medium">
        World <span className="text-destructive">*</span>
      </legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {worlds.map((world) => (
          <label
            key={world.id}
            className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-xl border border-border/70 px-3 py-2 transition-colors hover:bg-muted/50 has-[:checked]:border-foreground/40 has-[:checked]:bg-accent/60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
          >
            <input
              type="radio"
              name="world"
              value={world.id}
              checked={value === world.id}
              onChange={() => onChange(world.id)}
              className="sr-only"
            />
            <KindIcon kind="world" size="sm" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="block text-sm font-medium">{world.name}</span>
              <span className="block text-xs text-muted-foreground">
                In <Place kind="universe" label={world.universe.name} />
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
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
