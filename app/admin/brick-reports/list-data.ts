'use client';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useReplacePage } from '@/app/admin/orbit-frame-context';
import type { CloseWay, Inbox, ReportArea, ReportKind, ReportTab } from './brick-reports-types';

/**
 * What the list shows and how, kept for this visit: going to a problem and back finds the same tab, filters, open groups and rows, and on
 * a wide screen the list beside a problem does not start over. Rows only move when the list is read again (on arriving, and after a move).
 */
export interface ListView {
  tab: ReportTab;
  part: ReportArea | null;
  kind: ReportKind | null;
  /** On the Closed tab, in place of the kind: how it was closed. */
  way: CloseWay | null;
  /** Only the problems first reported in the newest version. */
  newSince: boolean;
  search: string;
  open: Record<'high' | 'medium' | 'low' | 'idea', boolean>;
}

const START: ListView = { tab: 'new', part: null, kind: null, way: null, newSince: false, search: '', open: { high: true, medium: true, low: false, idea: false } };
const KEY = 'brick-reports-view';

let inboxSeen: Inbox | null = null;
let viewNow: ListView | null = null;
let scrolled = 0;
const listeners = new Set<() => void>();

function readView(): ListView {
  if (viewNow) return viewNow;
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(KEY) ?? '{}') as Partial<ListView>;
    viewNow = { ...START, ...kept, open: { ...START.open, ...kept.open } };
  } catch {
    viewNow = START;
  }
  return viewNow;
}

export function useListView(): [ListView, (change: Partial<ListView>) => void] {
  const view = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readView,
    () => START,
  );
  const change = useCallback((next: Partial<ListView>) => {
    viewNow = { ...readView(), ...next };
    try {
      window.sessionStorage.setItem(KEY, JSON.stringify(viewNow));
    } catch {
      // Storage turned off: the view still holds for this page
    }
    listeners.forEach((listener) => listener());
  }, []);
  return [view, change];
}

/** Where the list beside a problem was scrolled to. */
export const listScroll = { get: () => scrolled, set: (top: number) => void (scrolled = top) };

/** Forgets what was read, for tests and for someone who turns out not to be allowed. */
export function forgetList() {
  inboxSeen = null;
  viewNow = null;
  scrolled = 0;
}

/** The whole list. `on` is false where no list is shown, so nothing is read for it. */
export function useInbox(on: boolean) {
  const replacePage = useReplacePage();
  const [inbox, setInbox] = useState<Inbox | null>(() => inboxSeen);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    setFailed(false);
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/brick-reports');
      if (mine !== latest.current) return;
      if (response.status === 401 || response.status === 403) {
        forgetList();
        replacePage('/admin');
        return;
      }
      if (!response.ok) throw new Error('load');
      const next = (await response.json()) as Inbox;
      if (mine !== latest.current) return;
      inboxSeen = next;
      setInbox(next);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [replacePage]);
  useEffect(() => {
    if (on) void reload();
  }, [on, reload]);
  return { inbox, failed, reload };
}

/** Whether there is room for the list beside a problem. */
const WIDE = '(min-width: 1100px)';
export function useWide() {
  return useSyncExternalStore(
    (listener) => {
      const query = window.matchMedia?.(WIDE);
      query?.addEventListener('change', listener);
      return () => query?.removeEventListener('change', listener);
    },
    () => !!window.matchMedia?.(WIDE).matches,
    () => false,
  );
}
