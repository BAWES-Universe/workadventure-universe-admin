/** @jest-environment jsdom */

import { fireEvent, render, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server.node';
import { ThemeChoice } from '@/app/admin/components/shell/theme-choice';

let mockTheme: string | undefined;
const mockSetTheme = jest.fn();
jest.mock('next-themes', () => ({ useTheme: () => ({ theme: mockTheme, setTheme: mockSetTheme }) }));

it('hydrates the dark server choice with the saved theme and follows the provider on later changes', () => {
  mockTheme = 'light';
  const container = document.createElement('div');
  document.body.appendChild(container);
  container.innerHTML = renderToString(<ThemeChoice />);
  const selected = () => within(container).getByRole('radio', { checked: true }).textContent;
  expect(selected()).toBe('Dark');

  const original = within(container).getByRole('radiogroup');
  const { rerender } = render(<ThemeChoice />, { container, hydrate: true });
  expect(within(container).getByRole('radiogroup')).toBe(original);
  expect(selected()).toBe('Light');
  expect(mockSetTheme).not.toHaveBeenCalled();

  fireEvent.click(within(container).getByRole('radio', { name: 'Auto' }));
  expect(mockSetTheme).toHaveBeenCalledWith('system');
  mockTheme = 'system';
  rerender(<ThemeChoice />);
  expect(selected()).toBe('Auto');
  mockTheme = undefined;
  rerender(<ThemeChoice />);
  expect(selected()).toBe('Dark');
});
