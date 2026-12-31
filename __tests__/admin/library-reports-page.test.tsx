/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getNavItems } from '@/app/admin/config/navigation';
import LibraryReportsPage from '@/app/admin/library-reports/page';

const mockFetch = jest.fn();
// One function for the life of the page, as the real hook gives
const mockReplace = jest.fn();
let mockAdmin = true;
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => mockFetch(...args) }));
jest.mock('@/app/admin/admin-bootstrap-context', () => ({ useIsSuperAdmin: () => mockAdmin }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => mockReplace }));

const url = '/api/admin/library-reports';
const row = { number: 8, title: 'Launch plan', nowTitle: null, universe: 'Falcon Studio', addedBy: 'Sara', copy: 'deleted', reporterId: 'made-up-id', createdAt: '2026-12-23T09:00:00Z' };
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

describe('Library reports', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockAdmin = true;
  });

  it('restricts the entry, page and read to super admins', () => {
    const user = { name: 'Huda', email: 'huda@example.test' };
    expect(getNavItems(user).some((entry) => entry.href === '/admin/library-reports')).toBe(false);
    expect(getNavItems({ ...user, isSuperAdmin: true }).find((entry) => entry.href === '/admin/library-reports')?.label).toBe('Library reports');
    mockAdmin = false;
    const { container } = render(<LibraryReportsPage />);
    expect(container.textContent).toBe('');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shows a report with its universe and reporter, and closes the one that was shown', async () => {
    mockFetch.mockResolvedValueOnce(ok({ reports: [row], next: null, removed: [], removedNext: null })).mockResolvedValueOnce(ok({ closed: true })).mockResolvedValueOnce(ok({ reports: [], next: null, removed: [], removedNext: null }));
    const { container } = render(<LibraryReportsPage />);
    await screen.findByText('Launch plan');
    for (const words of ['Falcon Studio', 'Sara', 'made-up-id', 'Deleted']) expect(container.textContent).toContain(words);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await screen.findByText('No reports waiting');
    await waitFor(() => expect(mockFetch).toHaveBeenNthCalledWith(2, url, { method: 'PATCH', body: JSON.stringify({ number: 8, createdAt: row.createdAt }) }));
  });

  it('asks for the next page after the last report shown, by its time and number', async () => {
    mockFetch
      .mockResolvedValueOnce(ok({ reports: [row], next: { number: 8, createdAt: row.createdAt }, removed: [], removedNext: null }))
      .mockResolvedValueOnce(ok({ reports: [{ ...row, number: 9, title: 'Older one' }], next: null, removed: [], removedNext: null }));
    render(<LibraryReportsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'More reports' }));
    await screen.findByText('Older one');
    expect(screen.getByText('Launch plan')).toBeTruthy();
    expect(mockFetch.mock.calls[1][0]).toBe(`${url}?before=8&beforeAt=${encodeURIComponent(row.createdAt)}`);
  });

  it('removes a copy only with a reason, keeps what was typed when it fails, and puts it back', async () => {
    const there = { ...row, itemId: 'item-1', copy: 'there' };
    const removed = { itemId: 'item-1', title: 'Launch plan', universe: 'Falcon Studio', addedBy: 'Sara', reason: 'Not allowed here', removedAt: '2026-12-25T09:00:00Z' };
    mockFetch
      .mockResolvedValueOnce(ok({ reports: [there], next: null, removed: [], removedNext: null }))
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
      .mockResolvedValueOnce(ok({ removed: true, unread: 1 }))
      .mockResolvedValueOnce(ok({ reports: [], next: null, removed: [removed], removedNext: null }))
      .mockResolvedValueOnce(ok({ putBack: true }))
      .mockResolvedValueOnce(ok({ reports: [], next: null, removed: [], removedNext: null }));
    render(<LibraryReportsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove the copy' }));
    const confirm = () => screen.getByRole('button', { name: 'Remove the copy' }) as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    const reason = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(reason, { target: { value: ' Not allowed here ' } });
    fireEvent.click(confirm());
    expect((await screen.findByRole('alert')).textContent).toBe('That didn’t work. Try again.');
    expect(reason.value).toBe(' Not allowed here ');
    await waitFor(() => expect(confirm().disabled).toBe(false));
    fireEvent.click(confirm());
    await screen.findByText('Removed by Universe');
    expect(screen.getByRole('alert').textContent).toContain('could be added again');
    expect(mockFetch).toHaveBeenNthCalledWith(3, url, { method: 'POST', body: JSON.stringify({ itemId: 'item-1', reason: 'Not allowed here' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Put back' }));
    await waitFor(() => expect(screen.queryByText('Removed by Universe')).toBeNull());
    expect(mockFetch).toHaveBeenNthCalledWith(5, url, { method: 'DELETE', body: JSON.stringify({ itemId: 'item-1' }) });
  });
});
