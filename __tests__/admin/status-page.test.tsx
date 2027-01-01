/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import StatusPage from '@/app/admin/status/page';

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
  after: 'Try again once you have added credit.',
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

it('counts the things that stopped without offering to pause them', async () => {
  const jobs = { ...stop, key: 'computers', title: 'Brick computers are stopped', action: 'start-again', jobsWaiting: 2, link: null, fix: 'Nothing is broken. Start it when you want it back.', after: 'It stays stopped until you do.' };
  fetchMock.mockResolvedValue(answer({ checkedAt: new Date().toISOString(), stops: [stop, jobs], working: [] }));
  render(<StatusPage />);
  expect(await screen.findByText('Two problems found')).toBeInTheDocument();
  expect(screen.getByText(/2 jobs are waiting and will carry on/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Start again' })).toBeEnabled();
  expect(screen.queryByText(/next try|tries again every|tomorrow/i)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /pause|stop/i })).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('refreshes across midnight without promising a retry or starting one', async () => {
  jest.useFakeTimers({ now: new Date(2027, 0, 2, 23, 59, 45) });
  try {
    fetchMock.mockImplementation(() => answer({ checkedAt: new Date().toISOString(), stops: [stop], working }));
    render(<StatusPage />);
    expect(await screen.findByText(stop.after)).toBeVisible();
    await act(() => jest.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(stop.after)).toBeVisible();
    expect(screen.queryByText(/tomorrow|later today|next try/i)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, next] = fetchMock.mock.calls;
    expect(first[0]).not.toBe(next[0]);
    expect(next[1].method).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});

it('does not let a delayed English check replace a newer Arabic result', async () => {
  const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('en-US');
  try {
    let resolveFirst: (value: unknown) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)));
    fetchMock.mockResolvedValueOnce(answer({ checkedAt: new Date().toISOString(), checked: [], stops: [], working: [] }));
    render(<StatusPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    language.mockReturnValue('ar-SA');
    act(() => { window.dispatchEvent(new Event('languagechange')); });
    expect(await screen.findByText('لم نعثر على أي مشكلة')).toBeVisible();
    await act(async () => resolveFirst(answer({ checkedAt: new Date().toISOString(), stops: [stop], working })));
    expect(screen.getByText('لم نعثر على أي مشكلة')).toBeVisible();
    expect(screen.queryByText(stop.title)).not.toBeInTheDocument();
  } finally {
    language.mockRestore();
  }
});

it('uses Arabic for the check, action and outcome in RTL, with no action until tapped', async () => {
  const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-SA');
  try {
    const incident = { ...stop, title: 'التطبيقات الفورية متوقفة', cause: 'نفد الرصيد.', fix: 'أضف رصيدًا.', after: 'حاول مجددًا بعد إضافة الرصيد.', link: null };
    const data = { checked: ['التطبيقات الفورية'], checkedAt: new Date().toISOString(), working: [] };
    fetchMock.mockResolvedValueOnce(answer({ ...data, stops: [incident] }));
    fetchMock.mockResolvedValueOnce(answer({ ...data, stops: [], said: 'بدأ التشغيل.' }));
    render(<StatusPage />);
    const title = await screen.findByText('عثرنا على مشكلة واحدة');
    expect(title.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(title.closest('[lang]')).toHaveAttribute('lang', 'ar-SA');
    expect(screen.getByText('تم التحقق الآن · التطبيقات الفورية')).toBeVisible();
    expect(screen.getByText('من يتأثر')).toBeVisible();
    expect(screen.getByText('كيفية إصلاح المشكلة')).toBeVisible();
    expect(screen.getByText('ما يحدث بعد ذلك')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'حاول مجددًا الآن' }));
    expect(await screen.findByText('لم نعثر على أي مشكلة')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [path] of fetchMock.mock.calls) {
      const params = new URL(path, 'https://example.com').searchParams;
      expect(params.get('lang')).toBe('ar-SA');
      expect(params.get('today')).toBeTruthy();
    }
    expect(fetchMock.mock.calls[1][1].method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ key: 'instant', action: 'try-again' });
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'بدأ التشغيل.' }));
  } finally {
    language.mockRestore();
  }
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

it('says when the next try is, and "later today" once the "tomorrow" it promised has come', async () => {
  jest.useFakeTimers({ now: new Date(2027, 0, 2, 9, 0) });
  try {
    const retried = { ...stop, after: 'It tries again every 5 minutes and starts by itself.', retryAt: new Date(2027, 0, 2, 9, 5).toISOString() };
    const resting = { ...stop, key: 'instant-price', title: 'Tavily search is resting', who: '1 person. Their Brick uses something else for now.', after: 'It tries again tomorrow. Still too much? Then after 7 days, then 30.', tomorrowAt: new Date(2027, 0, 2, 22, 0).toISOString(), action: null, link: null };
    fetchMock.mockImplementation(() => answer({ checkedAt: new Date().toISOString(), stops: [retried, resting], working: [] }));
    render(<StatusPage />);
    expect(await screen.findByText(/It tries again every 5 minutes and starts by itself\. Next try after 9:05/)).toBeVisible();
    expect(screen.getByText('It tries again later today. Still too much? Then after 7 days, then 30.')).toBeVisible();
    expect(screen.getByText(resting.who)).toBeVisible();
  } finally {
    jest.useRealTimers();
  }
});

it('gives up on a button press that never answers, says so, and reads the status again', async () => {
  jest.useFakeTimers();
  try {
    fetchMock.mockImplementation((_url: string, init?: { method?: string; signal?: AbortSignal }) =>
      init?.method === 'POST'
        ? new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
        : Promise.resolve(answer({ checkedAt: new Date().toISOString(), stops: [stop], working })));
    render(<StatusPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again now' }));
    await act(() => jest.advanceTimersByTimeAsync(60_000));
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'error' }));
    expect(screen.getByRole('button', { name: 'Try again now' })).toBeEnabled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST').length).toBeGreaterThan(1);
  } finally {
    jest.useRealTimers();
  }
});
