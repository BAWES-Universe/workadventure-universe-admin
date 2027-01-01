/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TemplateLibrary } from '@/components/templates/TemplateLibrary';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

it('shows each template’s map picture, and none where it has no picture or the picture does not load', async () => {
  const template = (slug: string, previewImageUrl: string | null) => ({
    id: slug,
    slug,
    name: slug,
    category: { id: 'c', slug: 'c', name: 'C' },
    mapCount: 1,
    previewImageUrl,
    isFeatured: false,
  });
  globalThis.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ templates: [template('Harbour', '/harbour.jpg'), template('Bare', null)], categories: [] }),
  });
  const { container } = render(<TemplateLibrary onSelectTemplate={jest.fn()} />);
  await screen.findByRole('button', { name: 'Harbour' });

  const pictures = container.querySelectorAll('img');
  expect([...pictures].map((img) => img.getAttribute('src'))).toEqual(['/harbour.jpg']);
  fireEvent.error(pictures[0]);
  await waitFor(() => expect(pictures[0].style.display).toBe('none'));
});
