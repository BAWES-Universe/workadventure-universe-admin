/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MapGrid } from '@/components/templates/MapGallery';

const map = (id: string, name: string, tagline: string, slug: string, category: string) => ({
  id,
  name,
  tagline,
  description: `${name} in full.`,
  mapUrl: `https://maps.example.com/${id}.tmj`,
  previewImageUrl: `https://maps.example.com/${id}.jpg`,
  sizeLabel: 'Medium',
  category: { slug, name: category },
});
const MAPS = [map('olive', 'Olive Academy', 'Classroom and study rooms', 'knowledge', 'Learn'), map('tea', 'Tea Garden', 'Tables by the water', 'social', 'Meet')];

function screenWidth(wide: boolean) {
  window.matchMedia = jest.fn().mockReturnValue({ matches: wide, addEventListener: jest.fn(), removeEventListener: jest.fn() });
}

const grid = (props: Partial<Parameters<typeof MapGrid>[0]> = {}) => (
  <MapGrid maps={MAPS} chosen="olive" onChoose={jest.fn()} onOwnMap={jest.fn()} {...props} />
);

describe('Maps to pick from', () => {
  it('marks the picked map, and looks at it closer with what each room is for', () => {
    screenWidth(true);
    const onChoose = jest.fn();
    render(grid({ onChoose }));
    expect(screen.getByRole('button', { name: /Classroom and study rooms/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /Look closer at Tea Garden/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Tables by the water/ }));
    expect(onChoose).toHaveBeenCalledWith(MAPS[1]);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Look closer at Olive Academy' }));
    const sheet = screen.getByRole('dialog');
    expect(within(sheet).getByRole('button', { name: 'Use Olive Academy' })).toBeTruthy();
    expect(within(sheet).getByText('Starts with members only')).toBeTruthy();
    // No way to walk through is offered until there is one.
    expect(within(sheet).queryByRole('button', { name: 'Walk through it first' })).toBeNull();
  });

  it('offers a walk through from the closer look, on a phone too', () => {
    screenWidth(false);
    const onTry = jest.fn();
    render(grid({ onTry }));
    fireEvent.click(screen.getByRole('button', { name: 'Look closer at Olive Academy' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Walk through it first' }));
    expect(onTry).toHaveBeenCalledWith(MAPS[0]);
  });

  it('filters by what the room is for and by words, and offers your own map', () => {
    screenWidth(true);
    const onOwnMap = jest.fn();
    render(grid({ onOwnMap }));
    fireEvent.click(screen.getByRole('button', { name: 'Meet' }));
    expect(screen.queryByRole('button', { name: /Classroom and study rooms/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    fireEvent.change(screen.getByLabelText('Search maps'), { target: { value: 'classroom' } });
    expect(screen.queryByRole('button', { name: /Tables by the water/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Search maps'), { target: { value: 'zzz' } });
    expect(screen.getByText(/No maps match/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Your own map/ }));
    expect(onOwnMap).toHaveBeenCalled();
  });
});
