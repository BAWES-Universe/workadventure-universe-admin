/**
 * @jest-environment jsdom
 *
 * The website Brick's two scripts (item 73), run as a browser runs them: public/brick.js on a company's page and
 * public/brick-panel.js inside the frame. What matters here is what a visitor is promised: nothing kept or sent before
 * "Start chatting", nothing ticked for them before something goes to the team, and "received" only when it was.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const script = (name: string) => readFileSync(join(process.cwd(), 'public', name), 'utf8');
const run = (source: string) => new Function(source)();
const settle = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};

const CONFIG = {
  key: 'pub_abcdefgh1234',
  site: 'https://lumen-tutors.example',
  lang: 'en',
  full: false,
  name: 'Lumen',
  company: 'Lumen Tutors',
  hello: null,
  questions: [],
  link: null,
  privacyUrl: 'https://lumen-tutors.example/privacy',
  filesOn: false,
  keepMonths: 12,
  botServerUrl: 'https://bot.example',
};

type Answer = { status?: number; body: unknown } | 'offline';
let answers: Record<string, Answer[]>;
let calls: { url: string; method: string; body: Record<string, unknown> | null }[];

beforeEach(() => {
  answers = {};
  calls = [];
  window.localStorage.clear();
  window.matchMedia = jest.fn().mockReturnValue({ matches: false, addEventListener: jest.fn() }) as never;
  window.fetch = jest.fn(async (url: string, options: RequestInit = {}) => {
    calls.push({ url, method: options.method ?? 'GET', body: typeof options.body === 'string' ? JSON.parse(options.body) : null });
    const key = Object.keys(answers).find((part) => url.includes(part));
    const queue = key ? answers[key] : [];
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    if (!next || next === 'offline') throw new Error('offline');
    const status = next.status ?? 200;
    return { status, ok: status < 300, json: async () => next.body } as Response;
  }) as never;
});

async function panel(config: Partial<typeof CONFIG> = {}) {
  document.body.innerHTML = `<div id="panel"></div><script type="application/json" id="brick">${JSON.stringify({ ...CONFIG, ...config })}</script>`;
  run(script('brick-panel.js'));
  await settle();
}

const text = () => document.getElementById('panel')!.textContent!;
const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find((one) => one.textContent === label || one.getAttribute('aria-label') === label);
  if (!found) throw new Error(`No button "${label}" in: ${text()}`);
  return found;
};
const tap = async (label: string) => {
  button(label).click();
  await settle();
};
const type = (selector: string, value: string) => {
  const field = document.querySelector<HTMLInputElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event('input'));
};
const start = async () => {
  answers['/visitors'] = [{ body: { token: 'token-0123456789-0123456789' } }];
  await tap('Start chatting');
};

describe('the panel', () => {
  it('keeps and sends nothing before "Start chatting"', async () => {
    await panel();
    expect(text()).toContain('Before you start');
    expect(text()).toContain('You’re talking to an AI Brick, not a person. You can ask for a person at any time.');
    expect(text()).toContain('nothing is saved until you start. Then Universe keeps this chat for up to 12 months.');
    expect(text()).toContain('Run by Lumen Tutors on Universe');
    expect(document.querySelector('textarea')).toBeNull();
    expect(calls).toEqual([]);
    expect(window.localStorage.length).toBe(0);
    await start();
    expect(window.localStorage.getItem('universe-brick:pub_abcdefgh1234')).toBe('token-0123456789-0123456789');
    expect(document.querySelector('textarea')!.placeholder).toBe('Write a message');
    expect(document.querySelector('[data-id="attach"]')).toBeNull();
  });

  it('writes right to left in Arabic', async () => {
    await panel({ lang: 'ar' });
    expect(text()).toContain('قبل أن تبدأ');
    expect(text()).toContain('ابدأ المحادثة');
    expect(text()).toContain('تديره Lumen Tutors');
  });

  it('shows the answer, and the reply limit card when the limit is reached', async () => {
    await panel();
    await start();
    answers['/reply'] = [{ body: { reply: 'Yes, two tutors.' } }, { body: { limit: { kind: 'visitor', resetsAt: null } } }];
    type('textarea', 'A chemistry tutor?');
    await tap('Send');
    expect(text()).toContain('Yes, two tutors.');
    type('textarea', 'And physics?');
    await tap('Send');
    expect(text()).toContain('You’ve reached Lumen’s reply limit for now');
    expect(text()).toContain('Try again later, or send your question to the team.');
    expect(document.querySelector('textarea')!.disabled).toBe(true);
    expect(document.querySelector('textarea')!.placeholder).toBe('Try again later');
    expect(button('Send to the team')).toBeTruthy();
  });

  it('ticks nothing for the visitor, and sends the team only what they ticked', async () => {
    await panel();
    await start();
    answers['/reply'] = [{ body: { reply: 'I can’t tell.' } }];
    type('textarea', 'Which level?');
    await tap('Send');
    await tap('Talk to a person');
    expect(text()).toContain('Check what goes to the team');
    expect(text()).toContain('Lumen Tutors team, in their chat in Universe');
    expect(text()).toContain('This chat (2 messages)');
    expect([...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].map((box) => box.checked)).toEqual([false]);
    expect(document.querySelector<HTMLTextAreaElement>('#question')!.value).toBe('Which level?');
    expect(calls.some((call) => call.url.includes('/handoff'))).toBe(false);
    answers['/handoff'] = [{ body: { state: 'received' } }];
    await tap('Send to the team');
    expect(calls.at(-1)!.body).toMatchObject({ includeChat: false, files: [], email: '', question: 'Which level?' });
    expect(text()).toContain('Received by Lumen Tutors');
    expect(text()).toContain('Sent to the Lumen Tutors team’s chat in Universe: your question');
    expect(text()).not.toContain('your question, this chat');
  });

  it('when the connection drops, checks that same request and never offers a second send', async () => {
    await panel();
    await start();
    await tap('Talk to a person');
    type('#question', 'Can I book Tuesday?');
    answers['/handoff'] = ['offline', { body: { state: 'received' } }];
    await tap('Send to the team');
    expect(text()).toContain('Not sure it reached the team yet');
    expect(() => button('Send to the team')).toThrow();
    await tap('Check again');
    const sent = calls.filter((call) => call.url.includes('/handoff'));
    expect(sent).toHaveLength(2);
    expect(sent[1].body!.requestId).toBe(sent[0].body!.requestId);
    expect(text()).toContain('Received by Lumen Tutors');
    expect(window.localStorage.getItem('universe-brick:pub_abcdefgh1234:send')).toBeNull();
  });

  it('says turned down only when the team’s side said no', async () => {
    await panel();
    await start();
    await tap('Talk to a person');
    type('#question', 'Hello?');
    answers['/handoff'] = [{ body: { state: 'refused' } }];
    await tap('Send to the team');
    expect(text()).toContain('Couldn’t send to the team');
    expect(text()).toContain('did not go. Nothing was sent.');
    expect(button('Try again')).toBeTruthy();
  });

  it('asks before deleting, and says the team keeps its copy', async () => {
    await panel();
    await start();
    await tap('Talk to a person');
    type('#question', 'Hello?');
    answers['/handoff'] = [{ body: { state: 'received' } }];
    await tap('Send to the team');
    await tap('Delete this chat');
    expect(text()).toContain('This deletes the chat you see in this bubble, and Universe’s copy of it.');
    expect(text()).toContain('You sent a copy to the Lumen Tutors team today. Deleting here does not remove the team’s copy. It stays with them.');
    // What stays behind is said before they delete
    expect(text()).toContain('Universe keeps, for up to a year, a count of what was sent from your network address (stored scrambled), with none of your words.');
    answers['/chat'] = [{ body: { deleted: true } }];
    await tap('Delete this chat');
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' });
    expect(window.localStorage.length).toBe(0);
    expect(text()).toContain('Before you start');
  });
});

describe('adding a file', () => {
  it('sends the file itself, with its type and name', async () => {
    await panel({ filesOn: true });
    await start();
    answers['/files'] = [{ body: { id: 'f1', name: 'تقرير.txt', type: 'text/plain', size: 1 } }];
    const picker = document.querySelector<HTMLInputElement>('input[type=file]')!;
    const file = new File(['x'], 'تقرير.txt', { type: 'text/plain' });
    Object.defineProperty(picker, 'files', { value: [file] });
    picker.dispatchEvent(new Event('change'));
    await settle();
    const [, options] = (window.fetch as jest.Mock).mock.calls.at(-1)!;
    expect(options.body).toBe(file);
    expect(options.headers).toEqual({ Authorization: 'Bearer token-0123456789-0123456789', 'Content-Type': 'text/plain', 'X-File-Name': encodeURIComponent('تقرير.txt') });
    expect(text()).toContain('تقرير.txt');
  });
});

describe('a file there is no room for', () => {
  it('says no more can be added', async () => {
    await panel({ filesOn: true });
    await start();
    answers['/files'] = [{ status: 413, body: { code: 'no_room' } }];
    const picker = document.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['x'], 'a.txt')] });
    picker.dispatchEvent(new Event('change'));
    await settle();
    expect(text()).toContain('No more files can be added here.');
  });
});

describe('a file that did not reach the team', () => {
  const chat = (why: 'too_big' | 'not_sent', sending = false) => ({
    body: {
      messages: [{ from: 'visitor', text: 'Can you check my order?', files: [{ id: 'f1', name: 'order-list.pdf' }, { id: 'f2', name: 'photo.png' }], at: new Date().toISOString() }],
      sentToTeam: true,
      sentFiles: ['f1'],
      missedFiles: [{ id: 'f2', why, requestId: 'request-1234', sending }],
    },
  });
  const open = async (why: 'too_big' | 'not_sent') => {
    window.localStorage.setItem('universe-brick:pub_abcdefgh1234', 'token-0123456789-0123456789');
    answers['/chat'] = [chat(why)];
    await panel({ filesOn: true });
  };

  it('says so under the file, and sends only that one again', async () => {
    await open('not_sent');
    expect(text()).toContain('PDF · sent to the team');
    expect(text()).toContain('Didn’t reach the team');
    answers['/files'] = [{ body: { id: 'f3', name: 'photo.png' } }];
    answers['/handoff'] = [{ body: { state: 'received' } }];
    answers['/chat'] = [{ body: { ...chat('not_sent').body, sentFiles: ['f1', 'f2'], missedFiles: [] } }];
    await tap('Add it again');
    const picker = document.querySelector<HTMLInputElement>('input[data-again="f2"]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['x'], 'photo.png', { type: 'image/png' })] });
    picker.dispatchEvent(new Event('change'));
    await settle();
    await settle();
    const sent = calls.filter((call) => call.url.includes('/handoff'));
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ question: '', includeChat: false, files: ['f3'], again: { requestId: 'request-1234', fileId: 'f2' } });
    expect(text()).toContain('PNG · sent to the team');
    expect(text()).not.toContain('Didn’t reach the team');
  });

  it('asks for a smaller one only when size was the reason', async () => {
    await open('too_big');
    expect(text()).toContain('Too big for the team’s chat');
    expect(button('Add a smaller one')).toBeTruthy();
    expect(text()).not.toContain('Add it again');
  });
});

describe('the loader on a company’s page', () => {
  async function load(lang = 'en', config: unknown = { name: 'Lumen' }) {
    document.documentElement.lang = lang;
    document.body.innerHTML = '';
    (window as unknown as Record<string, unknown>).__universeBricks = undefined;
    answers['/api/website/'] = [config ? { body: config } : { status: 404, body: {} }];
    const tag = document.createElement('script');
    tag.src = 'https://universe.example/brick.js';
    tag.setAttribute('data-brick', CONFIG.key);
    Object.defineProperty(document, 'currentScript', { configurable: true, get: () => tag });
    run(script('brick.js'));
    await settle();
    return document.querySelector('[data-universe-brick]')?.shadowRoot ?? null;
  }

  it('draws one still bubble, and makes the frame only when it is tapped', async () => {
    const root = (await load())!;
    const bubble = root.querySelector('button')!;
    expect(bubble.textContent).toBe('Ask Lumen');
    expect(root.querySelector('iframe')).toBeNull();
    expect(window.localStorage.length).toBe(0);
    bubble.click();
    const frame = root.querySelector('iframe')!;
    expect(frame.src).toBe(`https://universe.example/w/${CONFIG.key}?site=${encodeURIComponent(window.location.origin)}&lang=en`);
    expect(bubble.getAttribute('aria-expanded')).toBe('true');
    // A message from anywhere else does not close it
    window.dispatchEvent(new MessageEvent('message', { origin: 'https://evil.example', data: { universeBrick: CONFIG.key, type: 'close' }, source: frame.contentWindow }));
    expect(frame.hidden).toBe(false);
    window.dispatchEvent(new MessageEvent('message', { origin: 'https://universe.example', data: { universeBrick: CONFIG.key, type: 'close' }, source: frame.contentWindow }));
    expect(frame.hidden).toBe(true);
    expect(root.activeElement).toBe(bubble);
  });

  it('follows the page’s language, and draws nothing where the site is not on the list', async () => {
    expect((await load('ar-KW'))!.querySelector('button')!.textContent).toBe('اسأل Lumen');
    expect(await load('en', null)).toBeNull();
  });
});

/** Holds the answer to one address until the test lets it go. */
function held(part: string, answer: { status?: number; body: unknown }) {
  const before = window.fetch as jest.Mock;
  const waiting: (() => void)[] = [];
  window.fetch = jest.fn(async (url: string, options: RequestInit = {}) => {
    if (!url.includes(part)) return before(url, options);
    calls.push({ url, method: options.method ?? 'GET', body: null });
    await new Promise<void>((resolve) => waiting.push(resolve));
    const status = answer.status ?? 200;
    return { status, ok: status < 300, json: async () => answer.body } as Response;
  }) as never;
  return async () => {
    waiting.splice(0).forEach((go) => go());
    await settle();
  };
}

