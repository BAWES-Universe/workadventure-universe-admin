/** @jest-environment jsdom */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { authenticatedFetch } from '@/lib/client-auth';
import { AppPriceReview } from '@/app/admin/components/app-price-review';

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));

it('shows an actionable price alert and the dated exclusions, without a way to change prices', async () => {
  (authenticatedFetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({
    checkedAt: null, table: '2026-12-19', month: '2026-11',
    issues: ['No invoice total is on file for this month.'],
    unmodelled: { decision: 'Apps design reviewers · D10 · 18 Dec 2026', items: ['Proxy execution'] },
  }) });
  render(<AppPriceReview />);
  expect((await screen.findByRole('alert')).textContent).toMatch(/invoice/);
  expect(screen.getByText(/D10/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('makes the report fetch failure visible', async () => {
  (authenticatedFetch as jest.Mock).mockRejectedValue(new Error('private'));
  render(<AppPriceReview />);
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be read/);
  expect(screen.queryByText(/private/)).toBeNull();
});

it('reads an answer in the wrong shape as one that could not be read, never a crash', async () => {
  (authenticatedFetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
  render(<AppPriceReview />);
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not be read/);
});
