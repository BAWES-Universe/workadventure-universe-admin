/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The People page: the list of who was stopped, one person's limits, "Say no" and "Give extra". */

const fetchMock = jest.fn();
const replacePage = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ useReplacePage: () => replacePage }));

import PeoplePage from '@/app/admin/people/page';
import { endOf } from '@/app/admin/people/give-extra';
import { endDayWords } from '@/app/admin/people/words';

const at = new Date().toISOString();
const list = { people: [{ id: 'lina', name: 'Lina H', woka: [], stop: { kind: 'replies', at }, askedAt: at, extraUntil: null, help: null }], counts: { stopped: 1, extra: 0, thisWeek: 1 }, more: false };
const person = { id: 'lina', name: 'Lina H', woka: [], joined: '2026-10-03T00:00:00.000Z', bricks: 2, stop: { kind: 'replies', at }, askedAt: at, askId: 'ask-1', help: [], used: { replies: 1, computer: 0.42, files: null, apps: 0.09 }, given: [], windowHours: 5 };

const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {}));
});

const open = async () => {
  render(<PeoplePage />);
  fireEvent.click(await screen.findByTestId('people-row'));
  await screen.findByTestId('people-panel');
};

describe('People page', () => {
  it('lists who was stopped, why, and who is waiting', async () => {
    render(<PeoplePage />);
    const row = await screen.findByTestId('people-row');
    expect(row.textContent).toContain('Asked for more AI replies · just now');
    expect(screen.getByText('Waiting for you · 1')).toBeTruthy();
    expect(screen.getByText('1 was stopped by a limit this week')).toBeTruthy();
  });

  it('shows one person’s limits, leaving out a limit that is not set', async () => {
    await open();
    expect(screen.getAllByTestId('people-bar').map((bar) => bar.textContent)).toEqual(['AI repliesAll used', 'Computer time42%', 'App uses9%']);
    expect(screen.getByText('No extra given yet')).toBeTruthy();
  });

  it('says so, with a retry, when one person can’t be loaded', async () => {
    let broken = true;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/admin/people/lina' && broken) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'Internal server error' }) });
      return ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {});
    });
    render(<PeoplePage />);
    fireEvent.click(await screen.findByTestId('people-row'));
    const retry = await screen.findByRole('button', { name: /try again|retry/i });
    broken = false;
    fireEvent.click(retry);
    expect(await screen.findByTestId('people-panel')).toBeTruthy();
  });

  it('a finished "Say no" reads again whoever is open by then, not who was', async () => {
    const omar = { ...person, id: 'omar', name: 'Omar K' };
    let answer: (value: unknown) => void = () => undefined;
    const two = { ...list, people: [...list.people, { ...list.people[0], id: 'omar', name: 'Omar K' }] };
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/admin/people/lina/say-no') return new Promise((resolve) => { answer = resolve; });
      return ok(url.startsWith('/api/admin/people?') ? two : url === '/api/admin/people/lina' ? person : url === '/api/admin/people/omar' ? omar : {});
    });
    render(<PeoplePage />);
    fireEvent.click((await screen.findAllByTestId('people-row'))[0]);
    await screen.findByTestId('people-panel');
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    fireEvent.click(screen.getAllByTestId('people-row')[1]);
    await waitFor(() => expect(screen.getByTestId('people-panel').textContent).toContain('Omar K'));
    const before = fetchMock.mock.calls.filter(([url]) => url === '/api/admin/people/lina').length;
    answer({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/admin/people/omar').length).toBeGreaterThan(1));
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/admin/people/lina').length).toBe(before);
    expect(screen.getByTestId('people-panel').textContent).toContain('Omar K');
  });

  it('a gift that finishes after its form was left does not close the form opened since', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/admin/people/lina/extra') return new Promise((resolve) => { answer = resolve; });
      return ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {});
    });
    await open();
    fireEvent.click(within(screen.getByTestId('people-panel')).getByRole('button', { name: 'Give extra' }));
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
    fireEvent.click(screen.getByRole('button', { name: 'People' }));
    fireEvent.click(within(await screen.findByTestId('people-panel')).getByRole('button', { name: 'Give extra' }));
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '7' } });
    const reads = fetchMock.mock.calls.length;
    answer({ ok: true, status: 200, json: () => Promise.resolve({}) });
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(reads));
    expect((screen.getByPlaceholderText('Type an amount') as HTMLInputElement).value).toBe('7');
  });

  it('shows what a request for assistance is about, and sends the answer with the wait it answers', async () => {
    const help = { id: 'help-1', words: 'Request assistance · Gmail', wordsAr: 'طلب مساعدة · Gmail', title: 'App use for December is used up', line: 'Scout can’t use Gmail until 1 January', askedAt: at, waitingSince: at, seen: 'as-seen', answeredBy: null, messages: [{ fromTeam: false, text: 'I need it for orders', at }] };
    fetchMock.mockImplementation((url: string) => ok(url.startsWith('/api/admin/people?') ? { ...list, people: [{ ...list.people[0], help: { words: help.words, wordsAr: help.wordsAr, answeredBy: null } }] } : url === '/api/admin/people/lina' ? { ...person, askedAt: null, askId: null, help: [help] } : {}));
    await open();
    expect(screen.getByTestId('people-row').textContent).toContain('Request assistance · Gmail');
    expect(screen.getByTestId('people-help').textContent).toContain('App use for December is used up');
    expect(screen.getByTestId('people-help').textContent).toContain('I need it for orders');
    // Nothing to say no to, and nothing to message about: this is not an ask for more
    expect(screen.queryByRole('button', { name: 'Say no' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Message Lina' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Write an answer' }), { target: { value: 'We added more.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/answer', expect.objectContaining({ method: 'POST', body: JSON.stringify({ request: 'help-1', seen: 'as-seen', text: 'We added more.' }) })));
  });

  it('says who already answered', async () => {
    fetchMock.mockImplementation(() => ok({ ...list, people: [{ ...list.people[0], askedAt: null, help: { words: 'Request assistance · A bill', wordsAr: 'طلب مساعدة · فاتورة', answeredBy: 'Sara' } }] }));
    render(<PeoplePage />);
    expect((await screen.findByTestId('people-row')).textContent).toContain('Answered by Sara');
  });

  it('"Message" writes to them about their ask', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Message Lina' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Write to Lina' }), { target: { value: 'What for?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/message', expect.objectContaining({ method: 'POST', body: JSON.stringify({ ask: 'ask-1', text: 'What for?' }) })));
  });

  it('keeps the box still while a message sends, so nothing typed is thrown away', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/admin/people/lina/message') return new Promise((resolve) => { answer = resolve; });
      return ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {});
    });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Message Lina' }));
    const box = screen.getByRole('textbox', { name: 'Write to Lina' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'What for?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(box.disabled).toBe(true);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/message', expect.anything()));
    answer({ ok: false, status: 500, json: () => Promise.resolve({}) });
    await waitFor(() => expect(box.disabled).toBe(false));
    expect(box.value).toBe('What for?');
  });

  it('"Say no" answers the ask', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/say-no', expect.objectContaining({ method: 'POST', body: JSON.stringify({ ask: 'ask-1' }) })));
  });

  it('goes straight to giving from a waiting row', async () => {
    render(<PeoplePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Give extra' }));
    expect(await screen.findByRole('heading', { name: 'Give Lina extra' })).toBeTruthy();
  });

  it('"Give extra" sends the typed amount, the limit that stopped them and the day it ends', async () => {
    await open();
    fireEvent.click(within(screen.getByTestId('people-panel')).getByRole('button', { name: 'Give extra' }));
    expect(screen.getByRole('heading', { name: 'Give Lina extra' })).toBeTruthy();
    expect(screen.getByText('more every 5 hours')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/extra', expect.objectContaining({ method: 'POST' })));
    const body = JSON.parse((fetchMock.mock.calls.find(([url]) => url === '/api/admin/people/lina/extra')![1] as { body: string }).body);
    expect(body).toMatchObject({ what: 'replies', amount: '20', endsAt: endOf('month', '') });
  });

  it('a try whose answer was lost sends the same gift again, even after the month has turned', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-31T23:59:00Z'), doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'performance'] });
    try {
      let answer: (value: unknown) => void = () => undefined;
      fetchMock.mockImplementation((url: string) => {
        if (url === '/api/admin/people/lina/extra') return new Promise((resolve) => { answer = resolve; });
        return ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {});
      });
      const sent = () => fetchMock.mock.calls.filter(([url]) => url === '/api/admin/people/lina/extra').map(([, init]) => JSON.parse((init as { body: string }).body));
      await open();
      fireEvent.click(within(screen.getByTestId('people-panel')).getByRole('button', { name: 'Give extra' }));
      fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '20' } });
      fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
      await waitFor(() => expect(sent()).toHaveLength(1));
      jest.setSystemTime(new Date('2027-01-01T00:01:00Z'));
      answer({ ok: false, status: 500, json: () => Promise.resolve({}) });
      await waitFor(() => expect((screen.getByRole('button', { name: 'Give extra' }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
      await waitFor(() => expect(sent()).toHaveLength(2));
      expect(sent()[1]).toEqual(sent()[0]);
      expect(sent()[0].endsAt).toBe('2026-12-31T23:59:59.000Z');
    } finally {
      jest.useRealTimers();
    }
  });

  it('offers a second one when they already have it, and sends it as meant', async () => {
    fetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/admin/people/lina/extra' && !JSON.parse(init!.body!).again) return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: 'They already have this extra until that day. Nothing was added.', code: 'already' }) });
      return ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? person : {});
    });
    await open();
    fireEvent.click(within(screen.getByTestId('people-panel')).getByRole('button', { name: 'Give extra' }));
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Give extra' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Lina already has this extra until \d{1,2} \w+\. Nothing was added\./);
    // Another figure is another extra, so it is given the usual way
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '21' } });
    expect(screen.queryByRole('button', { name: 'Add a second one' })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Type an amount'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add a second one' }));
    const sent = () => fetchMock.mock.calls.filter(([url]) => url === '/api/admin/people/lina/extra').map(([, init]) => JSON.parse((init as { body: string }).body));
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]).toMatchObject({ amount: '20', again: true });
    expect(sent()[1].grantKey).not.toBe(sent()[0].grantKey);
  });

  it('asks once before an extra is ended: "Keep it" ends nothing, "End it now" does', async () => {
    // The month's last second in UTC: still December to whoever reads it east of there
    const given = [{ words: '$5 for computers', until: '2099-12-31T23:59:59.000Z', endKey: 'lot:1' }];
    fetchMock.mockImplementation((url: string) => ok(url.startsWith('/api/admin/people?') ? list : url === '/api/admin/people/lina' ? { ...person, given } : {}));
    const ended = () => fetchMock.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'DELETE');
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Extra given/ }));
    fireEvent.click(screen.getByRole('button', { name: 'End it now' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('End Lina’s extra now?');
    expect(dialog.textContent).toMatch(/Lina keeps what is already used\. The rest of the \$5 for computers goes away today instead of 31 Dec\./);
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(ended()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'End it now' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'End it now' }));
    await waitFor(() => expect(ended()).toHaveLength(1));
    expect(JSON.parse((ended()[0][1] as { body: string }).body)).toEqual({ key: 'lot:1' });
  });

  it('names a month-end by its UTC day, and any other end by the reader’s own day', () => {
    expect(endDayWords('2026-12-31T23:59:59.000Z')).toBe('31 Dec');
    const moment = new Date('2026-12-28T21:30:00.000Z');
    expect(endDayWords(moment.toISOString())).toBe(moment.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }));
  });

  it('ends on the last second of this month or the next, or of the day picked', () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    expect(endOf('month', '', now)).toBe('2026-12-31T23:59:59.000Z');
    expect(endOf('next', '', now)).toBe('2027-01-31T23:59:59.000Z');
    expect(endOf('day', '2027-01-05', now)).toBe('2027-01-05T23:59:59.000Z');
    expect(endOf('day', '2026-12-01', now)).toBeNull();
  });
});

