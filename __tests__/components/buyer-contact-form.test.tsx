/** @jest-environment jsdom */
import { fireEvent, render, screen, act } from '@testing-library/react';
import { BuyerContactForm } from '@/components/buyer-contact-form';

/** A buyer can take back what they told the seller: what was sent is shown again, and emptying it is a thing to send. */
describe('the buyer’s contact form', () => {
  const field = (name: RegExp) => screen.getByLabelText(name) as HTMLInputElement;
  const sendButton = () => screen.getByRole('button', { name: 'Send to the seller' }) as HTMLButtonElement;

  it('shows what was sent, and sends the fields emptied', async () => {
    let words = { contact: '', note: '' };
    const send = jest.fn(async (contact: string, note: string) => {
      words = { contact, note };
      return true;
    });
    render(<BuyerContactForm saved={() => words} send={send} />);
    fireEvent.click(screen.getByTestId('buyerContactOpen'));
    // Nothing was ever given: there is nothing to send
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(field(/reach you/), { target: { value: 'maya@example.test' } });
    await act(async () => fireEvent.click(sendButton()));
    expect(screen.getByTestId('buyerContactSent')).toBeTruthy();

    fireEvent.click(screen.getByTestId('buyerContactOpen'));
    expect(field(/reach you/).value).toBe('maya@example.test');
    fireEvent.change(field(/reach you/), { target: { value: '' } });
    expect(sendButton().disabled).toBe(false);
    await act(async () => fireEvent.click(sendButton()));
    expect(send).toHaveBeenLastCalledWith('', '');
    // Nothing is left with the seller, so nothing says it was sent
    expect(screen.queryByTestId('buyerContactSent')).toBeNull();
    expect(screen.getByTestId('buyerContactOpen')).toBeTruthy();
  });
});
