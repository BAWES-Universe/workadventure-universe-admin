'use client';

/** "See the rooms": every room made from a map's entries, a page at a time. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { ListedMap } from '@/lib/map-list';

interface Room {
  id: string;
  name: string;
  world: { name: string; universe: { name: string } };
}

export function RoomsOnMap({ map, onClose }: { map: ListedMap | null; onClose: () => void }) {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [total, setTotal] = useState(0);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // A page asked for before the dialog closed or moved to another map is not this one's.
  const run = useRef(0);
  const ids = map?.ids.join(',') ?? '';

  const load = useCallback(
    async (skip: number) => {
      const mine = run.current;
      setState('loading');
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch(`/api/admin/templates/maps/rooms?maps=${encodeURIComponent(ids)}&skip=${skip}`);
        if (!response.ok) throw new Error('Failed to load the rooms');
        const page = (await response.json()) as { rooms: Room[]; total: number };
        if (mine !== run.current) return;
        setRooms((current) => (skip ? [...current, ...page.rooms] : page.rooms));
        setTotal(page.total);
        setState('ready');
      } catch {
        if (mine === run.current) setState('failed');
      }
    },
    [ids],
  );

  useEffect(() => {
    run.current += 1;
    setRooms([]);
    setTotal(0);
    if (ids) void load(0);
  }, [ids, load]);

  return (
    <Dialog open={!!map} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[80dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Rooms on {map?.name}</DialogTitle>
          <DialogDescription>They keep it, whether it is shown or hidden.</DialogDescription>
        </DialogHeader>
        <ul className="grid gap-1">
          {rooms.map((room) => (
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
        {state === 'loading' && <p className="px-3 text-sm text-muted-foreground" role="status">Loading the rooms…</p>}
        {state === 'failed' && (
          <div className="grid justify-items-start gap-2 px-3">
            <p className="text-sm text-destructive" role="alert">The rooms could not be loaded.</p>
            <Button type="button" variant="outline" className="h-11" onClick={() => void load(rooms.length)}>Try again</Button>
          </div>
        )}
        {state === 'ready' && rooms.length < total && (
          <Button type="button" variant="outline" className="h-11" onClick={() => void load(rooms.length)}>
            Show more ({total - rooms.length} left)
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}
