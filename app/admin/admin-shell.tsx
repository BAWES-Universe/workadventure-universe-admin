'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { authenticatedFetch, getClientSessionId } from '@/lib/client-auth';
import { isInsideFrame } from '@/lib/orbit-frame';
import type { OrbitView } from '@/lib/orbit-bridge';
import { rememberResumePath } from '@/lib/resume-path';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import OrbitBridge from './components/orbit-bridge';
import { AdminBootstrapProvider, type AdminBootstrap } from './admin-bootstrap-context';
import { OrbitFrameProvider, type PageBack, type OrbitFrameState } from './orbit-frame-context';
import { resolveRoute } from './config/routes';
import { sectionOf } from './components/shell/root-of';
import WorkAdventureProvider from './workadventure-provider';
import { useWorkAdventure } from './workadventure-context';
import { OrbitLoader } from './components/shell/orbit-loader';
import { TopBar } from './components/shell/top-bar';
import { BottomNav } from './components/shell/bottom-nav';
import { Sidebar } from './components/shell/sidebar';
import { MenuSheet } from './components/shell/menu-sheet';
import { PageTransition } from './components/shell/page-transition';
import { preloadWoka } from './components/profile-card';
import LeavingPage from './components/leaving-page';

function loginRedirect() {
  const redirect = `${window.location.pathname}${window.location.search}`;
  // What sits after the # (a device's link secret) goes along after the # too, so no server ever sees it
  window.location.replace(`/admin/login?redirect=${encodeURIComponent(redirect)}${window.location.hash}`);
}

/**
 * Orbit's shell: one steady frame around every page.
 *
 * It loads the session once and keeps the bars in place from then on. Going from page to page never shows a
 * loader over everything: the page arrives inside the frame, and fetches what it needs itself. Each page visit
 * re-checks the session in the background (Home also refreshes its numbers); only a session that is gone sends
 * you to sign in.
 */
/** A page in Orbit's own history, and the section it was lit under. */
interface HistoryEntry {
  path: string;
  section: string;
}

export default function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [bootstrap, setBootstrap] = useState<AdminBootstrap | null>(null);
  // An error belongs to the request that failed: another page or another try hides it at once.
  const [failure, setFailure] = useState<{ message: string; request: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<OrbitView>('compact');
  // The day an account that asked to be deleted goes: while it waits, "Keep my account" is all there is to see.
  const [leaving, setLeaving] = useState<string | null>(null);
  const hasBootstrap = bootstrap !== null;
  // The visit the numbers last answered: until this visit's arrive, a page sees an earlier visit's numbers. A refresh
  // within the visit (the game's, or Try again) keeps them current: they answer this visit already.
  const [numbersFor, setNumbersFor] = useState<string | null>(null);

  // Each arrival on a page is its own visit, so coming back to a page never reuses the last visit's answer.
  const [visit, setVisit] = useState({ pathname, count: 0 });
  if (visit.pathname !== pathname) setVisit({ pathname, count: visit.count + 1 });
  const visitKey = `${visit.count}|${pathname}`;
  const request = `${attempt}|${visitKey}`;
  // The first load, every visit to Orbit, You or Space, and a change in the game bring the numbers too; elsewhere,
  // only the session is re-checked.
  const rootPage = pathname === '/admin' || pathname === '/admin/you' || pathname === '/admin/space';
  const error = failure?.request === request ? failure.message : null;
  // Trying again shows the loader, not the last error, until the answer comes.
  const load = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);
  // Set when the game says something changed: loads bring fresh numbers wherever you are until one arrives.
  const wantBootstrap = useRef(false);
  const refreshFromGame = useCallback(() => {
    wantBootstrap.current = true;
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (pathname === '/admin/login') return;
    if (!getClientSessionId()) {
      loginRedirect();
      return;
    }

    const controller = new AbortController();
    const endpoint = !hasBootstrap || rootPage || wantBootstrap.current ? '/api/admin/bootstrap' : '/api/auth/me';
    void authenticatedFetch(endpoint, { signal: controller.signal })
      .then(async (response) => {
        if (controller.signal.aborted) return;
        if (response.status === 401) return loginRedirect();
        if (response.status === 403) {
          const refused = (await response.json().catch(() => null)) as { leaving?: { dueAt: string } } | null;
          if (refused?.leaving) return setLeaving(refused.leaving.dueAt);
        }
        if (!response.ok) throw new Error('Unable to load your Orbit');
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (data.leaving) return setLeaving(data.leaving.dueAt);
        // Only fresh numbers answer the game's ask; a failed or abandoned load leaves it for the next one.
        if (endpoint === '/api/admin/bootstrap') {
          wantBootstrap.current = false;
          setNumbersFor(visitKey);
        }
        setFailure(null);
        setBootstrap((current) =>
          endpoint === '/api/admin/bootstrap'
            ? {
                ...(data as AdminBootstrap),
                // A refresh that could not read your Woka keeps the one already known, never a blank.
                woka: (data as AdminBootstrap).woka?.length ? (data as AdminBootstrap).woka : current?.woka ?? (data as AdminBootstrap).woka,
              }
            : {
                version: 1,
                user: data.user,
                stats: current?.stats ?? { universes: 0, worlds: 0, rooms: 0, users: 0 },
                woka: current?.woka,
                mine: current?.mine,
                startRoom: current?.startRoom,
              },
        );
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setFailure({ message: cause instanceof Error ? cause.message : 'Unable to load your Orbit', request });
        }
      });

    return () => controller.abort();
    // `hasBootstrap` only decides the endpoint; a change of it must not start another request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, pathname]);

  // Your Woka's pictures load as soon as the shell knows them, before any page asks to draw them.
  const wokaKey = bootstrap?.woka?.join('\n') ?? '';
  useEffect(() => {
    if (wokaKey) preloadWoka(wokaKey.split('\n'));
  }, [wokaKey]);

  if (pathname === '/admin/login') return <main>{children}</main>;

  if (leaving) return <LeavingPage dueAt={leaving} />;

  if (!bootstrap) {
    if (error) {
      return (
        <div className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
          <p className="text-sm text-muted-foreground">{error}</p>
          <Button onClick={load}>Try again</Button>
        </div>
      );
    }
    return <OrbitLoader className="min-h-dvh" />;
  }

  return (
    <AdminBootstrapProvider value={bootstrap} fresh={!rootPage || numbersFor === visitKey}>
      <WorkAdventureProvider>
        <OrbitBridge onRefresh={refreshFromGame} onView={setView} />
        <ShellChrome view={view} user={bootstrap.user} error={error} retry={load}>
          {children}
        </ShellChrome>
      </WorkAdventureProvider>
    </AdminBootstrapProvider>
  );
}

