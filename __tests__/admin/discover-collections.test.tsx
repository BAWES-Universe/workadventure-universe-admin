/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DiscoverCollections from '@/app/admin/discover/collections/page';
import { getNavItems } from '@/app/admin/config/navigation';

const replace = jest.fn();
const fetcher = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace }));
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetcher(...args) }));

const selected = { kind: 'artifact', subjectId: 'quiz', title: 'Pixel Quiz', version: 2, makerName: 'Sara', listingId: 'listing-a', epoch: 3 };
const second = { kind: 'brick_template', subjectId: 'racer', title: 'Racer', version: 1, makerName: 'Omar', listingId: 'listing-b', epoch: 1 };
const row = { id: 'arcade', title: 'Friday Arcade', intro: '', state: 'private', pinned: false, entries: [selected] };
const ok = (data: object) => ({ ok: true, json: () => Promise.resolve(data) });

beforeEach(() => {
  replace.mockReset();
  fetcher.mockReset();
});

it('hides the shelf manager from ordinary accounts and exits on a refused session', async () => {
  const route = '/admin/discover/collections';
  expect(getNavItems(null).some(item => item.href === route)).toBe(false);
  expect(getNavItems({ name: 'Omar', email: null }).some(item => item.href === route)).toBe(false);
  expect(getNavItems({ name: 'Sara', email: null, isSuperAdmin: true }).some(item => item.href === route)).toBe(true);
  fetcher.mockResolvedValue({ ok: false, status: 403 });
  render(<DiscoverCollections />);
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin'));
  expect(screen.queryByText('New collection')).toBeNull();
});

it('adds a listed version and waits for the refreshed checking state after pinning', async () => {
  const mutations: object[] = [];
  let changed = false;
  fetcher.mockImplementation(async (url, options) => {
    expect(url).toBe('/api/admin/discover/collections');
    const action = JSON.parse(options.body);
    if (action.action === 'candidates') return ok({ items: [selected, second] });
    if (action.action === 'mine') return ok({ collections: [changed ? { ...row, state: 'checking', pinned: true } : row] });
    mutations.push(action);
    if (action.action === 'pin') changed = true;
    return ok({});
  });
  render(<DiscoverCollections />);
  fireEvent.click(await screen.findByText('Add to collection'));
  await waitFor(() => expect(mutations).toEqual([{ action: 'add', id: 'arcade', kind: 'brick_template', subjectId: 'racer', version: 1 }]));
  await waitFor(() => expect((screen.getByText('Pin as a shelf') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByText('Pin as a shelf'));
  expect(await screen.findByText('Unpin shelf')).toBeTruthy();
  expect(screen.getByText(/Checking for Discover/)).toBeTruthy();
  expect(mutations[1]).toEqual({ action: 'pin', id: 'arcade', pinned: true });
});

it('requires an explicit version choice before replacing a moved listing', async () => {
  const changes: object[] = [];
  fetcher.mockImplementation(async (_url, options) => {
    const command = JSON.parse(options.body);
    if (command.action === 'mine') return ok({ collections: [{ ...row, entries: [{ ...selected, reviewReplacement: true }] }] });
    if (command.action === 'candidates') return ok({ items: [] });
    changes.push(command);
    return ok({});
  });
  render(<DiscoverCollections />);
  fireEvent.click(await screen.findByText('Review replacement'));
  expect(changes).toEqual([]);
  // What is about to be used is named and can be opened
  expect(screen.getByText('Version 2')).toBeTruthy();
  expect(screen.getByText('Open this version').getAttribute('href')).toBe('/a/quiz/v/2');
  fireEvent.click(screen.getByText('Use this version'));
  await waitFor(() => expect(changes).toEqual([{ action: 'replace', id: 'arcade', kind: 'artifact', subjectId: 'quiz', version: 2, listingId: 'listing-a', epoch: 3 }]));
});

it('asks for a new review when the listing under a reviewed replacement changes (another version, listing or epoch)', async () => {
  const changes: object[] = [];
  let entry: object = { ...selected, reviewReplacement: true };
  fetcher.mockImplementation(async (_url, options) => {
    const command = JSON.parse(options.body);
    if (command.action === 'mine') return ok({ collections: [{ ...row, entries: [entry] }] });
    if (command.action === 'candidates') return ok({ items: [] });
    changes.push(command);
    return ok({});
  });
  for (const next of [{ version: 3 }, { listingId: 'listing-c' }, { epoch: 4 }]) {
    entry = { ...selected, reviewReplacement: true };
    const { unmount } = render(<DiscoverCollections />);
    fireEvent.click(await screen.findByText('Review replacement'));
    expect(screen.getByText('Use this version')).toBeTruthy();
    entry = { ...selected, ...next, reviewReplacement: true };
    await waitFor(() => expect((screen.getByText('Pin as a shelf') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('Pin as a shelf')); // any change reloads the shelf
    await waitFor(() => expect(screen.queryByText('Use this version')).toBeNull());
    expect(await screen.findByText('Review replacement')).toBeTruthy();
    unmount();
  }
  expect(changes.filter(change => (change as { action: string }).action === 'replace')).toEqual([]);
});

it('names a template replacement\u2019s version without a page to open', async () => {
  fetcher.mockImplementation(async (_url, options) =>
    ok(JSON.parse(options.body).action === 'mine' ? { collections: [{ ...row, entries: [{ ...second, reviewReplacement: true }] }] } : { items: [] }));
  render(<DiscoverCollections />);
  fireEvent.click(await screen.findByText('Review replacement'));
  expect(screen.getByText('Version 1')).toBeTruthy();
  expect(screen.queryByText('Open this version')).toBeNull();
});
