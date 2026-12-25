/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MapGallery } from '@/components/templates/MapGallery';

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

beforeEach(() => {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ maps: MAPS }) }) as unknown as typeof fetch;
});

describe('Pick a map', () => {
  it('shows what each room is for, and looks at the first one beside the maps on a wide screen', async () => {
    screenWidth(true);
    const onUse = jest.fn();
    render(<MapGallery onBack={jest.fn()} onUse={onUse} onOwnMap={jest.fn()} />);
    const look = await screen.findByRole('complementary', { name: 'Selected map' });
    expect(within(look).getByRole('heading', { name: 'Olive Academy' })).toBeTruthy();
    expect(within(look).getByText('Starts with only the people you invite')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Tables by the water/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Use Tea Garden' }));
    expect(onUse).toHaveBeenCalledWith(MAPS[1]);
    // No way to walk through is offered until there is one.
    expect(screen.queryByRole('button', { name: 'Walk through it first' })).toBeNull();
  });

  it('filters by what the room is for and by words, and offers your own map', async () => {
    screenWidth(true);
    const onOwnMap = jest.fn();
    render(<MapGallery onBack={jest.fn()} onUse={jest.fn()} onOwnMap={onOwnMap} />);
    await screen.findByRole('complementary', { name: 'Selected map' });
    fireEvent.click(screen.getByRole('button', { name: 'Meet' }));
    expect(screen.queryByRole('button', { name: /Classroom and study rooms/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    fireEvent.change(screen.getByLabelText('Search maps'), { target: { value: 'classroom' } });
    expect(screen.queryByRole('button', { name: /Tables by the water/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Search maps'), { target: { value: 'zzz' } });
    expect(screen.getByText(/No maps match/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Your own map' }));
    expect(onOwnMap).toHaveBeenCalled();
  });

  it('on a phone, looks at a map only once it is tapped', async () => {
    screenWidth(false);
    render(<MapGallery onBack={jest.fn()} onUse={jest.fn()} onOwnMap={jest.fn()} onTry={jest.fn()} />);
    const tea = await screen.findByRole('button', { name: /Tables by the water/ });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(tea);
    const sheet = screen.getByRole('dialog');
    expect(within(sheet).getByRole('button', { name: 'Use Tea Garden' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Walk through it first' })).toBeTruthy();
  });

  it('says so when the maps do not load, with a way to try again', async () => {
    screenWidth(true);
    global.fetch = jest.fn().mockResolvedValue({ ok: false }) as unknown as typeof fetch;
    render(<MapGallery onBack={jest.fn()} onUse={jest.fn()} onOwnMap={jest.fn()} />);
    expect(await screen.findByRole('button', { name: /try again/i })).toBeTruthy();
  });
});
