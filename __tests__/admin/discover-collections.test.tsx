/** @jest-environment jsdom */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DiscoverCollections from '@/app/admin/discover/collections/page';
import { getNavItems } from '@/app/admin/config/navigation';

const replace = jest.fn();
// False is a page outside the shell, which draws its own way back
const pageBack = jest.fn<boolean, [string, () => void]>(() => false);
const fetcher = jest.fn();
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replace, usePageBack: (label: string, go: () => void) => pageBack(label, go) }));
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetcher(...args) }));

const selected = { kind: 'artifact', subjectId: 'quiz', title: 'Pixel Quiz', version: 2, makerName: 'Sara', brickName: 'Midas', listingId: 'listing-a', epoch: 3 };
const second = { kind: 'brick_template', subjectId: 'racer', title: 'Racer', version: 1, makerName: 'Omar', brickName: 'Racer', listingId: 'listing-b', epoch: 1 };
const row = { id: 'arcade', title: 'Friday Arcade', intro: '', state: 'private', pinned: false, entries: [selected] };
const ok = (data: object) => ({ ok: true, json: () => Promise.resolve(data) });

let collection: object;
let changes: Record<string, unknown>[];
let refuse: { status: number; error: string } | undefined;

beforeEach(() => {
  replace.mockReset();
  pageBack.mockReset();
  fetcher.mockReset();
  collection = row;
  changes = [];
  refuse = undefined;
  fetcher.mockImplementation(async (url, options) => {
    expect(url).toBe('/api/admin/discover/collections');
    const command = JSON.parse(options.body);
    if (command.action === 'mine') return ok({ collections: [collection] });
    if (command.action === 'candidates') return ok({ items: [selected, second] });
    if (refuse) return { ok: false, status: refuse.status, json: () => Promise.resolve({ error: refuse?.error }) };
    changes.push(command);
    return ok({});
  });
});

const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
async function openArcade() {
  const view = render(<DiscoverCollections />);
  await press(/Friday Arcade/);
  return view;
}
const settled = () => waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull());

it('hides the shelf manager from ordinary accounts and exits on a refused session', async () => {
  const route = '/admin/discover/collections';
  expect(getNavItems(null).some(item => item.href === route)).toBe(false);
  expect(getNavItems({ name: 'Omar', email: null }).some(item => item.href === route)).toBe(false);
  expect(getNavItems({ name: 'Sara', email: null, isSuperAdmin: true }).some(item => item.href === route)).toBe(true);
  fetcher.mockResolvedValue({ ok: false, status: 403, json: () => Promise.resolve({}) });
  render(<DiscoverCollections />);
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/admin'));
  expect(screen.queryByText('New collection')).toBeNull();
});

it('offers Save only after a change, and sends everything in one', async () => {
  await openArcade();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(screen.getAllByText('Sara with Midas Brick').length).toBeGreaterThan(0);
  fireEvent.focus(screen.getByRole('searchbox'));
  await press(/Racer/);
  expect(screen.getByText('Not saved yet')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saturday Arcade' } });
  fireEvent.keyDown(screen.getByRole('button', { name: /Move Racer/ }), { key: 'ArrowUp' });
  expect(screen.getByText('Racer is now number 1 of 2.')).toBeTruthy();
  expect(changes).toEqual([]);
  await press('Save');
  await waitFor(() => expect(changes).toEqual([{
    action: 'save', id: 'arcade', title: 'Saturday Arcade', intro: '',
    entries: [{ kind: 'brick_template', subjectId: 'racer', add: true }, { kind: 'artifact', subjectId: 'quiz' }],
    removed: [],
  }]));
});

it('removes from the row menu only when saved', async () => {
  await openArcade();
  await press('More for Pixel Quiz');
  expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe('/a/quiz/v/2');
  await press('Remove');
  expect(changes).toEqual([]);
  await press('Save');
  await waitFor(() => expect(changes).toEqual([{ action: 'save', id: 'arcade', title: 'Friday Arcade', intro: '', entries: [], removed: [{ kind: 'artifact', subjectId: 'quiz' }] }]));
});

it('keeps what was typed when a save is refused because the collection changed', async () => {
  await openArcade();
  refuse = { status: 409, error: 'changed' };
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saturday Arcade' } });
  await press('Save');
  expect(await screen.findByText(/Something changed here/)).toBeTruthy();
  expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Saturday Arcade');
  refuse = undefined;
  await press('Load it again');
  await waitFor(() => expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Friday Arcade'));
});

it('pins, makes private and deletes from one menu', async () => {
  collection = { ...row, state: 'public' };
  await openArcade();
  await press('More options');
  await press('Pin as a shelf');
  await settled();
  await press('More options');
  await press('Make private');
  await settled();
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  await press('More options');
  await press('Delete collection');
  await press('More options');
  await press('Delete collection');
  await waitFor(() => expect(changes).toEqual([
    { action: 'pin', id: 'arcade', pinned: true },
    { action: 'private', id: 'arcade' },
    { action: 'delete', id: 'arcade' },
  ]));
  confirm.mockRestore();
});

it('reviews a newer version and uses exactly the listing that was shown', async () => {
  collection = { ...row, entries: [{ ...selected, reviewReplacement: true, listedAt: new Date().toISOString() }] };
  await openArcade();
  expect(screen.getByText(/Visitors can’t see it until you check it/)).toBeTruthy();
  await press('Review');
  expect(screen.getByText('Sara changed Pixel Quiz')).toBeTruthy();
  expect(screen.getByText(/Published today/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open and try it' }).getAttribute('href')).toBe('/a/quiz/v/2');
  expect(changes).toEqual([]);
  await press('Use new version');
  await waitFor(() => expect(changes).toEqual([{ action: 'replace', id: 'arcade', kind: 'artifact', subjectId: 'quiz', version: 2, listingId: 'listing-a', epoch: 3 }]));
});

it('removes a reviewed item at once, and offers no page to open for a template', async () => {
  collection = { ...row, entries: [{ ...second, reviewReplacement: true }] };
  await openArcade();
  await press('Review');
  expect(screen.queryByRole('link', { name: 'Open and try it' })).toBeNull();
  await press('Remove from collection');
  await waitFor(() => expect(changes).toEqual([{ action: 'remove', id: 'arcade', kind: 'brick_template', subjectId: 'racer' }]));
});

it('hands Back to the bar inside the shell, so there is never a second one', async () => {
  pageBack.mockImplementation(() => true);
  await openArcade();
  await settled();
  expect(screen.queryByRole('button', { name: 'Collections' })).toBeNull();
  const [label, leave] = pageBack.mock.calls.at(-1)!;
  expect(label).toBe('Collections');
  act(() => leave());
  expect(await screen.findByRole('heading', { name: 'Collections on Discover' })).toBeTruthy();
});
