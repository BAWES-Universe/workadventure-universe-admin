/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';

jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: jest.fn() }));

import { LeavingSheet, WhoCanEnter, type EntryRole } from '@/app/admin/components/rooms/who-can-enter';

const role = (id: string, key: string, name: string): EntryRole => ({ id, key, name, color: '#888' });
const entry = { roles: [role('a', 'admin', 'Admin'), role('c', 'accountant', 'Accountant'), role('m', 'member', 'Member')], hidden: 0 };

const summary = () => screen.getByTestId('who-can-enter-summary').textContent;
const show = (saved: string[], chosen: string[] | null, onChoose = jest.fn()) => {
  render(<WhoCanEnter entry={entry} saved={saved} chosen={chosen} onChoose={onChoose} />);
  return onChoose;
};
const chip = (name: string) => screen.getByRole('button', { name });

describe('Who can enter', () => {
  it('shows Member for a room with no list, as today', () => {
    show([], null);
    expect(chip('Member')).toHaveAttribute('aria-pressed', 'true');
    expect(summary()).toBe('Open to everyone who joined this world, and the owner.');
  });

  it('picking a role replaces Member, and picking Member clears the list', () => {
    const onChoose = show([], null);
    fireEvent.click(chip('Accountant'));
    expect(onChoose).toHaveBeenLastCalledWith(['c']);
    // Member is sent by name, so it can be told apart from unticking the last visible role
    fireEvent.click(chip('Member'));
    expect(onChoose).toHaveBeenLastCalledWith(['m']);
  });

  it('says who is let in', () => {
    show(['c'], null);
    expect(summary()).toBe('Open to Accountant, admins and the owner.');
  });

  it('does not read a list of deleted roles as every member', () => {
    show(['gone'], null);
    expect(chip('Member')).toHaveAttribute('aria-pressed', 'false');
    expect(summary()).toBe('Open to admins and the owner.');
  });
});

describe('before saving', () => {
  it('lists who will leave and counts the ones who hide where they are', () => {
    render(
      <LeavingSheet
        preview={{ leaving: [{ name: 'Omar', woka: [], role: { name: 'Member', color: '#888' } }], unnamed: 1 }}
        roomName="Finance"
        roles={[entry.roles[1]]}
        saving={false}
        onSave={jest.fn()}
        onCancel={jest.fn()}
      />,
    );
    expect(screen.getByRole('heading', { name: '2 people will leave Finance' })).toBeInTheDocument();
    expect(screen.getByText('Omar')).toBeInTheDocument();
    expect(screen.getByText(/And 1 who doesn’t share where they are/)).toBeInTheDocument();
  });
});
