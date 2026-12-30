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

export function Cover({ item, className = '' }: { item: Pick<Item, 'title' | 'kind' | 'artifactKind'>; className?: string }) {
  const tone = COVER_TONES[coverTone(item.title)];
  return (
    <span aria-hidden="true" className={`grid shrink-0 place-items-center overflow-hidden rounded-lg ${className}`} style={{ background: tone.base, color: tone.ink }}>
      {item.kind === 'brick_template'
        ? <span className="block h-2/5 w-1/3" style={{ background: tone.tile }} />
        : item.artifactKind === 'app'
        ? <span className="grid w-3/4 grid-cols-4 gap-0.5">{[0, 1, 2, 3, 4, 5, 6, 7].map(i => <i key={i} className="block h-1.5 rounded-sm" style={{ background: tone.tile }} />)}</span>
        : <span className="max-w-full truncate px-1 font-mono text-[10px] font-bold">{item.title}</span>}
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