function ShellChrome({
  children,
  view,
  user,
  error,
  retry,
}: {
  children: React.ReactNode;
  view: OrbitView;
  user: AdminBootstrap['user'];
  error: string | null;
  retry: () => void;
}) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const router = useRouter();
  const { wa } = useWorkAdventure();
  const [menuOpen, setMenuOpen] = useState(false);
  const inFrame = useMemo(() => isInsideFrame(), []);
  const route = useMemo(() => resolveRoute(pathname), [pathname]);

  // Where Orbit is, for the game to bring Orbit back to after a reconnect (see lib/resume-path.ts).
  useEffect(() => {
    if (inFrame) rememberResumePath(`${pathname}${window.location.search}`);
  }, [inFrame, pathname, search]);

  // Orbit's own history this visit: the pages behind (Back) and ahead (Forward), as addresses, each with the section
  // it was lit under. A popstate is read by comparing the new address with both ends, so Back and Forward (the
  // browser's, or ours) keep the stacks right. A page we don't recognise from either end starts a fresh path. Back
  // goes to the page behind when there is one, named after it; otherwise the page's parent takes the current page's
  // place.
  const behind = useRef<HistoryEntry[]>([]);
  const ahead = useRef<HistoryEntry[]>([]);
  const lastPath = useRef(pathname);
  const popping = useRef(false);
  const replacing = useRef(false);
  const [behindTop, setBehindTop] = useState<string | null>(null);
  // The section lit in the rail and menu (Home, Space or You). A universe, world, room or person is reached from more
  // than one, so it keeps the section you came from; Back and Forward return each visit to the section it had.
  const [lastSection, setLastSection] = useState(() => sectionOf(pathname, null));
  const litSection = useRef(lastSection);
  const section = sectionOf(pathname, lastSection);

  useEffect(() => {
    const onPopState = () => {
      popping.current = true;
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const previousPath = lastPath.current;
    if (pathname === previousPath) {
      popping.current = false;
      return;
    }
    lastPath.current = pathname;
    // The replace flag belongs to this page: read it now, so a page still settling can't take it.
    const replaced = replacing.current;
    replacing.current = false;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      // The page before is read at settle time: one still settling has taken its section by now.
      const previous: HistoryEntry = { path: previousPath, section: litSection.current };
      let lit: string | null = null;
      if (popping.current) {
        // Several Back or Forward presses can land before one render: walk as many steps as the browser did.
        const back = behind.current.findLastIndex((entry) => entry.path === pathname);
        const forward = ahead.current.findLastIndex((entry) => entry.path === pathname);
        if (back !== -1) {
          const passed = behind.current.splice(back);
          lit = passed.shift()!.section;
          ahead.current.push(previous, ...passed.reverse());
        } else if (forward !== -1) {
          const passed = ahead.current.splice(forward);
          lit = passed.shift()!.section;
          behind.current.push(previous, ...passed.reverse());
        } else {
          behind.current = [];
          ahead.current = [];
        }
      } else if (!replaced) {
        behind.current.push(previous);
        ahead.current = [];
      }
      lit ??= sectionOf(pathname, previous.section);
      litSection.current = lit;
      setLastSection(lit);
      popping.current = false;
      setBehindTop(behind.current[behind.current.length - 1]?.path ?? null);
    };
    if (popping.current || replaced) {
      settle();
      return;
    }
    // Next can render a Back or Forward before the browser's popstate reaches us, in the same task: a page that looks
    // new waits for the end of that task before it counts as one. Another page before then settles this one first.
    const timer = window.setTimeout(settle);
    return () => {
      window.clearTimeout(timer);
      settle();
    };
  }, [pathname]);

  const goBack = useCallback(() => {
    if (behind.current.length > 0) {
      router.back();
      return;
    }
    if (route.parent) {
      // The first page of this visit: its parent takes its place, so the browser's Back still closes Orbit.
      replacing.current = true;
      router.replace(route.parent);
    }
  }, [router, route.parent]);
  // A page sends you on in its own place (a saved form, a deleted thing): the history keeps what was behind it.
  const replacePage = useCallback(
    (path: string) => {
      // The same page with another query never reaches the history above, so it must not leave the flag set.
      if (path.split(/[?#]/)[0] !== lastPath.current) replacing.current = true;
      router.replace(path);
    },
    [router],
  );
  // What Back says: the page it really returns to.
  const backLabel = behindTop ? resolveRoute(behindTop).title : route.parentTitle;

  const [pageBack, setPageBack] = useState<PageBack | null>(null);

  const closeOrbit = useCallback(() => {
    if (!inFrame) return;
    try {
      wa?.ui.modal.closeModal();
    } catch (cause) {
      console.warn('[Orbit] Could not close through the game', cause);
    }
  }, [inFrame, wa]);

  // Escape closes only the top layer: a dialog or menu handles it itself (and says so), an edited field lets go of
  // focus, and with nothing above the page, Orbit closes. Keys pressed here never reach the game.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      // Ctrl+K (Cmd+K on a Mac) opens and closes the menu from anywhere, unless another dialog is open.
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        const otherDialog = document.querySelector('[role="dialog"][data-state="open"]:not(#orbit-menu), [role="alertdialog"][data-state="open"]');
        if (otherDialog) return;
        event.preventDefault();
        setMenuOpen(!menuOpen);
        return;
      }
      if (event.key !== 'Escape') return;
      if (menuOpen) {
        setMenuOpen(false);
        return;
      }
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active.matches('input, textarea, select, [contenteditable="true"]')
      ) {
        active.blur();
        return;
      }
      closeOrbit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [menuOpen, closeOrbit]);

  const frame: OrbitFrameState = useMemo(
    () => ({ inFrame, view, route, section, goBack: pageBack?.go ?? goBack, backLabel: pageBack?.label ?? backLabel, replacePage, setPageBack, closeOrbit, menuOpen, setMenuOpen }),
    [inFrame, view, route, section, goBack, backLabel, pageBack, replacePage, closeOrbit, menuOpen],
  );

  return (
    <OrbitFrameProvider value={frame}>
      <div className="min-h-dvh bg-background" style={{ ['--sidebar-width' as string]: '5.5rem' }}>
        <div className="orbit-orbs" aria-hidden="true">
          <i />
          <i />
        </div>
        <Sidebar />
        <div className="flex min-h-dvh flex-col lg:pl-[var(--sidebar-width)]">
          <TopBar isSuperAdmin={Boolean(user?.isSuperAdmin)} />
          {/* Before the page in the DOM, so that as a strip under the bar (a desktop panel) it sticks there. */}
          <BottomNav />
          {error && (
            <div className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm sm:mx-6">
              <span>{error}</span>
              <Button size="sm" variant="outline" onClick={retry}>
                Retry
              </Button>
            </div>
          )}
          <main
            id="orbit-main"
            className={cn('orbit-above-orbs mx-auto w-full max-w-7xl flex-1 px-4 pt-4 sm:px-6 lg:px-8 lg:pt-6', route.parent === null && 'orbit-dock-space')}
            style={{ paddingBottom: route.parent === null ? 'calc(var(--bottombar-height) + var(--safe-bottom) + 1.5rem)' : '2rem' }}
          >
            <PageTransition key={pathname}>{children}</PageTransition>
          </main>
        </div>
        <MenuSheet user={user} />
      </div>
    </OrbitFrameProvider>
  );
}
