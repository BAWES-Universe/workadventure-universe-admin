/** @jest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { OrderCheck } from '@/components/order-check';

const basket = { menu: { currency: 'KWD', exponent: 3, seller: null, items: [{ id: 'i1', name: 'Cedar', amount: '3.000', amountMinor: 3000, soldOut: false }] }, picked: [{ id: 'i1', qty: 1 }], problem: null, note: '', contact: '' };

it('holds the focus while it is open, keeps the page under it still, and gives the focus back', () => {
  const onBack = jest.fn();
  const view = (open: boolean) => (
    <main>
      <iframe title="Shop" />
      {open ? <OrderCheck basket={basket} onBack={onBack} onPay={jest.fn()} /> : null}
    </main>
  );
  const { rerender } = render(view(false));
  const frame = screen.getByTitle('Shop');
  frame.focus();
  rerender(view(true));
  const dialog = screen.getByRole('dialog');
  expect(document.activeElement).toBe(dialog);
  expect(frame.hasAttribute('inert')).toBe(true);

  const back = screen.getByTestId('orderBack');
  const pay = screen.getByTestId('orderPay');
  pay.focus();
  fireEvent.keyDown(pay, { key: 'Tab' });
  expect(document.activeElement).toBe(back);
  fireEvent.keyDown(back, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(pay);
  fireEvent.keyDown(pay, { key: 'Escape' });
  expect(onBack).toHaveBeenCalledWith('', '');

  rerender(view(false));
  expect(frame.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(frame);
});
