'use client';

import { useArabic } from '@/app/admin/hooks/use-arabic';

import { localPeakHour } from '@/lib/analytics-peak';
import { AlsoIn, Crumb, PlaceHero, SectionHead, StarButton, playPathOf, type RoomCardData } from '../../components/place-hero';
import { useEntitySummaries } from '../../hooks/use-entity-summaries';
import { useHere } from '../../hooks/use-place-data';
import RecentVisitors from '../../components/recent-visitors';
import { VisitorPeople } from '../../components/visitor-people';
import RoomMembers from '../../components/room-members';

import { useState, useEffect, useMemo } from 'react';
import Link from 'next/link';
import { useRouter, useParams } from 'next/navigation';
import { useWorkAdventure } from '@/app/admin/workadventure-context';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useErrorInView } from '@/app/admin/hooks/use-error-in-view';
import { SaveError } from '@/app/admin/components/save-error';
import { AddressRefusal } from '@/app/admin/components/address-refusal';
import { ADDRESS_BUILT } from '@/lib/built-address';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ArrowLeft, ChevronLeft, Loader2, Navigation, Pencil, Star, Trash2 , LogIn } from 'lucide-react';
import { TemplateLibrary } from '@/components/templates/TemplateLibrary';
import { TemplateDetail } from '@/components/templates/TemplateDetail';
import { cn } from '@/lib/utils';
import { timeAgoShort } from '@/lib/time-ago';
import { authenticatedFetch } from '@/lib/client-auth';
import { LeavingSheet, useEntryRoles, WhoCanEnter, type LeavingPreview } from '../../components/rooms/who-can-enter';
import { EmptyCard, Figure, Figures, InContext, KindIcon, LoadingRows, PageHeader, SectionHeader, SettingSwitch, Settings, StatusPill } from '../../components/ds';
import { useReplacePage } from '@/app/admin/orbit-frame-context';

interface Room {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  mapUrl: string | null;
  wamUrl: string | null;
  templateMapId: string | null;
  templateMap?: {
    id: string;
    name: string;
    previewImageUrl: string | null;
    template: {
      id: string;
      slug: string;
      name: string;
      category: {
        name: string;
      };
    };
  } | null;
  isPublic: boolean;
  /** "Who can enter" a private room: role ids, empty for every member. */
  enterRoleIds?: string[];
  canEdit?: boolean;
  /** Runs the room's world (a super admin can edit and delete without running it). */
  manages?: boolean;
  isStarred?: boolean;
  starCount?: number;
  world: {
    id: string;
    name: string;
    slug: string;
    universe: {
      id: string;
      name: string;
      slug: string;
    };
  };
}

/** One visit, as the analytics API lists it. */

/** "4 PM": the hour a room is busiest, in the same short form everywhere. */
function formatHour(hour: number): string {
  if (hour === 0) return '12 AM';
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return '12 PM';
  return `${hour - 12} PM`;
}

const tabClass = (active: boolean) =>
  `py-3 px-1 border-b-2 font-medium text-sm ${active ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground hover:border-muted-foreground'}`;


