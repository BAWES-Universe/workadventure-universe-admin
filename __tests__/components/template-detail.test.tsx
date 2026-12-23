/** @jest-environment jsdom */

import { fireEvent, render, screen } from '@testing-library/react';
import { TemplateDetail } from '@/components/templates/TemplateDetail';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

it('shows only loaded previews, keeps maps selectable without them and loads a changed preview afresh', async () => {
  const requests: HTMLImageElement[] = [];
  jest.spyOn(window, 'Image').mockImplementation(() => {
    const image = document.createElement('img');
    requests.push(image);
    return image;
  });
  const template = (previewImageUrl: string) => ({
    ok: true,
    json: async () => ({
      template: {
        name: 'Harbour',
        category: { name: 'Work' },
        maps: [
          { id: 'a', name: 'Pier', mapUrl: '/pier', previewImageUrl },
          { id: 'b', name: 'Bay', mapUrl: '/bay' },
        ],
      },
    }),
  });
  globalThis.fetch = jest.fn().mockResolvedValueOnce(template('/day.png')).mockResolvedValueOnce(template('/night.png'));
  const props = { onBack: jest.fn(), onSelectMap: jest.fn() };
  const { container, rerender } = render(<TemplateDetail {...props} templateSlug="day" />);
  const card = await screen.findByRole('button', { name: 'Pier' });
  expect(requests.map(image => image.getAttribute('src'))).toEqual(['/day.png']);
  expect(container.querySelector('img')).toBeNull();
  fireEvent.load(requests[0]);
  expect(container.querySelector('img')?.getAttribute('src')).toBe('/day.png');

  rerender(<TemplateDetail {...props} templateSlug="day" selectedMapId="a" />);
  expect(requests).toHaveLength(1);
  expect(card.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Bay' }));
  expect(props.onSelectMap).toHaveBeenCalledWith('b', '/bay');

  rerender(<TemplateDetail {...props} templateSlug="night" />);
  const next = await screen.findByRole('button', { name: 'Pier' });
  expect(requests[1].getAttribute('src')).toBe('/night.png');
  expect(container.querySelector('img')).toBeNull();
  fireEvent.error(requests[1]);
  expect(container.querySelector('img')).toBeNull();
  fireEvent.click(next);
  expect(props.onSelectMap).toHaveBeenLastCalledWith('a', '/pier');
});
