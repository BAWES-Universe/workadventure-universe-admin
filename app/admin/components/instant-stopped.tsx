'use client';

import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';

const WHY: Record<string, string> = {
  failure_rate: 'too many runs failed',
  price_over_top: 'a run cost more than its highest price',
  price_drift: 'a price went up',
  provider_empty: 'the provider’s balance ran out',
  unreadable: 'its state could not be read',
};

export interface InstantStop {
  reason: string | null;
  at: string | null;
  retryAt: string | null;
}

/** The stop in an answer from /api/admin/instant, or null while Instant runs (or when the answer is not that answer). */
export function readInstantStop(answer: unknown): InstantStop | null {
  const pause = (answer as { pause?: { paused?: unknown; reason?: unknown; at?: unknown; retryAt?: unknown } } | null)?.pause;
  if (!pause || pause.paused !== true) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return { reason: text(pause.reason), at: text(pause.at), retryAt: text(pause.retryAt) };
}

/** The time, or the day and time when it is not today, in the viewer's own time. */
function clock(at: string | null): string | null {
  if (!at) return null;
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return when.toDateString() === new Date().toDateString() ? time : `${when.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

export function instantStopWords(stop: InstantStop): { title: string; next: string } {
  const at = clock(stop.at);
  const retry = clock(stop.retryAt);
  const after = retry ? `after ${retry}` : 'by itself';
  const price = stop.reason === 'price_drift' || stop.reason === 'price_over_top';
  return {
    title: `Instant Apps stopped itself${at ? ` at ${at}` : ''}: ${(stop.reason && WHY[stop.reason]) || 'something went wrong'}.`,
    next: price
      ? `It comes back by itself once every price reads no higher than expected. Checked again ${after}.`
      : `It tries again by itself ${after}, the next time a Brick asks.`,
  };
}

/**
 * Shown only while Instant has stopped itself, so the team sees why and when it is tried next. There is nothing to press: it
 * comes back by itself (lib/instant/recover). Super admins only (the Universe AI page is theirs).
 */
export function InstantStopped() {
  const [stop, setStop] = useState<InstantStop | null>(null);

  useEffect(() => {
    let gone = false;
    void (async () => {
      try {
        const { authenticatedFetch } = await import('@/lib/client-auth');
        const response = await authenticatedFetch('/api/admin/instant');
        if (!response.ok) return;
        const next = readInstantStop(await response.json());
        if (!gone) setStop(next);
      } catch {
        // The Instant limits below say when they cannot be loaded; nothing is added here
      }
    })();
    return () => {
      gone = true;
    };
  }, []);

  if (!stop) return null;
  const words = instantStopWords(stop);
  return (
    <div role="status" className="flex min-w-0 items-start gap-3 rounded-[18px] border border-amber-500/40 bg-card p-3.5" data-testid="instant-stopped">
      <TriangleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
      <div className="grid min-w-0 gap-1">
        <strong className="text-sm font-semibold leading-snug">{words.title}</strong>
        <span className="text-xs leading-snug text-muted-foreground">{words.next}</span>
      </div>
    </div>
  );
}
