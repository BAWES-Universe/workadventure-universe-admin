import { ImageResponse } from 'next/og';
import { COVER_TONES, coverTone } from '@/lib/discover-cover';

/** The size chat apps ask a link's picture to be. */
export const COVER_SIZE = { width: 1200, height: 630 };
export type CoverFormat = 'brick_template' | 'app' | 'page' | 'markdown' | 'svg';
export type CoverSubject = { title: string; format: CoverFormat };

const KINDS: Record<CoverFormat, string> = { brick_template: 'Brick template', app: 'App', page: 'Page', markdown: 'Doc', svg: 'Picture' };

/**
 * The drawing tool shapes Latin writing only: Arabic would come out as separate letters in the wrong order, and other scripts would be fetched
 * from a font service while someone waits. Such a title is left out of the picture; the app showing the link writes the title right under it.
 */
export const drawable = (text: string) => /^[\u0020-\u024F\u2010-\u2027]*$/.test(text);

function Cover({ title, format, size }: CoverSubject & { size: number }) {
  const at = coverTone(title);
  const tone = COVER_TONES[at];
  // `size` is 1 for the one full picture and smaller for a tile of a collection's mosaic, where only the shape is drawn
  const full = size === 1;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%', background: tone.base, color: tone.ink, position: 'relative' }}>
      {full && (
        <div style={{ display: 'flex', position: 'absolute', top: 36, left: 36, padding: '8px 20px', borderRadius: 16, background: '#0a0814ba', color: '#fff', fontSize: 30 }}>
          {KINDS[format].toUpperCase()}
        </div>
      )}
      {format === 'brick_template' && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-around', width: 380 * size, height: 316 * size, background: tone.tile }}>
          <div style={{ width: 24 * size, height: 60 * size, background: '#211a33' }} />
          <div style={{ width: 24 * size, height: 60 * size, background: '#211a33' }} />
        </div>
      )}
      {format === 'app' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 18 * size, width: 860 * size }}>
          {[0, 1, 2, 3, 4, 5, 6, 7].map(i => <div key={i} style={{ width: 196 * size, height: 66 * size, borderRadius: 8, background: i === at + 2 ? '#17c77a' : tone.tile }} />)}
        </div>
      )}
      {/* A page's card cover is its title alone. Where the title is not drawn, a few lines of writing stand for the page */}
      {(format === 'page' || format === 'markdown' || format === 'svg') && !(full && drawable(title)) && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 34 * size }}>
          {[620, 520, 420].map(width => <div key={width} style={{ width: width * size, height: 56 * size, borderRadius: 12 * size, background: tone.tile }} />)}
        </div>
      )}
      {full && drawable(title) && (
        <div style={{ display: 'flex', justifyContent: 'center', maxWidth: 1060, marginTop: format === 'app' || format === 'brick_template' ? 56 : 0, fontSize: title.length > 24 ? 64 : 100, lineHeight: 1.2, textAlign: 'center' }}>
          {title.length > 60 ? `${title.slice(0, 59)}…` : title}
        </div>
      )}
    </div>
  );
}

/** One item's cover, or the first four of a collection's covers together. Never kept: a link switched off stops showing it. */
export function coverImage(subjects: CoverSubject[]) {
  const shown = subjects.slice(0, 4);
  const art = shown.length === 1 ? <Cover {...shown[0]} size={1} /> : (
    <div style={{ display: 'flex', flexWrap: 'wrap', width: '100%', height: '100%', background: '#0a0814', gap: 6 }}>
      {shown.map((subject, i) => (
        <div key={i} style={{ display: 'flex', width: 597, height: shown.length > 2 ? 312 : 630 }}><Cover {...subject} size={0.5} /></div>
      ))}
    </div>
  );
  return new ImageResponse(art, { ...COVER_SIZE, headers: { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer' } });
}

export const format = (kind: string): CoverFormat => (kind === 'brick_template' || kind === 'app' || kind === 'markdown' || kind === 'svg' ? kind : 'page');
