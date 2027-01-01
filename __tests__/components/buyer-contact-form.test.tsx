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
    render(<BuyerContactForm saved={() => words} send={send} sent={() => !!(words.contact || words.note)} remove={async () => true} />);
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
    // Nothing is left with the seller, so nothing says it was sent, and there is nothing to remove
    expect(screen.queryByTestId('buyerContactSent')).toBeNull();
    expect(screen.getByTestId('buyerContactRemoved').textContent).toBe('Removed. The seller may already have seen it.');
    expect(screen.queryByTestId('buyerContactRemove')).toBeNull();
    expect(screen.getByTestId('buyerContactOpen')).toBeTruthy();
  });

  it('offers "Remove what I sent" only when something was sent, and says the seller may have seen it before and after', async () => {
    let has = false;
    const nothing = render(<BuyerContactForm saved={() => ({ contact: '', note: '' })} send={async () => true} sent={() => has} remove={async () => true} />);
    expect(screen.queryByTestId('buyerContactRemove')).toBeNull();
    nothing.unmount();

    // Sent earlier (said by Orbit after a reload): the fields are empty, the link is still there
    has = true;
    const remove = jest.fn<Promise<boolean>, []>().mockResolvedValueOnce(false).mockImplementation(async () => {
      has = false;
      return true;
    });
    render(<BuyerContactForm saved={() => ({ contact: '', note: '' })} send={async () => true} sent={() => has} remove={remove} />);
    fireEvent.click(screen.getByTestId('buyerContactRemove'));
    expect(screen.getByText('The seller may already have seen it.')).toBeTruthy();
    fireEvent.click(screen.getByTestId('buyerContactKeep'));
    expect(remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('buyerContactRemove'));
    await act(async () => fireEvent.click(screen.getByTestId('buyerContactRemoveYes')));
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t remove it. Try again.');
    await act(async () => fireEvent.click(screen.getByTestId('buyerContactRemoveYes')));
    expect(screen.getByTestId('buyerContactRemoved').textContent).toBe('Removed. The seller may already have seen it.');
    expect(screen.queryByTestId('buyerContactRemove')).toBeNull();
  });
});
