import { artifactCredit, artifactKindLabel, brickCalled } from '@/lib/artifact-labels';
import { markdownDocument } from '@/lib/artifact-public';
import { heldPageDocument, sharedPageLeftScript } from '@/lib/shared-page-policy';
import { ArtifactPageFrame } from '@/components/artifact-frame';
import type { PublicView } from '@/lib/artifact-service';
import { PublicArtifactRender, type PublicOpening } from '@/components/public-artifact-render';
import { PagePaymentsBridge } from '@/components/page-payments-bridge';
import { DocumentFrame } from '@/components/document-frame';
import { RememberSeenPage, TakenBackOr } from '@/components/public-artifact-gone';
import { Emblem } from '@/components/emblem';
import { SharedPageButton } from '@/components/shared-page-button';
import { DownloadPill } from '@/components/artifact-download';
import { hasTable } from '@/lib/artifact-download';

/** The small quiet pill that opens Universe, under "This link is not available". A shared page has `SharedPageButton`. */
function MadeWithUniverse({ href }: { href: string }) {
  return (
    <a
      href={href}
      data-testid="madeWithUniverse"
      className="inline-flex h-7 items-center gap-[7px] rounded-full border border-white/12 bg-white/6 pl-[9px] pr-[11px] text-[11.5px] font-semibold leading-none text-[#b3acc7] no-underline hover:bg-white/10 hover:text-[#f3f1fa] [font-family:var(--font-inter),system-ui,sans-serif]"
    >
      <Emblem />
      Made with Universe
    </a>
  );
}

function Frame({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) {
  return (
    <main data-shared-page className="flex min-h-dvh flex-col gap-4 bg-[#0A0814] px-4 py-5 text-[#f3f1fa] [font-family:var(--font-inter),system-ui,sans-serif] pb-[max(1.25rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]">
      {children}
      <footer className="flex justify-end">{footer}</footer>
    </main>
  );
}

/**
 * The artifact itself in its locked frame, view only: a document drawn from its text, anything else from its own address.
 * A link in either opens in a new tab when tapped, as the other site itself (it never takes this page away).
 */
/** The lock on the artifact's own frame: its scripts run, and it has no origin of its own. */
const PAGE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox';
/**
 * The lock on the holder page, which alone also keeps Orbit's origin: a private page is sent so that only the game and
 * Orbit may frame it (`pagePolicy`), and the browser asks that of every page above it. Never for the artifact's own frame.
 */
const HOLDER_SANDBOX = `${PAGE_SANDBOX} allow-same-origin`;

/** `held`: on a page of Orbit's own, where the frame sits in a holder page (see `heldPageDocument`). */
function ArtifactFrame({ view, className, held = false, again }: { view: PublicView; className: string; held?: boolean; again?: () => void }) {
  if (view.content !== null) return <DocumentFrame title={view.title} html={markdownDocument(view.content)} className={className} />;
  const holder = held && view.url ? heldPageDocument(view.url, view.title, PAGE_SANDBOX) : undefined;
  return <ArtifactPageFrame title={view.title} url={view.url} held={holder} sandbox={holder ? HOLDER_SANDBOX : PAGE_SANDBOX} className={className} again={again} />;
}

/** The artifact's header and its locked box, the same as the game's window: view only. */
export function ArtifactBox({ view, mine = false, again }: { view: PublicView; mine?: boolean; again?: () => void }) {
  const kind = artifactKindLabel(view.kind);
  return (
    <>
      <header className="flex items-center gap-3" data-testid="publicArtifactHeader">
        <span aria-hidden="true" style={{ background: kind.color }} className="grid size-10 shrink-0 place-items-center rounded-lg text-[10px] font-bold tracking-wide text-white">
          {kind.badge}
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[17px] font-semibold leading-snug [font-family:var(--font-space-grotesk),system-ui,sans-serif]">{view.title}</h1>
          <p className="break-words text-[13px] text-[#b3acc7]">By {mine ? `you with ${brickCalled(view.makerName)}` : artifactCredit(view)}</p>
        </div>
      </header>
      {/* On paper the box is just the document: no border, corners, clipping or tint, so nothing of the document can be cut */}
      <div className="min-h-[60dvh] flex-1 overflow-hidden rounded-2xl border border-[#2a2638] bg-[#15121f] print:min-h-0 print:overflow-visible print:rounded-none print:border-0 print:bg-white">
        <ArtifactFrame view={view} className="block size-full min-h-[60dvh] border-0" held again={again} />
      </div>
    </>
  );
}

/**
 * What anyone with the link sees (Orbit #711): just the artifact, filling the window, with one small button floating in the
 * bottom right corner (`SharedPageButton`), whose card says who it is by. The title and version header stays in the game's window.
 */
export function PublicArtifact({ view, universeUrl, artifactId, opening, seenProof }: { view: PublicView; universeUrl: string; artifactId?: string; opening?: PublicOpening; seenProof?: string }) {
  return (
    <main data-shared-page className="fixed inset-0 bg-[#0A0814] print:relative print:inset-auto" data-testid="publicArtifact">
      {/* In the page before the frame is, see the script's own note */}
      {view.content === null && view.url ? <script dangerouslySetInnerHTML={{ __html: sharedPageLeftScript(view.url) }} /> : null}
      <ArtifactFrame view={view} className="block size-full border-0" />
      {/* So this browser can be told later if the owner takes the page back */}
      {artifactId && seenProof ? <RememberSeenPage artifactId={artifactId} proof={seenProof} /> : null}
      {artifactId && opening ? <PublicArtifactRender artifactId={artifactId} opening={opening} markdown={view.content !== null} /> : null}
      {artifactId && view.url !== null ? <PagePaymentsBridge artifactId={artifactId} version={view.version} /> : null}
      {/* Never on paper: the pills sit over the page only on screen */}
      <div className="fixed bottom-[max(0.75rem,env(safe-area-inset-bottom))] right-[max(0.75rem,env(safe-area-inset-right))] z-10 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-end gap-2 print:hidden">
        {view.content !== null ? <DownloadPill title={view.title} markdown={view.content} hasTables={hasTable(view.content)} /> : null}
        <SharedPageButton title={view.title} credit={artifactCredit(view)} universeUrl={universeUrl} artifactId={artifactId} />
      </div>
    </main>
  );
}

/**
 * Not there, switched off, run out or deleted: one answer for all of them. The one exception is a page this browser opened
 * before and its owner has taken back (`artifactId` lets it check that).
 */
export function LinkNotAvailable({ universeUrl, tryAgain = false, artifactId }: { universeUrl: string; tryAgain?: boolean; artifactId?: string }) {
  const usual = (
    <div className="grid flex-1 place-content-center gap-2 text-center" role="alert">
      <h1 className="text-[22px] font-bold [font-family:var(--font-space-grotesk),system-ui,sans-serif]">
        {tryAgain ? 'This could not be loaded' : 'This link is not available'}
      </h1>
      <p className="text-[15px] text-[#b3acc7]">
        {tryAgain ? 'Try again in a moment.' : 'It was turned off or the artifact was deleted.'}
      </p>
    </div>
  );
  return (
    <Frame footer={<MadeWithUniverse href={universeUrl} />}>
      {artifactId && !tryAgain ? <TakenBackOr artifactId={artifactId}>{usual}</TakenBackOr> : usual}
    </Frame>
  );
}
