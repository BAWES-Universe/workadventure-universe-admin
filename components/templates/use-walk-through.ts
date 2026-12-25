'use client';

import { useCallback, useContext } from 'react';
import { WorkAdventureContext } from '@/app/admin/workadventure-context';

/** Where "New room" was before somebody walked through a map, so that coming back lands on the same form. */
export const WALKED_FROM_KEY = 'orbit.walked-from';

/** "Walk through it first": takes you into a map on your own. Null outside the game, where there is nowhere to walk. */
export function useWalkThrough() {
  // Read straight from the context: a page shown without the game around it simply has no walk-through.
  const context = useContext(WorkAdventureContext);
  const wa = context?.wa ?? null;
  const navigateToRoom = context?.navigateToRoom;
  const walk = useCallback(
    async (mapId: string, options: { worldId?: string; from?: 'try' | 'check' } = {}) => {
      if (!navigateToRoom) return;
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/templates/gallery/try', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mapId, ...options }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'That map could not be opened. Try again.');
      await navigateToRoom(data.path);
    },
    [navigateToRoom],
  );
  return wa ? walk : null;
}
