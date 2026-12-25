/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ConnectionsPage from '@/app/apps/connections/page';

const signedIn = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => signedIn(...args) }));

const answer = (body: unknown) => ({ ok: true, json: async () => body });
const card = {
  botId: 'brick', name: 'Fern', revision: 'r1',
  choices: [{ serverId: 's1', name: 'Studycal', route: 'Own connection', selected: false, access: 'Look up: allowed', account: 'Account or workspace unresolved', payer: 'No Universe connector fee', issue: null, canChoose: true, kind: 'Own connection', since: '2026-12-01T00:00:00.000Z' }],
};

// The route answers only a request that carries the person's session, so a plain fetch here is a page that never loads
it('reads and saves the choices as the signed-in person', async () => {
  window.history.replaceState(null, '', '/apps/connections?botId=brick');
  signedIn.mockResolvedValue(answer(card));
  render(<ConnectionsPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Choose this connection' }));
  await waitFor(() => expect(signedIn).toHaveBeenCalledWith('/api/me/apps/connections', expect.objectContaining({ method: 'POST' })));
  expect(signedIn).toHaveBeenCalledWith('/api/me/apps/connections?botId=brick', expect.anything());
});