/** Files of a given size, chosen in the picker, without holding that much memory. */
async function pick(...sizes: number[]) {
  const picker = document.querySelector<HTMLInputElement>('input[type=file]')!;
  const chosen = sizes.map((size, index) => {
    const file = new File(['x'], `big-${index}.pdf`, { type: 'application/pdf' });
    Object.defineProperty(file, 'size', { value: size });
    return file;
  });
  Object.defineProperty(picker, 'files', { configurable: true, value: chosen });
  picker.dispatchEvent(new Event('change'));
  await settle();
}

describe('what arrives late, or too early', () => {
  it('takes no message until the chat so far is read', async () => {
    window.localStorage.setItem('universe-brick:pub_abcdefgh1234', 'token-0123456789-0123456789');
    const arrive = held('/chat', { body: { messages: [{ from: 'visitor', text: 'Earlier', files: [], at: new Date().toISOString() }], sentToTeam: false } });
    await panel();
    expect((button('Send') as HTMLButtonElement).disabled).toBe(true);
    type('textarea', 'Too soon?');
    await tap('Send');
    expect(calls.some((call) => call.url.includes('/reply'))).toBe(false);
    await arrive();
    expect(text()).toContain('Earlier');
    expect((button('Send') as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps a file that lands after the chat was deleted out of the next chat', async () => {
    await panel({ filesOn: true });
    await start();
    const arrive = held('/files', { body: { id: 'f1', name: 'old.pdf', type: 'application/pdf', size: 1 } });
    await pick(1);
    answers['/chat'] = [{ body: { deleted: true } }];
    await tap('Delete this chat');
    await tap('Delete this chat');
    // The next chat has a token of its own, as every chat does
    answers['/visitors'] = [{ body: { token: 'token-9876543210-9876543210' } }];
    await tap('Start chatting');
    await arrive();
    expect(text()).not.toContain('old.pdf');
    answers['/reply'] = [{ body: { reply: 'Hello.' } }];
    type('textarea', 'New chat');
    await tap('Send');
    expect(calls.filter((call) => call.url.includes('/reply')).at(-1)!.body!.files).toEqual([]);
  });

  it('counts files still on their way in what one message may carry', async () => {
    await panel({ filesOn: true });
    await start();
    held('/files', { body: { id: 'f1', name: 'big.pdf', type: 'application/pdf', size: 1 } });
    const size = 15 * 1024 * 1024;
    await pick(size);
    await pick(size);
    await pick(size);
    expect(calls.filter((call) => call.url.includes('/files'))).toHaveLength(2);
    expect(text()).toContain('That file is too large.');
  });

  it('holds nothing for a limit whose time has already passed', async () => {
    await panel();
    await start();
    answers['/reply'] = [{ body: { limit: { kind: 'visitor', resetsAt: new Date(Date.now() - 1000).toISOString() } } }];
    type('textarea', 'Still there?');
    await tap('Send');
    expect(document.querySelector('textarea')!.disabled).toBe(false);
    expect(button('Try again')).toBeTruthy();
  });

  it('takes up an unconfirmed send again before it offers a new one', async () => {
    await panel();
    await start();
    await tap('Talk to a person');
    type('#question', 'Can I book Tuesday?');
    answers['/handoff'] = ['offline'];
    await tap('Send to the team');
    await tap('Not now');
    answers['/handoff'] = [{ body: { state: 'received' } }];
    await tap('Talk to a person');
    expect(() => button('Send to the team')).toThrow();
    const sent = calls.filter((call) => call.url.includes('/handoff'));
    expect(sent).toHaveLength(2);
    expect(sent[1].body!.requestId).toBe(sent[0].body!.requestId);
    expect(text()).toContain('Received by Lumen Tutors');
  });
});

describe('the page behind an open chat', () => {
  it('stops scrolling while the chat fills the screen, and only then', async () => {
    let changed = () => undefined as void;
    const phone = { matches: false, addEventListener: (_: string, listener: () => void) => (changed = listener) };
    window.matchMedia = jest.fn().mockReturnValue(phone) as never;
    document.documentElement.lang = 'en';
    document.documentElement.style.overflow = 'scroll';
    document.body.innerHTML = '';
    (window as unknown as Record<string, unknown>).__universeBricks = undefined;
    answers['/api/website/'] = [{ body: { name: 'Lumen' } }];
    const tag = document.createElement('script');
    tag.src = 'https://universe.example/brick.js';
    tag.setAttribute('data-brick', CONFIG.key);
    Object.defineProperty(document, 'currentScript', { configurable: true, get: () => tag });
    run(script('brick.js'));
    await settle();
    const bubble = document.querySelector('[data-universe-brick]')!.shadowRoot!.querySelector('button')!;
    bubble.click();
    expect(document.documentElement.style.overflow).toBe('scroll');
    phone.matches = true;
    changed();
    expect([document.documentElement.style.overflow, bubble.style.visibility]).toEqual(['hidden', 'hidden']);
    phone.matches = false;
    changed();
    expect([document.documentElement.style.overflow, bubble.style.visibility]).toEqual(['scroll', '']);
    phone.matches = true;
    changed();
    bubble.click();
    expect([document.documentElement.style.overflow, bubble.style.visibility]).toEqual(['scroll', '']);
    document.documentElement.style.overflow = '';
  });
});
