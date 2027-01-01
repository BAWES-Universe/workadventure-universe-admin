'use client';

import Link from 'next/link';
import { Children, isValidElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import { useArabic } from '../../hooks/use-arabic';
import styles from './scroll-row.module.css';

/** How wide the fade is at the row's edge. The CSS gets it as --fade, so a card is always placed clear of it. */
export const FADE = 56;
/** A tap that comes while the last one is still moving continues from where that one is going, not from where it is. */
const MOVING_MS = 700;

/**
 * Where ‹ › take the row: the next card that isn't fully clear of the fade on the right goes to the left, just clear
 * of the fade there, so the card before it sinks into the shadow; ‹ does the same the other way. Cards are
 * `{ left, right }` in the row's own scroll coordinates. Never further than the row can go, and a row that would stop
 * with its first card half under the fade goes to its start instead.
 */
export function stepTarget(cards: { left: number; right: number }[], scrollLeft: number, viewWidth: number, contentWidth: number, direction: 1 | -1) {
  const max = Math.max(0, contentWidth - viewWidth);
  let target = scrollLeft + direction * viewWidth * 0.8;
  if (direction === 1) {
    const next = cards.find((card) => card.right > scrollLeft + viewWidth - FADE + 1);
    if (next && next.left - FADE > scrollLeft + 1) target = next.left - FADE;
  } else {
    const before = [...cards].reverse().find((card) => card.left < scrollLeft + FADE - 1);
    // A card too wide to sit between both fades keeps its left edge clear instead.
    if (before) target = Math.min(before.right - (viewWidth - FADE), before.left - FADE);
  }
  if (target <= FADE) return 0;
  if (target >= max - FADE) return max;
  return target;
}

/** Share Orbit's controls with rows that already have their own header, layout and touch gestures. */
export function useScrollRow<T extends HTMLElement = HTMLDivElement>(
  label: string | { en: string; ar: string },
  order: string,
  enabled = true,
) {
  const row = useRef<T>(null);
  const arabic = useArabic() && typeof label !== 'string';
  const [more, setMore] = useState({ back: false, next: false });
  // Where the row was last seen and the tap that is still moving it, if any.
  const seen = useRef(0);
  const moving = useRef<{ target: number; until: number } | null>(null);
  const measure = useCallback(() => {
    const el = row.current;
    if (!el) return;
    seen.current = Math.abs(el.scrollLeft);
    const back = seen.current > 4;
    const next = seen.current + el.clientWidth < el.scrollWidth - 4;
    setMore((current) => (current.back === back && current.next === next ? current : { back, next }));
  }, []);
  useEffect(() => {
    const el = row.current;
    if (!el || !enabled) return;
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (const child of Array.from(el.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [measure, order, enabled, arabic]);
  // The cards changed their order (a room got busier) while the row sat at its start: the browser keeps the card it
  // was snapped to in view, which pushes the new first card out of sight, so the row goes back to its start.
  useLayoutEffect(() => {
    const el = row.current;
    moving.current = null;
    if (el && seen.current <= 4 && Math.abs(el.scrollLeft) > 4) el.scrollLeft = 0;
  }, [order]);
  const go = (direction: 1 | -1) => {
    const el = row.current;
    if (!el) return;
    const now = performance.now();
    const from = moving.current && now < moving.current.until ? moving.current.target : Math.abs(el.scrollLeft);
    // Measure from the reading edge. In an RTL scroller the browser reports negative offsets.
    const rtl = getComputedStyle(el).direction === 'rtl';
    const bounds = el.getBoundingClientRect();
    const edge = (rtl ? bounds.right : bounds.left) - el.scrollLeft;
    const cards = Array.from(el.children).map((child) => {
      const box = child.getBoundingClientRect();
      return rtl ? { left: edge - box.right, right: edge - box.left } : { left: box.left - edge, right: box.right - edge };
    });
    const target = stepTarget(cards, from, el.clientWidth, el.scrollWidth, direction);
    moving.current = { target, until: now + MOVING_MS };
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left: rtl ? -target : target, behavior: still ? 'auto' : 'smooth' });
  };
  const name = typeof label === 'string' ? label : arabic ? label.ar : label.en;
  const arrows = enabled && (more.back || more.next) ? (
    <span className={styles.arrows} dir={arabic ? 'rtl' : undefined}>
      <button type="button" className={styles.arrow} disabled={!more.back} aria-label={arabic ? `السابق: ${name}` : `Back: ${name}`} onClick={() => go(-1)}>
        <ChevronLeft aria-hidden="true" />
      </button>
      <button type="button" className={styles.arrow} disabled={!more.next} aria-label={arabic ? `المزيد: ${name}` : `More: ${name}`} onClick={() => go(1)}>
        <ChevronRight aria-hidden="true" />
      </button>
    </span>
  ) : null;
  const stopMoving = () => { moving.current = null; };
  const rowProps = {
    ref: row,
    style: { '--fade': `${FADE}px` } as CSSProperties,
    'data-back': more.back,
    'data-next': more.next,
    onScroll: measure,
    onWheel: stopMoving,
    onPointerDown: stopMoving,
  };
  return { arrows, rowProps, edges: styles.edges, arabic };
}

/**
 * A section of Orbit whose items scroll sideways: its title and count, one action, and the row. The row fades on the
 * side that has more; with a mouse there is nothing to swipe, so ‹ › sit by the action. Both hide when it all fits.
 * `empty` takes the row's place when there is nothing in it.
 */
export function ScrollSection({
  id,
  title,
  count,
  action,
  label,
  empty,
  className,
  testId,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  action?: { href: string; label: string; icon?: LucideIcon } | null;
  /** What the arrows move through, for their names: "Back: your timeline". */
  label: string;
  empty?: ReactNode;
  className?: string;
  testId?: string;
  children?: ReactNode;
}) {
  const order = Children.toArray(children)
    .map((child) => (isValidElement(child) ? String(child.key) : ''))
    .join('|');
  const { arrows, rowProps, edges } = useScrollRow(label, order, !empty);
  const Icon = action?.icon;
  return (
    <section className={`${styles.section} ${className ?? ''}`} aria-labelledby={id} data-testid={testId}>
      <div className={styles.head}>
        <h2 id={id} className="orbit-display">
          {title}
          {typeof count === 'number' && count > 0 && <span className={styles.count}>{count.toLocaleString()}</span>}
        </h2>
        <span className={styles.tools}>
          {action && (
            <Link href={action.href} className={styles.action}>
              {Icon && <Icon size={15} aria-hidden="true" />}
              {action.label}
            </Link>
          )}
          {arrows}
        </span>
      </div>
      {empty ?? (
        <div {...rowProps} className={`${styles.row} ${edges}`}>
          {children}
        </div>
      )}
    </section>
  );
}
