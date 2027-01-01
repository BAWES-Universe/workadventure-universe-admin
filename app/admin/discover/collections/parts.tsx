'use client';

import React from 'react';
import { brickCalled } from '@/lib/artifact-labels';
import type { Words } from './words';

export type Item = {
  kind: string; subjectId: string; version: number; title: string; makerName: string | null; brickName?: string | null;
  pictures?: { card: string | null }; artifactKind?: string | null; makerPicture?: string[]; listingId: string | null; epoch: number | null;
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
  const brick = item.brickName ? brickCalled(item.brickName) : null;
  if (item.makerName && brick) {
    const { makerName } = item;
    return w.withBrick.replace('{person}', () => makerName).replace('{brick}', () => brick);
  }
  return item.makerName ?? brick;
}

export function Cover({ item, className = '' }: { item: Pick<Item, 'title' | 'kind' | 'artifactKind' | 'pictures'>; className?: string; titled?: boolean }) {
  return (
    <span aria-hidden="true" className={`block aspect-[5/3] shrink-0 overflow-hidden rounded-lg bg-muted ${className}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- the stored card is already at display resolution */}
      {item.pictures?.card && <img alt="" loading="lazy" className="h-full w-full object-cover" width={740} height={444} src={item.pictures.card} />}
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
