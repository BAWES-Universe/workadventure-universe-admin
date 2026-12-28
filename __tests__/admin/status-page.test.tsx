/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import StatusPage, { afterWords, statusTitle } from '@/app/admin/status/page';

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replaced }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast }) }));
const replaced = jest.fn();
const addToast = jest.fn();

const stop = {
  key: 'instant',
  title: 'Instant Apps are resting',
  cause: 'The service they run on says its account is out of credit.',
  since: new Date().toISOString(),
  people: 4,
  fix: 'Add credit at that service.',
  after: 'It tries again every 5 minutes and starts by itself.',
  retryAt: null,
  link: { label: 'Open the service’s account page', href: 'https://dashboard.composio.dev' },
  action: 'try-again',
};
const working = [{ key: 'computers', name: 'Brick computers', detail: '3 are on' }];
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  replaced.mockReset();
  addToast.mockReset();
});

it('counts the things that stopped in its title', () => {
  expect(statusTitle(0)).toBe('Everything works');
  expect(statusTitle(1)).toBe('Everything works, except one thing');
  expect(statusTitle(2)).toBe('Everything works, except two things');
});

it('says "later today" once the "tomorrow" it promised has come', () => {
  const now = new Date(2027, 0, 2, 9, 0);
  const after = 'It tries again tomorrow. Still too much? Then after 7 days, then 30.';
  expect(afterWords({ after, tomorrowAt: new Date(2027, 0, 3, 9, 0).toISOString() }, now)).toBe(after);
  expect(afterWords({ after, tomorrowAt: new Date(2027, 0, 2, 22, 0).toISOString() }, now)).toBe('It tries again later today. Still too much? Then after 7 days, then 30.');
});

it('says what broke, who notices, the fix and what happens next, with one link to the fix and the rest as working', async () => {
  fetchMock.mockResolvedValue(answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
  render(<StatusPage />);
  expect(await screen.findByText('Everything works, except one thing')).toBeInTheDocument();
  expect(screen.getByText('4 people. Their Bricks can’t use it for now.')).toBeInTheDocument();
  expect(screen.getByText('Add credit at that service.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Open the service’s account page/ })).toHaveAttribute('href', 'https://dashboard.composio.dev');
  expect(screen.getByTestId('working-computers')).toHaveTextContent('Working. 3 are on');
  // Nothing here can stop anything
  expect(screen.queryByRole('button', { name: /pause|stop/i })).not.toBeInTheDocument();
});

it('Try again now asks, and shows what came of it', async () => {
  fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
  fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [], working, said: 'Started. It stops again if the fault is still there.' }));
  render(<StatusPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try again now' }));
  expect(await screen.findByText('Everything works')).toBeInTheDocument();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({ key: 'instant', action: 'try-again' });
  await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Started. It stops again if the fault is still there.' })));
});

it('sends anyone who is not a super admin away', async () => {
  fetchMock.mockResolvedValue(answer({ error: 'no' }, 403));
  render(<StatusPage />);
  await waitFor(() => expect(replaced).toHaveBeenCalledWith('/admin'));
});
