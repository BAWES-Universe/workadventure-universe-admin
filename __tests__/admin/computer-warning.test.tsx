/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { brickLimits, LimitGroup, shown } from '@/app/admin/components/limits';
import { BRICK_LIMITS_RECOMMENDED } from '@/lib/bot-limit-values';

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));

afterEach(() => { jest.restoreAllMocks(); });

it.each(['en-US', 'ar-SA'] as const)('keeps Never selected and saves the owner’s choice in %s', async (locale) => {
  jest.spyOn(window.navigator, 'language', 'get').mockReturnValue(locale);
  const arabic = locale === 'ar-SA';
  const row = brickLimits(BRICK_LIMITS_RECOMMENDED, locale).find(limit => limit.id === 'computerWarnPercent')!;
  expect(row.value).toBe(0);
  expect(brickLimits(BRICK_LIMITS_RECOMMENDED, locale).find(limit => limit.id === 'goalsComputerShare')!.value).toBe(BRICK_LIMITS_RECOMMENDED.goalsShare);
  expect(shown(row)).toBe(arabic ? 'أبدًا' : 'Never');
  const save = jest.fn().mockResolvedValue(true);
  render(<LimitGroup title="Brick" limits={[row]} onChange={save} />);
  const button = screen.getByTestId('limit-computerWarnPercent');
  if (arabic) expect(button.getAttribute('dir')).toBe('rtl');
  fireEvent.click(button);
  const choice = await screen.findByRole('radio', { name: arabic ? /75%/ : /75%/ });
  fireEvent.click(choice);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(arabic ? 'حفظ' : 'Save'));
  expect(save).toHaveBeenCalledWith('computerWarnPercent', 75);
  await screen.findByTestId('limit-computerWarnPercent');
});
