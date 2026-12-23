'use client';

import { startTransition, useOptimistic, type CSSProperties } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { DESTINATIONS } from '../../config/navigation';
import { useOrbitFrame } from '../../orbit-frame-context';
import { useGameHasTabs } from '../orbit-bridge';
import { AttentionBadge, useAttentionCount } from './attention-badge';
import { useDockSwipe } from './use-dock-swipe';

/**
 * You, Orbit and Space on the three root pages, within a thumb's reach on a phone and as a strip under the bar on
 * a desktop panel. Inner pages hide it: Back in the bar is the one way out, so it is clear where you are. The Menu
 * is at the top-left, beside the game's own buttons. Hidden on the wide layout, where the sidebar takes over, and in a
 * game that has its own You and Space tabs: two bars with the same names, one above the other, say nothing.
 */
export function BottomNav() {
  const { route, section: root } = useOrbitFrame();
  const gameHasTabs = useGameHasTabs();
  const attention = useAttentionCount();
  const router = useRouter();
  const activeIndex = DESTINATIONS.findIndex((item) => item.href === root);
  const slots = DESTINATIONS.length;
  const [selectedIndex, selectIndex] = useOptimistic(activeIndex);
  const swipe = useDockSwipe(route.parent === null && !gameHasTabs ? selectedIndex : -1, slots, (index) => {
    // Snap immediately, keeping the pill there while Next loads the destination.
    startTransition(() => {
      selectIndex(index);
      router.push(DESTINATIONS[index].href);
    });
  });
  if (route.parent !== null || gameHasTabs) return null;

  return (
    <nav aria-label="Orbit" className="orbit-dock fixed z-40 lg:hidden">
      <div
        className="orbit-dock-track relative mx-auto grid max-w-lg rounded-full p-2"
        data-dragging={swipe.dragging || undefined}
        style={{
          gridTemplateColumns: `repeat(${slots}, minmax(0, 1fr))`,
          '--dock-slots': slots,
          '--dock-position': swipe.position,
        } as CSSProperties}
        {...swipe.handlers}
      >
        {activeIndex >= 0 && (
          <span
            aria-hidden="true"
            className="orbit-dock-pill pointer-events-none absolute rounded-full"
          />
        )}
        {DESTINATIONS.map((item, index) => {
          const Icon = item.icon;
          const active = item.href === root;
          return (
            <Link
              key={item.href}
              href={item.href}
              draggable={false}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'orbit-press relative z-10 flex h-12 items-center justify-center gap-1.5 rounded-full text-[13px] font-semibold transition-colors',
                index === Math.round(swipe.position) ? 'text-white' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {item.href === '/admin' && <AttentionBadge count={attention} className="left-[calc(50%-3rem)] top-1" />}
              <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.4 : 2} aria-hidden="true" />
              {item.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
