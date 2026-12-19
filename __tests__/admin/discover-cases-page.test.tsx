/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getNavItems } from '@/app/admin/config/navigation';
import DiscoverCasesPage from '@/app/admin/discover/cases/page';

const mockFetch = jest.fn();
const mockReplace = jest.fn();
let mockAdmin = true;
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => mockFetch(...args) }));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => mockAdmin }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => mockReplace }));

const url = '/api/admin/discover/cases';
const row = {
  number: 8, title: 'Pixel Quiz', reason: 'scam', createdAt: '2026-12-17T09:00:00Z',
  text: 'Private note', reporterId: 'made-up-id', held: false, reviewAt: null, heldAt: null, holdGen: 0, orphan: null, listingId: 'listing-8',
};
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const route = '/admin/discover/cases';

describe('Pages on Discover', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockReplace.mockReset();
    mockAdmin = true;
  });

  it('restricts the entry, page and read to super admins', () => {
    const user = { name: 'Huda', email: 'huda@example.test' };
    expect(getNavItems(user).some((entry) => entry.href === route)).toBe(false);
    expect(getNavItems({ ...user, isSuperAdmin: true }).find((entry) => entry.href === route)?.label).toBe('Pages on Discover');
    mockAdmin = false;
    const { container } = render(<DiscoverCasesPage />);
    expect(container.textContent).toBe('');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shows the private case and acts on its number, never sending text or the reporter back', async () => {
    const reviewAt = '2026-12-17T10:00:00.000Z';
    const heldAt = '2026-12-17T10:05:00.000Z';
    mockFetch.mockResolvedValueOnce(ok({ cases: [row], next: null }))
      .mockResolvedValueOnce(ok({ handled: true }))
      .mockResolvedValueOnce(ok({ cases: [{ ...row, held: true, reviewAt, heldAt, holdGen: 1 }], next: null }))
      .mockResolvedValueOnce(ok({ handled: true }))
      .mockResolvedValueOnce(ok({ cases: [], next: null }));
    render(<DiscoverCasesPage />);
    expect(await screen.findByText('Private note')).toBeTruthy();
    expect(screen.getByText('It tricks people (fake sign-in, scam)')).toBeTruthy();
    expect(screen.getByText('made-up-id')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hold' }));
    const release = await screen.findByRole('button', { name: 'Release' });
    expect(screen.getByText(/Maker asked for a review/)).toBeTruthy();
    expect(mockFetch.mock.calls[1]).toEqual([url, { method: 'PATCH', body: JSON.stringify({ action: 'hold', number: 8, reviewAt: null, heldAt: null, holdGen: 0, orphan: null, listingId: 'listing-8' }) }]);
    fireEvent.click(release);
    expect(await screen.findByText('No open cases.')).toBeTruthy();
    expect(mockFetch.mock.calls[3]).toEqual([url, { method: 'PATCH', body: JSON.stringify({ action: 'release', number: 8, reviewAt, heldAt, holdGen: 1, orphan: null, listingId: 'listing-8' }) }]);
  });

  it('shows no reason when the server redacted it, and reads the list again when the case changed under this tab', async () => {
    for (const status of [404, 409]) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(ok({ cases: [{ ...row, reason: null, text: null, reporterId: null }], next: null }))
        .mockResolvedValueOnce({ ok: false, status })
        .mockResolvedValueOnce(ok({ cases: [{ ...row, reason: null, text: null, reporterId: null, held: true, heldAt: '2026-12-17T10:05:00.000Z', holdGen: 1 }], next: null }));
      const { unmount } = render(<DiscoverCasesPage />);
      await screen.findByRole('button', { name: 'Hold' });
      expect(screen.queryByText('It tricks people (fake sign-in, scam)')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      // Not an error screen: what the server says the case is now
      expect(await screen.findByRole('button', { name: 'Release' })).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(3);
      unmount();
    }
  });

  it('requires a separate inspection of the original to release a hold that reached a copy', async () => {
    const source = { id: 'source-id', shownTitle: 'Original quiz', holdGen: 3 };
    mockFetch.mockResolvedValueOnce(ok({ cases: [{ ...row, source }], next: null }))
      .mockResolvedValueOnce(ok({ released: true }))
      .mockResolvedValueOnce(ok({ cases: [], next: null }));
    render(<DiscoverCasesPage />);
    const inspect = await screen.findByRole('button', { name: source.shownTitle });
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull();
    fireEvent.click(inspect);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText(source.id)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(await screen.findByText('No open cases.')).toBeTruthy();
    expect(mockFetch.mock.calls[1]).toEqual(['/api/admin/discover/listings/source-id/hold/3', { method: 'DELETE' }]);
  });

  it('reads the list again, with no error, when the hold the panel showed was replaced before Release', async () => {
    const source = { id: 'source-id', shownTitle: 'Original quiz', holdGen: 3 };
    mockFetch.mockResolvedValueOnce(ok({ cases: [{ ...row, source }], next: null }))
      .mockResolvedValueOnce({ ok: false, status: 409 })
      .mockResolvedValueOnce(ok({ cases: [{ ...row, source: { ...source, holdGen: 5 } }], next: null }));
    render(<DiscoverCasesPage />);
    fireEvent.click(await screen.findByRole('button', { name: source.shownTitle }));
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    // Back at the list, showing the hold as it is now; the next Release carries that one.
    fireEvent.click(await screen.findByRole('button', { name: source.shownTitle }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockFetch.mock.calls[1][0]).toBe('/api/admin/discover/listings/source-id/hold/3');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('sends the orphaned holds it was shown with a Release of them', async () => {
    const orphan = 'a'.repeat(24);
    mockFetch.mockResolvedValueOnce(ok({ cases: [{ ...row, held: true, orphan, reviewAt: '2026-12-17T10:00:00.000Z', heldAt: '2026-12-17T10:00:00.000Z' }], next: null }))
      .mockResolvedValueOnce(ok({ handled: true }))
      .mockResolvedValueOnce(ok({ cases: [], next: null }));
    render(<DiscoverCasesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Release' }));
    expect(await screen.findByText('No open cases.')).toBeTruthy();
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toMatchObject({ action: 'release', orphan });
  });

  it('shows a live source and the Release of orphaned holds side by side, and the Release sends the orphan token', async () => {
    const orphan = 'b'.repeat(24);
    const source = { id: 'source-id', shownTitle: 'Original quiz', holdGen: 3 };
    mockFetch.mockResolvedValueOnce(ok({ cases: [{ ...row, held: true, orphan, source, reviewAt: '2026-12-17T10:00:00.000Z', heldAt: '2026-12-17T10:00:00.000Z' }], next: null }))
      .mockResolvedValueOnce(ok({ handled: true }))
      .mockResolvedValueOnce(ok({ cases: [], next: null }));
    render(<DiscoverCasesPage />);
    expect(await screen.findByRole('button', { name: source.shownTitle })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(await screen.findByText('No open cases.')).toBeTruthy();
    expect(mockFetch.mock.calls[1][0]).toBe('/api/admin/discover/cases');
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toMatchObject({ action: 'release', orphan });
  });

  it('shows the report\'s listing beside the appeal\'s when they are not the same', async () => {
    mockFetch.mockResolvedValueOnce(ok({ cases: [{ ...row, title: 'Quiz, version two', reportedTitle: 'Quiz' }], next: null }));
    render(<DiscoverCasesPage />);
    expect(await screen.findByText('Quiz, version two', { exact: false })).toBeTruthy();
    expect(screen.getByText('Reported as', { exact: false })).toBeTruthy();
    expect(screen.getByText('Quiz')).toBeTruthy();
  });

  it('pages in Arabic, then drops the inbox immediately if a close is refused', async () => {
    const language = jest.spyOn(navigator, 'language', 'get').mockReturnValue('ar-KW');
    try {
      mockFetch.mockResolvedValueOnce(ok({ cases: [row], next: 8 }))
        .mockResolvedValueOnce(ok({ cases: [{ ...row, number: 7, title: null, itemId: 'deleted' }], next: null }))
        .mockResolvedValueOnce({ ok: false, status: 403 });
      const { container } = render(<DiscoverCasesPage />);
      expect(await screen.findByText('تخدع الناس (تسجيل دخول مزيّف، احتيال)')).toBeTruthy();
      expect(container.querySelector('section')?.dir).toBe('rtl');
      fireEvent.click(screen.getByRole('button', { name: 'المزيد من البلاغات' }));
      expect(await screen.findByText('deleted')).toBeTruthy();
      expect(mockFetch.mock.calls[1][0]).toBe(url + '?before=8');
      fireEvent.click(screen.getAllByRole('button', { name: 'إغلاق' })[1]);
      await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/admin'));
      expect(JSON.parse(mockFetch.mock.calls[2][1].body)).toEqual({ action: 'close', number: 7, reviewAt: null, heldAt: null, holdGen: 0, orphan: null, listingId: 'listing-8' });
      expect(screen.queryByText('Private note')).toBeNull();
    } finally {
      language.mockRestore();
    }
  });
});