export function RoomDetailPage({ view = 'details' }: { view?: 'details' | 'visitors' }) {
  const ar = useArabic();
  const router = useRouter();
  const replacePage = useReplacePage();
  const params = useParams();
  const id = params.id as string;
  
  const [room, setRoom] = useState<Room | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveAttempt, setSaveAttempt] = useState(0);
  const errorRef = useErrorInView(error, saveAttempt);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [analytics, setAnalytics] = useState<any>(null);
  const [waNavigating, setWaNavigating] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [currentRoomPath, setCurrentRoomPath] = useState<string | null>(null);
  const [togglingStar, setTogglingStar] = useState(false);
  const { here, known: hereKnown, byRoom } = useHere('room', id);
  // The other rooms of this world, for "Also in <world>".
  const [siblings, setSiblings] = useState<{ id: string; slug: string; name: string; description: string | null; _count: { favorites: number } }[]>([]);
  const siblingIds = useMemo(() => siblings.map((sibling) => sibling.id), [siblings]);
  const roomSummaries = useEntitySummaries('rooms', useMemo(() => [id, ...siblingIds], [id, siblingIds]));
  const worldId = room?.world.id;
  useEffect(() => {
    if (!worldId) return;
    let cancelled = false;
    authenticatedFetch(`/api/admin/worlds/${worldId}`)
      .then(async (response) => {
        if (!response.ok || cancelled) return;
        const world = await response.json();
        if (!cancelled) setSiblings(((world.rooms ?? []) as typeof siblings).filter((sibling) => sibling.id !== id).slice(0, 6));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [worldId, id]);
  const [activeTab, setActiveTab] = useState<'details' | 'analytics'>(view === 'visitors' ? 'analytics' : 'details');
  
  const { wa, isReady: waReady, navigateToRoom } = useWorkAdventure();
  
  const [formData, setFormData] = useState({
    slug: '',
    name: '',
    description: '',
    mapUrl: '',
    templateMapId: null as string | null,
    isPublic: true,
  });
  const [useCustomMap, setUseCustomMap] = useState(false);
  // "Who can enter": what was tapped since opening the form (null: nothing), and who a save would send out
  const [chosenRoles, setChosenRoles] = useState<string[] | null>(null);
  const [leaving, setLeaving] = useState<{ preview: LeavingPreview; body: Partial<Room> } | null>(null);
  const { entry, failed: entryFailed } = useEntryRoles(id, isEditing);
  const [typedMapUrl, setTypedMapUrl] = useState(false);
  const [selectedTemplateSlug, setSelectedTemplateSlug] = useState<string | null>(null);
  const [selectedMapId, setSelectedMapId] = useState<string | null>(null);
  const [selectedMapUrl, setSelectedMapUrl] = useState<string | null>(null);
  const [selectedMapPreviewImageUrl, setSelectedMapPreviewImageUrl] = useState<string | null>(null);
  const [selectedTemplateName, setSelectedTemplateName] = useState<string | null>(null);
  const [selectedMapName, setSelectedMapName] = useState<string | null>(null);
  const [isChangingTemplate, setIsChangingTemplate] = useState(false);
  const [originalTemplateMapId, setOriginalTemplateMapId] = useState<string | null>(null);

  useEffect(() => {
    checkAuth();
    fetchRoom();
  }, [id]);

  // Once the room has loaded (not each time it changes, e.g. a star: that would send the visitors list back to page 1).
  const roomLoaded = room !== null;
  useEffect(() => {
    if (roomLoaded) {
      // Fetch analytics on initial load to show totalAccesses count
      fetchAnalytics();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomLoaded, id]);


  useEffect(() => {
    if (room && wa && waReady) {
      checkCurrentRoom();
    }
  }, [room?.id, wa, waReady]); // Only depend on room.id to avoid unnecessary re-runs

  async function checkAuth() {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/auth/me');
      if (!response.ok) {
        router.push('/admin/login');
        return;
      }
      const data = await response.json();
      setCurrentUser(data.user);
    } catch (err) {
      router.push('/admin/login');
    }
  }

  async function fetchRoom() {
    // Cancel and Save both reload the room. A selection belongs only to the edit that made it.
    setChosenRoles(null);
    setLeaving(null);
    setTypedMapUrl(false);
    setSelectedMapId(null);
    setSelectedMapUrl(null);
    setSelectedMapPreviewImageUrl(null);
    setSelectedTemplateName(null);
    setSelectedMapName(null);
    try {
      setLoading(true);
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/rooms/${id}`);

      if (!response.ok) {
        if (response.status === 404) {
          // Gone, private or not yours: the page says so in place, with Back still there.
          setRoom(null);
          return;
        }
        throw new Error('Failed to fetch room');
      }

      const data = await response.json();
      setRoom(data);
      setFormData({
        slug: data.slug,
        name: data.name,
        description: data.description || '',
        mapUrl: data.mapUrl || '',
        templateMapId: data.templateMapId || null,
        isPublic: data.isPublic,
      });
      // If room has a templateMap, default to template mode; otherwise use custom map mode
      setUseCustomMap(!data.templateMapId);
      // Preserve original templateMapId for restoration when switching back from custom map
      setOriginalTemplateMapId(data.templateMapId || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load room');
    } finally {
      setLoading(false);
    }
  }

  function handleSelectTemplate(templateSlug: string) {
    setSelectedTemplateSlug(templateSlug);
    setIsChangingTemplate(false); // Reset flag when template is selected
  }

  async function handleSelectMap(mapId: string, mapUrl: string) {
    setSelectedMapId(mapId);
    setSelectedMapUrl(mapUrl);
    setFormData(prev => ({
      ...prev,
      templateMapId: mapId,
      mapUrl: mapUrl,
    }));
    
    // Fetch template name and map preview image for display
    if (selectedTemplateSlug) {
      try {
        const response = await fetch(`/api/templates/${selectedTemplateSlug}`);
        const data = await response.json();
        if (data.template) {
          setSelectedTemplateName(data.template.name);
          const map = data.template.maps.find((m: any) => m.id === mapId);
          if (map) {
            setSelectedMapName(map.name);
            setSelectedMapPreviewImageUrl(map.previewImageUrl || null);
          }
        }
      } catch (err) {
        console.error('Failed to fetch template details:', err);
      }
    }
    
    // Close template selection after map is selected
    setSelectedTemplateSlug(null);
    setIsChangingTemplate(false); // Reset changing template flag
  }

  function handleBackToTemplates() {
    setSelectedTemplateSlug(null);
    // If we were changing template, go back to showing current template
    if (isChangingTemplate && room?.templateMap) {
      setIsChangingTemplate(false);
      setSelectedMapId(null);
      setSelectedMapUrl(null);
      setSelectedTemplateName(null);
      setSelectedMapName(null);
      setFormData(prev => ({
        ...prev,
        templateMapId: room.templateMap!.id,
      }));
    }
  }


  async function fetchAnalytics() {
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/analytics/rooms/${id}?limit=1`);
      if (response.ok) {
        const data = await response.json();
        setAnalytics(data);
      }
    } catch (err) {
      console.error('Failed to fetch analytics:', err);
    }
  }

  async function handleSave() {
    setSaving(true);
    setSaveAttempt((attempts) => attempts + 1);
    setError(null);
    setAddressError(null);

    // Validate based on mode
    if (useCustomMap) {
      if (!formData.mapUrl || formData.mapUrl.trim() === '') {
        setError('Map URL is required when using custom map');
        setSaving(false);
        return;
      }
    } else {
      if (!formData.templateMapId) {
        setError('Template map is required');
        setSaving(false);
        return;
      }
    }

    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      
      if (!room) return;
      // A form left open while someone else switches maps must not put its old selection back.
      const requestBody: Partial<Room> = {};
      if (formData.slug !== room.slug) requestBody.slug = formData.slug;
      if (formData.name !== room.name) requestBody.name = formData.name;
      if ((formData.description || null) !== (room.description || null)) requestBody.description = formData.description || null;
      if (formData.isPublic !== room.isPublic) requestBody.isPublic = formData.isPublic;
      if (useCustomMap) {
        const mapUrl = formData.mapUrl.trim();
        // Typing the address again, even the same one, also asks Orbit to check the saved file.
        if (mapUrl !== room.mapUrl || room.templateMapId || typedMapUrl) {
          requestBody.mapUrl = mapUrl;
          requestBody.templateMapId = null;
        }
      } else if (formData.templateMapId !== room.templateMapId || selectedMapId === formData.templateMapId) {
        // A map chosen again is sent even when nothing looks different: Orbit then checks the saved file.
        requestBody.templateMapId = formData.templateMapId;
      }
      const saved = room.enterRoleIds ?? [];
      // An empty choice (Member) is a change only when the room has a list
      if (!formData.isPublic && chosenRoles && [...chosenRoles].sort().join() !== [...saved].sort().join()) {
        requestBody.enterRoleIds = chosenRoles;
      }
      if (Object.keys(requestBody).length === 0) {
        setIsEditing(false);
        // An earlier save may have landed without its answer: show what is saved now.
        await fetchRoom();
        return;
      }

      // Orbit refuses to change these when someone else has changed them since this page loaded.
      const loaded = { slug: room.slug, isPublic: room.isPublic, mapUrl: room.mapUrl,
        templateMapId: room.templateMapId ?? null, enterRoleIds: saved };
      const body = { ...requestBody, loaded };

      // A change that closes the room shows who is inside and would have to leave, before it is saved
      if (requestBody.isPublic === false || requestBody.enterRoleIds !== undefined) {
        const check = await authenticatedFetch(`/api/admin/rooms/${id}/entry`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isPublic: formData.isPublic, ...(chosenRoles ? { enterRoleIds: chosenRoles } : {}) }),
        });
        // A check that failed is not an empty room: say so before saving
        const preview: LeavingPreview = check.ok ? ((await check.json()) as LeavingPreview) : { leaving: [], unnamed: 0, unknown: true };
        if (preview.unknown || (preview.leaving?.length ?? 0) + (preview.unnamed ?? 0) > 0) {
          setLeaving({ preview, body });
          return;
        }
      }

      await send(body);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update room');
    } finally {
      setSaving(false);
    }
  }

  async function send(requestBody: Partial<Room>) {
    const { authenticatedFetch } = await import('@/lib/client-auth');
    const response = await authenticatedFetch(`/api/admin/rooms/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const data = await response.json();
      if (data.code === ADDRESS_BUILT) {
        setAddressError(data.error);
        return;
      }
      throw new Error(data.error || 'Failed to update room');
    }

    // The page and its form are refreshed together. Taking only the answer here would leave the form older than
    // what the page says it loaded, if the refresh then failed.
    setIsEditing(false);
    await fetchRoom();
  }

  async function saveAfterWarning() {
    if (!leaving) return;
    setSaving(true);
    setError(null);
    try {
      await send(leaving.body);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update room');
    } finally {
      setLeaving(null);
      setSaving(false);
    }
  }

  async function handleDeleteConfirm() {
    setDeleting(true);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/rooms/${id}`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        throw new Error('Failed to delete room');
      }

      replacePage(`/admin/worlds/${room?.world.id}`);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to delete room');
      setDeleting(false);
      setDeleteDialogOpen(false);
    }
  }

  async function checkCurrentRoom() {
    if (!waReady || !wa || !room) {
      setCurrentRoomPath(null);
      return;
    }

    try {
      await wa.onInit();
      
      // Construct the expected room path for this room
      const expectedRoomPath = `/@/${room.world.universe.slug}/${room.world.slug}/${room.slug}`;
      
      // Get current room info from WorkAdventure
      const currentRoomId = wa.room.id;
      
      // Extract the path from the full URL if it's a URL
      // WorkAdventure returns: http://play.workadventure.localhost/@/universe/world/room
      // We need: /@/universe/world/room
      let currentRoomPath = currentRoomId;
      if (currentRoomId && typeof currentRoomId === 'string') {
        if (currentRoomId.startsWith('http')) {
          try {
            const url = new URL(currentRoomId);
            currentRoomPath = url.pathname;
          } catch {
            // If URL parsing fails, try to extract path manually
            const pathMatch = currentRoomId.match(/\/@\/[^?#]+/);
            if (pathMatch) {
              currentRoomPath = pathMatch[0];
            }
          }
        }
      }
      
      // Compare the paths
      if (currentRoomPath === expectedRoomPath) {
        setCurrentRoomPath('match');
        return;
      }
      
      setCurrentRoomPath(null);
    } catch (err) {
      console.error('[RoomDetail] Failed to get current room:', err);
      setCurrentRoomPath(null);
    }
  }

  async function handleVisitRoomInUniverse() {
    if (!room) {
      alert('Room data not available');
      return;
    }

    if (!waReady) {
      alert('WorkAdventure API is not available. This feature only works when the admin page is loaded in a WorkAdventure iframe modal.');
      return;
    }

    try {
      setWaNavigating(true);
      const roomUrl = `/@/${room.world.universe.slug}/${room.world.slug}/${room.slug}`;
      await navigateToRoom(roomUrl);
    } catch (err) {
      console.error('[RoomDetail] Failed to navigate to room:', err);
      alert(err instanceof Error ? err.message : 'Failed to navigate to room');
    } finally {
      setWaNavigating(false);
    }
  }

  async function handleToggleStar() {
    if (!room || !currentUser) return;

    const previousIsStarred = room.isStarred;
    const previousStarCount = room.starCount || 0;

    // Optimistic update
    setRoom({
      ...room,
      isStarred: !previousIsStarred,
      starCount: previousIsStarred ? previousStarCount - 1 : previousStarCount + 1,
    });

    try {
      setTogglingStar(true);
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch(`/api/admin/rooms/${id}/favorite`, {
        method: 'POST',
      });

      if (!response.ok) {
        throw new Error('Failed to toggle star');
      }

      const data = await response.json();
      // Only the star: a save may have reloaded the room since the click.
      setRoom((current) => (current ? { ...current, isStarred: data.isStarred, starCount: data.starCount } : current));
    } catch (err) {
      // Revert on error
      setRoom((current) => (current ? { ...current, isStarred: previousIsStarred, starCount: previousStarCount } : current));
      alert(err instanceof Error ? err.message : 'Failed to toggle star');
    } finally {
      setTogglingStar(false);
    }
  }

  // Check if user is currently in this room
  // Compare by room ID (WorkAdventure might store the database room ID)
  const isInCurrentRoom = waReady && currentRoomPath === 'match' && room;


  if (loading) {
    return <LoadingRows label="this room" rows={3} />;
  }

  if (!room) {
    return <EmptyCard kind="room" title="Room not found." text="It may have been deleted, or you may not have access to it." />;
  }

  // Peak: the busiest hour of all visits, on your clock (one definition everywhere: lib/analytics-peak.ts).
  const peakHour = localPeakHour(analytics?.peakTimes);

  const visits = typeof analytics?.totalAccesses === 'number' ? analytics.totalAccesses : null;
  const canEdit = room.canEdit !== false;
  const lastVisit = roomSummaries.summary(id)?.lastVisitedOverall?.accessedAt;
  const universeSlug = room.world.universe.slug;
  const siblingCards: RoomCardData[] = siblings.map((sibling) => {
    const activity = roomSummaries.summary(sibling.id);
    const siblingPeak = activity?.peakHour ?? null;
    return {
      id: sibling.id,
      name: sibling.name,
      description: sibling.description,
      favorites: sibling._count?.favorites ?? 0,
      playPath: playPathOf(universeSlug, room.world.slug, sibling.slug),
      here: byRoom.get(sibling.id) ?? { count: 0, bots: 0, people: [], youAreHere: false },
      you: activity?.lastVisitedByUser?.accessedAt ?? null,
      latest: activity?.lastVisitedOverall?.accessedAt ?? null,
      accesses: activity?.totalAccesses ?? null,
      peak: siblingPeak !== null ? formatHour(siblingPeak) : null,
    };
  });

  return (
    <div className="space-y-8">
      {view === 'visitors' ? (
        <PageHeader
          kind="people"
          title="Visitors"
          context={
            <InContext
              parts={[
                { label: room.world.universe.name, href: `/admin/universes/${room.world.universe.id}`, kind: 'universe' },
                { label: room.world.name, href: `/admin/worlds/${room.world.id}`, kind: 'world' },
                { label: room.name, href: `/admin/rooms/${id}`, kind: 'room' },
              ]}
            />
          }
          stats={visits !== null ? <Figures><Figure value={visits} label={visits === 1 ? "access" : "accesses"} /></Figures> : undefined}
        />
      ) : isEditing ? (
      <PageHeader
        kind="room"
        title={room.name}
        actions={
          isEditing ? (
            canEdit ? (
              <Button variant="destructive" onClick={() => setDeleteDialogOpen(true)}>
                <Trash2 aria-hidden="true" />
                Delete
              </Button>
            ) : undefined
          ) : (
            <>
              {!isInCurrentRoom && (
                <Button
                  onClick={handleVisitRoomInUniverse}
                  disabled={waNavigating || !waReady}
                  title={!waReady ? 'WorkAdventure API not available (only works in iframe)' : undefined}
                >
                  {waNavigating ? (
                    <>
                      <Loader2 className="animate-spin" aria-hidden="true" />
                      Navigating...
                    </>
                  ) : (
                    <>
                      <Navigation aria-hidden="true" />
                      Visit
                    </>
                  )}
                </Button>
              )}
              {currentUser && (
                <Button variant="outline" onClick={handleToggleStar} disabled={togglingStar} aria-pressed={!!room.isStarred}>
                  {togglingStar ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Star
                      aria-hidden="true"
                      className={cn(room.isStarred && 'fill-[var(--kind-star-solid)] text-[var(--kind-star-solid)]')}
                    />
                  )}
                  {room.starCount !== undefined ? room.starCount : 0}
                </Button>
              )}
              {canEdit && (
                <Button variant="outline" onClick={() => setIsEditing(true)}>
                  <Pencil aria-hidden="true" />
                  Edit
                </Button>
              )}
            </>
          )
        }
      />
      ) : (
      <PlaceHero
        kind="room"
        title={room.name}
        context={
          <>
            <Crumb kind="universe" label={room.world.universe.name} href={`/admin/universes/${room.world.universe.id}`} />
            <span aria-hidden="true">›</span>
            <Crumb kind="world" label={room.world.name} href={`/admin/worlds/${room.world.id}`} />
            {canEdit && <StatusPill status={room.isPublic ? 'public' : 'private'} />}
          </>
        }
        description={room.description}
        stats={[
          { value: hereKnown ? here.count : '–', label: 'here now', live: true },
          { value: visits ?? 0, label: visits === 1 ? 'access' : 'accesses', href: `/admin/rooms/${id}/visitors` },
          { value: peakHour !== null ? formatHour(peakHour) : '–', label: 'busiest hour' },
          { value: lastVisit ? timeAgoShort(new Date(lastVisit)) : '–', label: 'since last visit' },
        ]}
        here={here}
        actions={
          <>
            {isInCurrentRoom ? (
              <StatusPill status="live" />
            ) : (
              <Button className="h-12 px-6 text-base" onClick={handleVisitRoomInUniverse} disabled={waNavigating}>
                <LogIn aria-hidden="true" />
                Visit
              </Button>
            )}
            {currentUser && <StarButton count={room.starCount ?? 0} starred={!!room.isStarred} onClick={handleToggleStar} disabled={togglingStar} />}
          </>
        }
        manageLine={canEdit && room.manages !== false ? 'You run this room’s world' : undefined}
        manage={
          canEdit ? (
            <Button variant="outline" onClick={() => setIsEditing(true)}>
              <Pencil aria-hidden="true" />
              Edit
            </Button>
          ) : undefined
        }
      />
      )}

      {error && (
        <div ref={errorRef}>
          <SaveError error={error} kind="room" />
        </div>
      )}

      {isEditing ? (
        <>
          {/* Template/Custom Map Toggle - At the top */}
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Map source">
            <Button
              type="button"
              variant={!useCustomMap ? 'secondary' : 'outline'}
              aria-pressed={!useCustomMap}
              onClick={() => {
                setUseCustomMap(false);
                // If room has a template, restore it
                if (originalTemplateMapId || room?.templateMapId) {
                  const templateIdToRestore = originalTemplateMapId || room?.templateMapId;
                  setFormData(prev => ({
                    ...prev,
                    templateMapId: templateIdToRestore,
                  }));
                  // Clear any new selection when restoring original
                  setSelectedMapId(null);
                  setSelectedMapUrl(null);
                  setSelectedTemplateName(null);
                  setSelectedMapName(null);
                } else {
                  // If no original template, clear everything to show template library
                  setSelectedTemplateSlug(null);
                  setSelectedMapId(null);
                  setSelectedMapUrl(null);
                  setSelectedTemplateName(null);
                  setSelectedMapName(null);
                  setFormData(prev => ({
                    ...prev,
                    templateMapId: null,
                  }));
                }
              }}
            >
              Use a template
            </Button>
            <Button
              type="button"
              variant={useCustomMap ? 'secondary' : 'outline'}
              aria-pressed={useCustomMap}
              onClick={() => {
                setUseCustomMap(true);
                // Clear template selection when switching to custom map
                setSelectedTemplateSlug(null);
                setSelectedMapId(null);
                setSelectedMapUrl(null);
                setSelectedTemplateName(null);
                setSelectedMapName(null);
                setIsChangingTemplate(false);
                // Clear templateMapId from form data
                setFormData(prev => ({
                  ...prev,
                  templateMapId: null,
                }));
              }}
            >
              Custom map (advanced)
            </Button>
          </div>

          {/* Template Selection Flow - Only show when using template */}
          {!useCustomMap && (
            <>
              {selectedTemplateSlug ? (
                <Card className="border-0 shadow-none">
                  <div className="p-6 pb-0">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleBackToTemplates}
                      className="gap-2 -ml-2"
                    >
                      <ArrowLeft className="h-4 w-4" />
                      Back
                    </Button>
                  </div>
                  <CardContent className="pt-4">
                    <TemplateDetail
                      templateSlug={selectedTemplateSlug}
                      onSelectMap={handleSelectMap}
                      onBack={handleBackToTemplates}
                      selectedMapId={selectedMapId || room?.templateMapId || undefined}
                      hideBackButton={true}
                    />
                  </CardContent>
                </Card>
              ) : (
                <Card className="border-0 shadow-none">
                  {isChangingTemplate ? (
                    <>
                      <div className="p-6 pb-0">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setIsChangingTemplate(false);
                            // Restore original template if it existed
                            if (originalTemplateMapId || room?.templateMapId) {
                              const templateIdToRestore = originalTemplateMapId || room?.templateMapId;
                              setFormData(prev => ({
                                ...prev,
                                templateMapId: templateIdToRestore,
                              }));
                            }
                          }}
                          className="gap-2 -ml-2"
                        >
                          <ChevronLeft className="h-4 w-4" />
                          Back
                        </Button>
                      </div>
                      <CardContent className="pt-4">
                        <TemplateLibrary onSelectTemplate={handleSelectTemplate} />
                      </CardContent>
                    </>
                  ) : (
                    <>
                      <CardHeader>
                        <CardTitle>Template map</CardTitle>
                        {!room?.templateMap && <CardDescription>Choose a template to start from.</CardDescription>}
                      </CardHeader>
                      <CardContent>
                        {selectedMapId && selectedTemplateName && selectedMapName ? (
                          <div className="rounded-lg bg-muted/50 border border-border/70 overflow-hidden">
                            {selectedMapPreviewImageUrl ? (
                              <div className="relative w-full h-48 overflow-hidden bg-muted">
                                <img
                                  src={selectedMapPreviewImageUrl}
                                  alt={selectedMapName}
                                  className="w-full h-full object-cover"
                                  onError={(e) => {
                                    const container = (e.target as HTMLImageElement).parentElement;
                                    if (container) {
                                      container.style.display = 'none';
                                    }
                                  }}
                                />
                              </div>
                            ) : null}
                            <div className="p-4">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex-1 min-w-0">
                                <div className="text-sm font-medium mb-1">Selected template map</div>
                                <div className="text-sm text-muted-foreground">
                                  <div><strong>Template:</strong> {selectedTemplateName}</div>
                                  <div><strong>Map:</strong> {selectedMapName}</div>
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  // Show template library to change template
                                  setIsChangingTemplate(true);
                                  setSelectedTemplateSlug(null);
                                  setSelectedMapId(null);
                                  setSelectedMapUrl(null);
                                    setSelectedMapPreviewImageUrl(null);
                                  setSelectedTemplateName(null);
                                  setSelectedMapName(null);
                                }}
                              >
                                Change template
                              </Button>
                              </div>
                            </div>
                          </div>
                        ) : room?.templateMap && !selectedMapId ? (
                          <div className="rounded-lg bg-muted/50 border border-border/70 overflow-hidden">
                            {room.templateMap.previewImageUrl ? (
                              <div className="relative w-full h-48 overflow-hidden bg-muted">
                                <img
                                  src={room.templateMap.previewImageUrl}
                                  alt={room.templateMap.name}
                                  className="w-full h-full object-cover"
                                  onError={(e) => {
                                    const container = (e.target as HTMLImageElement).parentElement;
                                    if (container) {
                                      container.style.display = 'none';
                                    }
                                  }}
                                />
                              </div>
                            ) : null}
                            <div className="p-4">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex-1 min-w-0">
                                <div className="text-sm font-medium mb-1">Current template map</div>
                                <div className="text-sm text-muted-foreground">
                                  <div><strong>Template:</strong> {room.templateMap.template.category.name} - {room.templateMap.template.name}</div>
                                  <div><strong>Map:</strong> {room.templateMap.name}</div>
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  // Show template library to change template
                                  setIsChangingTemplate(true);
                                  setSelectedTemplateSlug(null);
                                  setSelectedMapId(null);
                                  setSelectedMapUrl(null);
                                    setSelectedMapPreviewImageUrl(null);
                                  setSelectedTemplateName(null);
                                  setSelectedMapName(null);
                                }}
                              >
                                Change template
                              </Button>
                              </div>
                            </div>
                          </div>
                        ) : !room?.templateMapId ? (
                          <TemplateLibrary onSelectTemplate={handleSelectTemplate} />
                        ) : null}
                      </CardContent>
                    </>
                  )}
                </Card>
              )}
            </>
          )}

          {/* Room Form - Only show when not using template, or when template map is selected (and not actively selecting) */}
          {(!useCustomMap ? ((selectedMapId || room?.templateMapId) && !selectedTemplateSlug && !isChangingTemplate) : true) && (
            <Card className="border-0 shadow-none">
              <CardHeader>
                <CardTitle>Room details</CardTitle>
                {!useCustomMap && (selectedMapId || room?.templateMapId) && (
                  <CardDescription>The map comes from the template.</CardDescription>
                )}
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="space-y-2">
                  <Label htmlFor="name">
                    Name <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    id="name"
                    required
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="slug">
                    Slug <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    id="slug"
                    required
                    value={formData.slug}
                    onChange={(e) => {
                      setAddressError(null);
                      setFormData({ ...formData, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') });
                    }}
                  />
                  <AddressRefusal message={addressError} />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="description">Description</Label>
                  <Textarea
                    id="description"
                    rows={3}
                    value={formData.description}
                    onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  />
                </div>

                {/* Custom Map URL Input - Only show when using custom map */}
                {useCustomMap && (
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
                      value={formData.mapUrl}
                      onChange={(e) => {
                        setTypedMapUrl(true);
                        setFormData({ ...formData, mapUrl: e.target.value });
                      }}
                    />
                    {room?.templateMapId && (
                      <p className="text-xs text-muted-foreground mt-1">
                        ⚠️ Switching to custom map will disconnect this room from the template.
                      </p>
                    )}
                  </div>
                )}

                <div className="space-y-3">
                  <h2 className="orbit-display text-lg font-bold">{ar ? 'من يمكنه الدخول' : 'Who can enter'}</h2>
                  <Settings label={ar ? 'من يمكنه الدخول' : 'Who can enter'}>
                    <SettingSwitch
                      id="isPublic"
                      label={ar ? 'عامة' : 'Public'}
                      hint={ar ? 'يمكن للجميع الدخول إذا كان العالم والكون عامّين أيضًا. عند الإيقاف، يقتصر الدخول على الأدوار التي تختارها.' : 'Anyone can enter, if its world and universe are public too. Off: only the roles you pick.'}
                      checked={formData.isPublic}
                      onChange={(checked) => setFormData({ ...formData, isPublic: checked })}
                    />
                  </Settings>
                  {!formData.isPublic &&
                    (entry ? (
                      <WhoCanEnter
                        entry={entry}
                        // A room saved as public starts with every member when it is made private
                        saved={room.isPublic ? [] : room.enterRoleIds ?? []}
                        chosen={chosenRoles}
                        onChoose={setChosenRoles}
                      />
                    ) : (
                      <p className="text-sm text-muted-foreground">{ar ? (entryFailed ? 'تعذّر تحميل الأدوار. أعد تحميل الصفحة للاختيار.' : 'جارٍ تحميل الأدوار…') : entryFailed ? 'Couldn’t load the roles. Reload to choose.' : 'Loading the roles…'}</p>
                    ))}
                </div>

                <div className="flex flex-col-reverse sm:flex-row justify-end gap-3 pt-4">
                  <Button
                    variant="outline"
                    onClick={() => {
                      setIsEditing(false);
                      setAddressError(null);
                      fetchRoom();
                    }}
                  >
                    Cancel
                  </Button>
                  <Button onClick={handleSave} disabled={saving}>
                    {saving ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Saving...
                      </>
                    ) : (
                      'Save changes'
                    )}
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
          <LeavingSheet
            preview={leaving?.preview ?? null}
            roomName={room.name}
            roles={(entry?.roles ?? []).filter((role) => role.key !== 'member' && (chosenRoles ?? room.enterRoleIds ?? []).includes(role.id))}
            saving={saving}
            onSave={() => void saveAfterWarning()}
            onCancel={() => setLeaving(null)}
          />
        </>
      ) : (
        <>

          {activeTab === 'details' && (
            <>
              <RoomMembers key={room.world.id} world={room.world} />
              <RecentVisitors key={id} scope="room" id={id} lastVisited={lastVisit} onOpenVisitors={() => router.push(`/admin/rooms/${id}/visitors`)} />
            </>
          )}

          {activeTab === 'details' && siblingCards.length > 0 && (
            <section aria-labelledby="room-siblings">
              <SectionHead title={`Also in ${room.world.name}`} count={siblingCards.length} />
              <AlsoIn rooms={siblingCards} />
            </section>
          )}

          {activeTab === 'analytics' && (
            <section aria-labelledby="room-visitors">
              <VisitorPeople scope="room" id={id} />
            </section>
          )}
        </>
      )}

      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete room</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete &quot;{room.name}&quot;? This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={handleDeleteConfirm}
              disabled={deleting}
            >
              {deleting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting...
                </>
              ) : (
                'Delete'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