describe('People requests and language', () => {
  it.each([
    ['storage', 'Drive space'],
    ['tasks', 'AI replies for goals and tasks'],
  ])('keeps a %s request distinct and declines only the exact request', async (kind, label) => {
    const stop = { ...person.stop, kind };
    fetchMock.mockImplementation((url: string) => ok(url.startsWith('/api/admin/people?')
      ? { ...list, people: [{ ...list.people[0], stop }] }
      : { ...person, stop, askId: `waiting-${kind}` }));
    await open();
    expect(screen.getByTestId('people-ask').textContent).toContain(label);
    expect(screen.getByTestId('people-row').textContent).toContain(`Asked for more ${label}`);
    expect(screen.queryByRole('button', { name: 'Give extra' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/say-no',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ ask: `waiting-${kind}` }) })));
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/extra'))).toBe(false);
  });

  it('shows the Arabic request and Gregorian end date in RTL, and waits for the tap before granting', async () => {
    const language = jest.spyOn(window.navigator, 'language', 'get').mockReturnValue('ar-SA');
    try {
      await open();
      expect(screen.getByTestId('people-ask').textContent).toContain('ردود الذكاء الاصطناعي');
      fireEvent.click(within(screen.getByTestId('people-panel')).getByRole('button', { name: 'منح المزيد' }));
      const form = screen.getByTestId('people-give');
      expect(form.getAttribute('dir')).toBe('rtl');
      expect(form.getAttribute('lang')).toBe('ar-SA');
      expect(endDayWords('2026-12-31T23:59:59Z', true)).toContain('ديسمبر');
      fireEvent.change(within(form).getByPlaceholderText('اكتب المقدار'), { target: { value: '20' } });
      expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/extra'))).toBe(false);
      fireEvent.click(within(form).getByRole('button', { name: 'منح المزيد' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/admin/people/lina/extra', expect.objectContaining({ method: 'POST' })));
      const writes = fetchMock.mock.calls.filter(([url]) => url.endsWith('/extra'));
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0][1].body)).toMatchObject({ what: 'replies', amount: '20', endsAt: endOf('month', '') });
    } finally {
      language.mockRestore();
    }
  });
});
