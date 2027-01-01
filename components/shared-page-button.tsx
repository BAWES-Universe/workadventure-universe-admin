'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Emblem } from '@/components/emblem';

/** How long the button shows its words before it shrinks to the emblem and the X, so it covers less of the page. */
export const SHRINK_AFTER_MS = 4000;

/** Where "Remove" is remembered: one entry for each page, on this device. */
export const removedKey = (artifactId: string) => `orbit.sharedPageButtonRemoved:${artifactId}`;

/** True when this device took the button away for this page. A browser that refuses storage keeps it for the visit only. */
function wasRemoved(artifactId: string | undefined): boolean {
  if (!artifactId) return false;
  try {
    return window.localStorage.getItem(removedKey(artifactId)) !== null;
  } catch {
    return false;
  }
}

/** Nothing else writes the entry while the page is open, so there is nothing to listen for. */
const subscribe = () => () => {};

/**
 * The one mark on a shared page: "Made with Universe" and an X in one button, bottom right. A tap anywhere on it opens a
 * small card (the page's title, who it is by, "Open Universe", "Remove"); only "Remove" takes the button away, for this
 * page on this device. The page is a frame whose taps this document never sees, so a clear layer behind the card closes it.
 */
export function SharedPageButton({ title, credit, universeUrl, artifactId }: { title: string; credit: string; universeUrl: string; artifactId?: string }) {
  // Nothing on the server and while hydrating: a removed button must never flash up before the device is asked
  const removedBefore = useSyncExternalStore(subscribe, () => wasRemoved(artifactId), () => true);
  const [removed, setRemoved] = useState(false);
  const [open, setOpen] = useState(false);
  const [small, setSmall] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const last = useRef<HTMLButtonElement>(null);
  const shown = !removedBefore && !removed;

  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setSmall(true), SHRINK_AFTER_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  useEffect(() => {
    if (!open) return;
    // The card itself takes focus: a keyboard goes on into it, and a finger gets no ring round a choice it never made
    card.current?.focus();
    // Escape, or Tab past the card's last choice (there may be nothing after it for focus to go to), puts the card away
    const keys = (event: KeyboardEvent) => {
      const pastEnd = event.key === 'Tab' && !event.shiftKey && document.activeElement === last.current;
      if (event.key !== 'Escape' && !pastEnd) return;
      event.preventDefault();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [open]);

  if (!shown) return null;

  function remove() {
    if (artifactId) {
      try {
        window.localStorage.setItem(removedKey(artifactId), '1');
      } catch {
        // Storage refused: gone for this visit
      }
    }
    setRemoved(true);
  }

  /** Tabbing out of the button and its card puts the card away. A tap that focuses nothing (Safari) has no next element. */
  function left(event: React.FocusEvent<HTMLDivElement>) {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }

  const collapsed = small && !open;
  const row = 'flex min-h-11 w-full items-center gap-2.5 border-t border-white/10 px-3.5 text-left text-[13px] font-semibold hover:bg-white/8';
  return (
    <div onBlur={left} className="[font-family:var(--font-inter),system-ui,sans-serif]">
      {open ? <div aria-hidden="true" data-testid="sharedPageAway" onClick={() => setOpen(false)} className="fixed inset-0 cursor-default" /> : null}
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((was) => !was)}
        aria-label="Made with Universe"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="madeWithUniverse"
        data-collapsed={collapsed || undefined}
        // Drawn small so it covers little; the area that takes a tap reaches past it (44px tall)
        className={`orbit-touch-exempt relative inline-flex h-7 items-center rounded-full border border-white/12 pl-[9px] pr-[9px] text-[11.5px] font-semibold leading-none text-[#b3acc7] shadow-[0_4px_14px_rgba(0,0,0,.35)] backdrop-blur-[6px] before:absolute before:-inset-2 before:content-[''] hover:text-[#f3f1fa] ${
          open ? 'bg-[#0A0814]/90 text-[#f3f1fa]' : 'bg-[#0A0814]/72 hover:bg-[#0A0814]/90'
        }`}
      >
        <Emblem />
        <span className={`overflow-hidden whitespace-nowrap transition-[max-width,margin,opacity] duration-300 motion-reduce:transition-none ${collapsed ? 'ml-0 max-w-0 opacity-0' : 'ml-[7px] max-w-[11rem] opacity-100'}`}>
          Made with Universe
        </span>
        <span aria-hidden="true" className="mx-[7px] h-3.5 w-px bg-white/20" />
        <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true" className="shrink-0">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
      {open ? (
        <div
          ref={card}
          role="dialog"
          aria-label={title}
          tabIndex={-1}
          data-testid="sharedPageCard"
          // Held against the corner the row of pills sits in, not the button, so it stays on screen wherever the button is
          className="absolute bottom-full right-0 mb-2 max-h-[calc(100dvh-4.5rem)] w-[min(16.5rem,calc(100vw-1.5rem))] overflow-y-auto rounded-2xl border border-white/15 bg-[#15121f] text-left text-[#f3f1fa] shadow-[0_10px_30px_rgba(0,0,0,.5)] outline-none"
        >
          <div className="px-3.5 py-3 [overflow-wrap:anywhere]">
            <p dir="auto" className="m-0 text-[14px] font-semibold leading-snug">{title}</p>
            <p data-testid="publicArtifactBy" className="m-0 mt-0.5 text-[12px] leading-snug text-[#b3acc7]">By {credit}</p>
          </div>
          <a href={universeUrl} target="_blank" rel="noopener" data-testid="openUniverse" onClick={() => setTimeout(() => setOpen(false))} className={`${row} text-[#f3f1fa] no-underline`}>
            <Emblem />
            <span className="flex-1">Open Universe</span>
            <span aria-hidden="true" className="text-[#b3acc7]">↗</span>
          </a>
          <button ref={last} type="button" data-testid="removeSharedPageButton" onClick={remove} className={`${row} text-[#b3acc7]`}>
            <span aria-hidden="true" className="grid w-[11px] place-items-center">✕</span>
            Remove
          </button>
        </div>
      ) : null}
    </div>
  );
}
