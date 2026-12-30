/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const working = [{ key: 'computers', name: 'Brick computers', detail: '3 are on', proven: true }, { key: 'instant', name: 'Instant Apps', detail: 'No runs today', proven: false }];
const full = { checked: ['Brick computers', 'Instant Apps'], missing: [], lastFullAt: null };
const answer = (body: object, status = 200) => ({ ok: status < 400, status, json: async () => ({ ...full, ...body }) });

beforeEach(() => {
  fetchMock.mockReset();
  replaced.mockReset();
  addToast.mockReset();
});

it('counts the things that stopped in its title', () => {
  expect(statusTitle(0)).toBe('No problems found');
  expect(statusTitle(1)).toBe('One problem found');
  expect(statusTitle(2)).toBe('Two problems found');
  expect(statusTitle(0, true)).toBe('Status incomplete');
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
  expect(await screen.findByText('One problem found')).toBeInTheDocument();
  expect(screen.getByText('Checked just now · Brick computers and Instant Apps')).toBeInTheDocument();
  expect(screen.getByText('4 people. Their Bricks can’t use it for now.')).toBeInTheDocument();
  expect(screen.getByText('Add credit at that service.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Open the service’s account page/ })).toHaveAttribute('href', 'https://dashboard.composio.dev');
  expect(screen.getByTestId('working-computers')).toHaveTextContent('Working. 3 are on');
  // Nothing has run, so it is not called working
  expect(screen.getByTestId('working-instant')).toHaveTextContent('No runs today');
  expect(screen.getByTestId('working-instant')).not.toHaveTextContent('Working');
  // Nothing here can stop anything
  expect(screen.queryByRole('button', { name: /pause|stop/i })).not.toBeInTheDocument();
});

it('Try again now asks, and shows what came of it', async () => {
  fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
  fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [], working, said: 'Started. It stops again if the fault is still there.' }));
  render(<StatusPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try again now' }));
  expect(await screen.findByText('No problems found')).toBeInTheDocument();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({ key: 'instant', action: 'try-again' });
  await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'Started. It stops again if the fault is still there.' })));
});

it('says it is incomplete when a check did not answer, with when every check last did', async () => {
  fetchMock.mockResolvedValue(answer({ checkedAt: new Date().toISOString(), stops: [], working: [], missing: ['Brick computers'], lastFullAt: new Date().toISOString() }));
  render(<StatusPage />);
  expect(await screen.findByText('Status incomplete')).toBeInTheDocument();
  expect(screen.getByText(/^Last successful check .+ · Still waiting for Brick computers$/)).toBeInTheDocument();
  expect(screen.queryByText('No problems found')).not.toBeInTheDocument();
});

it('stops saying there are no problems once it has not been answered for a while', async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [], working }));
    fetchMock.mockResolvedValue(answer({ error: 'down' }, 500));
    render(<StatusPage />);
    expect(await screen.findByText('No problems found')).toBeInTheDocument();
    await act(() => jest.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText('No problems found')).toBeInTheDocument();
    await act(() => jest.advanceTimersByTimeAsync(120_000));
    expect(screen.getByText('Status incomplete')).toBeInTheDocument();
    expect(screen.getByText(/· Still waiting for Universe$/)).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it('still shows what is new when every answer takes longer than the time between asks, one ask at a time', async () => {
  jest.useFakeTimers();
  try {
    const slow = (body: object) => () => new Promise((resolve) => setTimeout(() => resolve(answer(body)), 45_000));
    fetchMock.mockImplementationOnce(slow({ checkedAt: new Date().toISOString(), stops: [], working }));
    fetchMock.mockImplementation(slow({ checkedAt: new Date().toISOString(), stops: [stop], working }));
    render(<StatusPage />);
    await act(() => jest.advanceTimersByTimeAsync(45_000));
    expect(screen.getByText('No problems found')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText('One problem found')).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it('gives up on an ask that never answers, says it is incomplete, and asks again', async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [], working }));
    const hang = (_url: string, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('gave up'))));
    fetchMock.mockImplementation(hang);
    render(<StatusPage />);
    expect(await screen.findByText('No problems found')).toBeInTheDocument();
    await act(() => jest.advanceTimersByTimeAsync(150_000));
    expect(screen.getByText('Status incomplete')).toBeInTheDocument();
    fetchMock.mockResolvedValue(answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
    await act(() => jest.advanceTimersByTimeAsync(90_000));
    expect(screen.getByText('One problem found')).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it('asks nothing while a button’s change is on its way, so the old stop never comes back over the answer', async () => {
  jest.useFakeTimers();
  try {
    let answered: (value: unknown) => void = () => undefined;
    fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answered = resolve)));
    fetchMock.mockResolvedValue(answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
    render(<StatusPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again now' }));
    await act(() => jest.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => answered(answer({ checkedAt: new Date().toISOString(), stops: [], working })));
    expect(screen.getByText('No problems found')).toBeInTheDocument();
    // Asking goes on afterwards
    await act(() => jest.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
  }
});

it('sends anyone who is not a super admin away', async () => {
  fetchMock.mockResolvedValue(answer({ error: 'no' }, 403));
  render(<StatusPage />);
  await waitFor(() => expect(replaced).toHaveBeenCalledWith('/admin'));
});
