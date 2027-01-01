/** @jest-environment jsdom */

import { act, fireEvent, render } from '@testing-library/react';
import { PublicArtifact } from '@/components/public-artifact';
import { removedKey, SHRINK_AFTER_MS } from '@/components/shared-page-button';
import type { PublicView } from '@/lib/artifact-service';

const UNIVERSE = 'https://play.example';
const app: PublicView = { title: 'Midnight countdown', kind: 'app', makerName: 'Midas Brick', byName: 'Khalid', version: 2, url: 'https://artifacts.example/a/v2.html', content: null };

const shared = (view: PublicView = app, artifactId = 'one') => render(<PublicArtifact view={view} universeUrl={UNIVERSE} artifactId={artifactId} />);

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the one button on a shared page', () => {
  it('is all that sits on the page: no credit pill, and no card until it is tapped', () => {
    const page = shared();
    const button = page.getByRole('button', { name: 'Made with Universe' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(page.queryByRole('dialog')).toBeNull();
    expect(page.queryByTestId('publicArtifactBy')).toBeNull();
    expect(page.queryByRole('link')).toBeNull();
  });

  it('opens a card with the title, the credit, Open Universe and Remove, and the first tap removes nothing', () => {
    const page = shared();
    // On the X too: it is part of the button, not a button of its own
    fireEvent.click(page.getByTestId('madeWithUniverse').querySelector('svg:last-of-type') as Element);
    const card = page.getByRole('dialog', { name: 'Midnight countdown' });
    expect(document.activeElement).toBe(card);
    expect(page.getByTestId('publicArtifactBy').textContent).toBe('By Khalid with Midas Brick');
    const link = page.getByTestId('openUniverse');
    expect(link.getAttribute('href')).toBe(UNIVERSE);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener');
    expect(page.getByTestId('removeSharedPageButton')).toBeTruthy();
    expect(page.getByTestId('madeWithUniverse')).toBeTruthy();
    expect(window.localStorage.getItem(removedKey('one'))).toBeNull();
  });

  it('shows the Brick alone while the owner keeps their name off', () => {
    const page = shared({ ...app, byName: null });
    fireEvent.click(page.getByTestId('madeWithUniverse'));
    expect(page.getByTestId('publicArtifactBy').textContent).toBe('By Midas Brick');
  });

  it('closes on a tap on the page, on a second tap on the button, and on Escape with focus back on the button', () => {
    const page = shared();
    const button = page.getByTestId('madeWithUniverse');
    fireEvent.click(button);
    fireEvent.click(page.getByTestId('sharedPageAway'));
    expect(page.queryByRole('dialog')).toBeNull();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(page.queryByRole('dialog')).toBeNull();
    fireEvent.click(button);
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(page.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes when a keyboard leaves it, but not when focus moves inside it', () => {
    const page = shared();
    const button = page.getByTestId('madeWithUniverse');
    const outside = document.body.appendChild(document.createElement('button'));
    fireEvent.click(button);
    act(() => page.getByTestId('removeSharedPageButton').focus());
    expect(page.getByRole('dialog')).toBeTruthy();
    act(() => outside.focus());
    expect(page.queryByRole('dialog')).toBeNull();
    outside.remove();
  });

  it('closes on Tab past Remove, with focus back on the button', () => {
    const page = shared();
    const button = page.getByTestId('madeWithUniverse');
    fireEvent.click(button);
    act(() => page.getByTestId('removeSharedPageButton').focus());
    fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' });
    expect(page.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('is taken away by Remove, stays away on this device for this page, and stays on another page', () => {
    const page = shared();
    fireEvent.click(page.getByTestId('madeWithUniverse'));
    fireEvent.click(page.getByTestId('removeSharedPageButton'));
    expect(page.queryByTestId('madeWithUniverse')).toBeNull();
    expect(page.queryByRole('dialog')).toBeNull();
    expect(page.queryByTestId('sharedPageAway')).toBeNull();
    page.unmount();
    expect(shared().queryByTestId('madeWithUniverse')).toBeNull();
    expect(shared(app, 'two').queryAllByTestId('madeWithUniverse')).toHaveLength(1);
  });

  it('still works where the browser refuses storage: removed for this visit only', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const page = shared();
    fireEvent.click(page.getByTestId('madeWithUniverse'));
    fireEvent.click(page.getByTestId('removeSharedPageButton'));
    expect(page.queryByTestId('madeWithUniverse')).toBeNull();
    page.unmount();
    expect(shared().queryByTestId('madeWithUniverse')).toBeTruthy();
  });

  it('shrinks to the emblem and the X after a few seconds, keeps its name, and shows its words while the card is open', () => {
    jest.useFakeTimers();
    const page = shared();
    const button = page.getByRole('button', { name: 'Made with Universe' });
    act(() => jest.advanceTimersByTime(SHRINK_AFTER_MS - 1));
    expect(button.hasAttribute('data-collapsed')).toBe(false);
    act(() => jest.advanceTimersByTime(1));
    expect(button.hasAttribute('data-collapsed')).toBe(true);
    expect(page.getByRole('button', { name: 'Made with Universe' })).toBe(button);
    fireEvent.click(button);
    expect(button.hasAttribute('data-collapsed')).toBe(false);
  });

  it('keeps the Download pill on a document, beside the button and never on paper', () => {
    const page = shared({ ...app, kind: 'markdown', url: null, content: '# Notes' });
    const row = page.getByTestId('madeWithUniverse').parentElement?.parentElement as HTMLElement;
    expect(row.contains(page.getByTestId('downloadPill'))).toBe(true);
    expect(row.className).toContain('print:hidden');
    expect(page.getByTestId('downloadPill').compareDocumentPosition(page.getByTestId('madeWithUniverse')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
