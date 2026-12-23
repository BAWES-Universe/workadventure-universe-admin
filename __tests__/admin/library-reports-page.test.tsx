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

  it('shows a report with its universe and reporter, and closes it by number', async () => {
    mockFetch.mockResolvedValueOnce(ok({ reports: [row], next: null })).mockResolvedValueOnce(ok({ closed: true })).mockResolvedValueOnce(ok({ reports: [], next: null }));
    const { container } = render(<LibraryReportsPage />);
    await screen.findByText('Launch plan');
    for (const words of ['Falcon Studio', 'Sara', 'made-up-id', 'Deleted']) expect(container.textContent).toContain(words);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await screen.findByText('No reports waiting');
    await waitFor(() => expect(mockFetch).toHaveBeenNthCalledWith(2, url, { method: 'PATCH', body: JSON.stringify({ number: 8 }) }));
  });
});
