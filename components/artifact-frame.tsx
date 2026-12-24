'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { ARTIFACT_LEFT } from '@/lib/shared-page-policy';

declare global {
  interface Window {
    /** Where the shared page's artifact was stopped from going (`SHARED_PAGE_LEFT_SCRIPT`). */
    artifactLeftFor?: string;
  }
}

/** The other website a stopped page was going to: its name, and its front page. Null for an address that is no website. */
export function otherSite(to: string): { name: string; address: string } | null {
  try {
    const url = new URL(to);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return { name: url.host, address: `${url.origin}/` };
  } catch {
    return null;
  }
}

const CHOICE = 'inline-flex min-h-12 w-full max-w-80 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border px-[18px] text-[15px] font-bold text-white no-underline';

/** Shown in place of a page that tried to send its reader to another website, the same words as in the game's window. */
export function ArtifactLeftScreen({ to, back }: { to: string; back: () => void }) {
  const site = otherSite(to);
  return (
    <div
      role="alert"
      data-testid="artifactLeft"
      className="flex size-full min-h-[inherit] flex-col items-center gap-3 overflow-auto p-6 text-center text-white [justify-content:safe_center] [background:radial-gradient(circle_at_50%_35%,#2a1d47_0%,#15121f_70%)] [font-family:var(--font-inter),system-ui,sans-serif]"
    >
      <span aria-hidden="true" className="grid size-[72px] shrink-0 place-items-center rounded-full bg-[#fbbf24]/15 text-[#fbbf24]">
        <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15.04 19.745c-.942 .55 -1.964 .976 -3.04 1.255a12 12 0 0 1 -8.5 -15a12 12 0 0 0 8.5 -3a12 12 0 0 0 8.5 3a12 12 0 0 1 .195 6.015M19 16v3m0 3v.01" />
        </svg>
      </span>
      <h2 className="m-0 mt-2 max-w-[24ch] text-[20px] font-bold leading-snug">This page tried to send you to another website</h2>
      {site ? (
        // A long name wraps: cut off, its end (the part that says whose it is) would be the part not seen
        <p dir="ltr" data-testid="artifactLeftSite" className="m-0 max-w-full rounded-xl border border-white/[.12] bg-white/[.06] px-[18px] py-2.5 text-[15px] font-bold [overflow-wrap:anywhere]">
          {site.name}
        </p>
      ) : null}
      <p className="m-0 mb-2 max-w-[34ch] text-[14px] leading-relaxed text-white/70">
        It isn&apos;t part of this page. Don&apos;t type a password there unless you know it.
      </p>
      <button type="button" data-testid="artifactLeftBack" onClick={back} className={`${CHOICE} border-transparent bg-[linear-gradient(90deg,#8629fc,#4156f6)]`}>
        Back to the page
      </button>
      {site ? (
        <a data-testid="artifactLeftOpen" href={site.address} target="_blank" rel="noopener noreferrer" className={`${CHOICE} border-white/[.14] bg-white/[.06]`}>
          Open in a new tab
        </a>
      ) : null}
    </div>
  );
}

/**
 * The locked frame of a page or drawing that has an address. When the page tries to go to another website the browser
 * stops it, and the screen saying so takes its place until the page is asked for again: never by itself, so a page that
 * leaves as soon as it opens cannot loop.
 *
 * `held` is the holder page the artifact sits in (`heldPageDocument`), which says when that happened; without it the frame
 * is the artifact's own, on the shared link page, whose policy the browser applies to it (`SHARED_PAGE_LEFT_SCRIPT`).
 */
export function ArtifactPageFrame({ title, url, held, sandbox, className }: { title: string; url: string | null; held?: string; sandbox: string; className: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [left, setLeft] = useState<string | null>(null);
  const holding = held !== undefined;

  // Before anything the frame loads can speak
  useLayoutEffect(() => {
    if (holding) {
      const heard = (event: MessageEvent) => {
        if (!frame.current || event.source !== frame.current.contentWindow || event.data?.universe !== ARTIFACT_LEFT) return;
        setLeft(String(event.data.to));
      };
      window.addEventListener('message', heard);
      return () => window.removeEventListener('message', heard);
    }
    const look = () => {
      if (window.artifactLeftFor !== undefined) setLeft(window.artifactLeftFor);
    };
    look();
    window.addEventListener(ARTIFACT_LEFT, look);
    return () => window.removeEventListener(ARTIFACT_LEFT, look);
  }, [holding]);

  if (left !== null) {
    return (
      <div className={className}>
        <ArtifactLeftScreen
          to={left}
          back={() => {
            delete window.artifactLeftFor;
            setLeft(null);
          }}
        />
      </div>
    );
  }
  return (
    <iframe
      ref={frame}
      title={title}
      sandbox={sandbox}
      {...(holding ? { srcDoc: held } : { src: url ?? undefined })}
      referrerPolicy="no-referrer"
      data-artifact-frame
      className={className}
    />
  );
}
