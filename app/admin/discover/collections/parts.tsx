'use client';

import React from 'react';
import { COVER_TONES, coverTone } from '@/lib/discover-cover';
import type { Words } from './words';

export type Item = {
  kind: string; subjectId: string; version: number; title: string; makerName: string | null; brickName?: string | null;
  artifactKind?: string | null; makerPicture?: string[]; listingId: string | null; epoch: number | null;
  reviewReplacement?: boolean; unavailable?: boolean; listedAt?: string;
};
export type Row = {
  id: string; title: string; intro: string; entries: Item[]; pinned: boolean;
  state: 'public' | 'private' | 'checking' | 'needs_changes' | 'cant_verify';
};

export const key = (item: Pick<Item, 'kind' | 'subjectId'>) => item.kind + ':' + item.subjectId;

/** The person with the Brick that made it, or whichever of the two may be named. A template is credited to its maker alone. */
export function creditLine(w: Words, item: Item) {
  if (item.kind === 'brick_template') return item.makerName;
  if (item.makerName && item.brickName) {
    const { makerName, brickName } = item;
    return w.withBrick.replace('{person}', () => makerName).replace('{brick}', () => brickName);
  }
  return item.makerName ?? item.brickName ?? null;
}

/** The game's plain cover: small without words, and `titled` as Discover's card shows it. */
export function Cover({ item, className = '', titled = false }: { item: Pick<Item, 'title' | 'kind' | 'artifactKind'>; className?: string; titled?: boolean }) {
  const tone = COVER_TONES[coverTone(item.title)];
  return (
    <span aria-hidden="true" className={`flex shrink-0 flex-col items-center justify-center gap-[8%] overflow-hidden rounded-lg [container-type:inline-size] ${className}`} style={{ background: tone.base, color: tone.ink }}>
      {item.kind === 'brick_template'
        ? <span className="block h-2/5 w-1/3" style={{ background: tone.tile }} />
        : item.artifactKind === 'app'
        ? <span className="grid w-3/4 grid-cols-4 gap-0.5">{[0, 1, 2, 3, 4, 5, 6, 7].map(i => <i key={i} className="block aspect-[3/1] rounded-sm" style={{ background: tone.tile }} />)}</span>
        : !titled && <span className="flex w-3/5 flex-col items-center gap-[max(4px,3cqi)]">{['w-full', 'w-4/5', 'w-3/5'].map(width => <i key={width} className={`block h-[max(4px,3cqi)] rounded-sm ${width}`} style={{ background: tone.tile }} />)}</span>}
      {titled && <span className="max-w-[88%] truncate font-mono font-bold [font-size:clamp(11px,9cqi,24px)]">{item.title}</span>}
    </span>
  );
}

export function Credit({ words, item }: { words: Words; item: Item }) {
  const line = creditLine(words, item);
  if (!line) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
      {!!item.makerPicture?.length && (
        <span aria-hidden="true" className="relative size-[19px] shrink-0 overflow-hidden rounded-full bg-muted">
          {item.makerPicture.map(layer => (
            // eslint-disable-next-line @next/next/no-img-element -- A Woka sheet: only its front frame shows.
            <img key={layer} alt="" src={layer} className="absolute top-0 max-w-none [image-rendering:pixelated]" style={{ width: '300%', height: '400%', left: '-100%' }} />
          ))}
        </span>
      )}
      <bdi className="truncate">{line}</bdi>
    </span>
  );
}
