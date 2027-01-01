/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { LimitGroup, type Limit } from '@/app/admin/components/limits';

const limit = (id: string, label: string): Limit => ({ id, label, hint: '', unit: 'jobs', value: 2, recommended: -1, options: [] });

describe('a group of limits', () => {
  it('leaves open the sheet opened since, when the save of a dismissed one finishes', async () => {
    let answer: (saved: boolean) => void = () => undefined;
    const onChange = jest.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    render(<LimitGroup title="Computers" limits={[limit('a', 'First limit'), limit('b', 'Second limit')]} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /First limit/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: /Second limit/ }));
    await React.act(async () => answer(true));
    expect(screen.getByRole('dialog').textContent).toContain('Second limit');
  });
});
