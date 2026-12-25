/** @jest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * The Voice part of the Universe AI page (#792, design A): what Universe AI listens and speaks with, the voice providers, and the
 * companies people can add a key for. Every call goes through a fake `authenticatedFetch`, so no company is called.
 */

type Row = Record<string, unknown>;
const calls: { method: string; url: string; body: Row | null }[] = [];
let providers: Row[];
let voicesAnswer: { ok: boolean; status?: number; body: unknown };
// When set, the voice list answers only once it settles
let holdVoices: Promise<void> | null = null;
let patchAnswer: { ok: boolean; body: unknown };
// When set, reading the list never answers: the moment after a save, before the list that follows it arrives
let holdList = false;
let checkAnswer: { ok: boolean; body: unknown };
let savedCheckAnswer: { ok: boolean; body: unknown };
// When set, Check key on a saved provider answers only once it settles
let holdSavedCheck: Promise<void> | null = null;
const push = jest.fn();

jest.mock('@/lib/client-auth', () => ({
  authenticatedFetch: (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(init.body) : null });
    const answer = (ok: boolean, body: unknown, status = ok ? 200 : 400) => Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
    if (url === '/api/admin/voice-providers' && method === 'GET') return holdList ? new Promise(() => {}) : answer(true, { providers });
    if (url.split('?')[0].endsWith('/voices')) return (holdVoices ?? Promise.resolve()).then(() => answer(voicesAnswer.ok, voicesAnswer.body, voicesAnswer.status));
    if (method === 'PATCH') return answer(patchAnswer.ok, patchAnswer.body);
    if (url === '/api/admin/voice-providers/check') return answer(checkAnswer.ok, checkAnswer.body);
    if (url.endsWith('/check')) return (holdSavedCheck ?? Promise.resolve()).then(() => answer(savedCheckAnswer.ok, savedCheckAnswer.body));
    if (url === '/api/admin/voice-providers' && method === 'POST') return answer(true, { provider: {} }, 201);
    return answer(true, {});
  },
}));
jest.mock('@/components/ui/toast', () => ({ useToast: () => ({ addToast: jest.fn() }) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push, back: jest.fn() }) }));
jest.mock('@/app/admin/orbit-frame-context', () => ({ ...jest.requireActual('@/app/admin/orbit-frame-context'), useReplacePage: () => jest.fn() }));

import { VoiceSection } from '@/app/admin/ai-providers/voice-section';
import NewVoiceProviderPage from '@/app/admin/ai-providers/voice/new/page';
import VoiceProviderPage from '@/app/admin/ai-providers/voice/[id]/page';
import { voiceServerLimits } from '@/app/admin/components/limits';
import { defaultChangeLine, withStartingModel } from '@/app/admin/ai-providers/voice/voice-shared';
import { VOICE_LIMITS_RECOMMENDED } from '@/lib/voice-limit-values';

const provider = (changes: Row): Row => ({ region: null, endpoint: null, hasKey: true, defaultRecognition: false, defaultSpeech: false, defaultVoiceId: null, defaultVoiceName: null, bots: { recognition: 0, speech: 0, total: 0 }, ...changes });
const soniox = () => provider({ id: 'v-soniox', adapter: 'soniox', name: 'Soniox', recognition: true, speech: false, enabled: true, apiKeyLast4: '9f3c', models: [{ id: 'stt-rt-v6', label: 'Real-time v3', kind: 'recognition' }], defaultRecognition: true, bots: { recognition: 14, speech: 0, total: 14 } });
const eleven = () =>
  provider({ id: 'v-eleven', adapter: 'elevenlabs', name: 'ElevenLabs', recognition: false, speech: true, enabled: true, apiKeyLast4: 'a1b2', models: [{ id: 'eleven_flash_v2_5', label: 'Flash v2.5', kind: 'speech' }, { id: 'eleven_multilingual_v2', label: 'Multilingual v2', kind: 'speech' }], defaultSpeech: true, defaultVoiceId: 'aria', defaultVoiceName: 'Aria', bots: { recognition: 0, speech: 12, total: 12 } });
const cartesia = () => provider({ id: 'v-cartesia', adapter: 'cartesia', name: 'Cartesia', recognition: false, speech: true, enabled: true, apiKeyLast4: '77de', models: [{ id: 'sonic-3', label: 'Sonic 3', kind: 'speech' }], bots: { recognition: 0, speech: 2, total: 2 } });
const deepgram = () => provider({ id: 'v-deepgram', adapter: 'deepgram', name: 'Deepgram', recognition: true, speech: false, enabled: false, apiKeyLast4: 'c044', models: [{ id: 'nova-3', label: 'Nova 3', kind: 'recognition' }] });
const VOICES = [
  { voiceId: 'aria', name: 'Aria', description: 'Calm and clear.', languages: ['en', 'ar'], previewUrl: 'https://x.test/a.mp3' },
  { voiceId: 'sarah', name: 'Sarah', description: 'Soft and warm.', languages: ['en'], previewUrl: null },
];

beforeEach(() => {
  calls.length = 0;
  providers = [soniox(), eleven(), cartesia(), deepgram()];
  voicesAnswer = { ok: true, body: { voices: VOICES } };
  holdVoices = null;
  patchAnswer = { ok: true, body: { provider: {} } };
  holdList = false;
  checkAnswer = { ok: true, body: { ok: true } };
  savedCheckAnswer = { ok: true, body: { ok: true, models: null } };
  holdSavedCheck = null;
  push.mockReset();
});

const patches = () => calls.filter((call) => call.method === 'PATCH');
// Picks a model in the sheet's model menu (jsdom has no pointer capture or scrolling, which the menu asks for)
async function pickModel(sheet: HTMLElement, name: RegExp) {
  Object.assign(Element.prototype, { hasPointerCapture: () => false, releasePointerCapture: () => undefined, scrollIntoView: () => undefined });
  fireEvent.keyDown(within(sheet).getByRole('combobox'), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name }));
}

// The models on a provider's list (the ticks Universe offers are model rows too)
const listedRows = () => screen.queryAllByTestId('model-row').filter((row) => row.tagName === 'LI');

describe('the Voice part', () => {
  it('says what Universe AI listens and speaks with, lists the providers with their bots, and says people can add a key for any company', async () => {
    render(<VoiceSection />);
    const listen = await screen.findByTestId('default-listen');
    expect(within(listen).getByText('Soniox · Real-time v3')).toBeTruthy();
    expect(within(screen.getByTestId('default-speak')).getByText('Aria · ElevenLabs · Flash v2.5')).toBeTruthy();
    expect(screen.getByText('Default for listening')).toBeTruthy();
    expect(screen.getByText('Default for speaking')).toBeTruthy();
    expect(screen.getByText(/Listens · Real-time v3 · key ••••9f3c · 14 Bricks/)).toBeTruthy();
    // Every company in the catalog is offered to people, whatever is on here (lib/voice-keys.ts voiceKeyCompanies)
    expect(screen.getByTestId('people-line').textContent).toBe('People can add their own voice key for any company, whatever is on here.');
    // A default has no Disable; one that isn't the default has Disable (on) or Enable (off)
    expect(screen.queryByRole('button', { name: 'Disable Soniox' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disable Cartesia' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Enable Deepgram' })).toBeTruthy();
  });

  it('says there is no voice yet for bots, and that people can still add their own key, when no provider is set up', async () => {
    providers = [];
    render(<VoiceSection />);
    const empty = await screen.findByTestId('voice-empty');
    expect(empty.textContent).toContain('Universe AI has no voice yet');
    expect(empty.textContent).toContain('People can still add a voice key of their own.');
    expect(empty.textContent).not.toContain('nobody can add');
  });

  it('switches a company on with one tap', async () => {
    render(<VoiceSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Enable Deepgram' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({ url: '/api/admin/voice-providers/v-deepgram', body: { enabled: true } });
  });

  it('asks before switching a company off, and says its bots speak as Universe AI\'s current voice while it is off', async () => {
    render(<VoiceSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disable Cartesia' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('heading', { name: 'Disable Cartesia?' })).toBeTruthy();
    const speak = within(sheet).getByTestId('off-speech');
    expect(speak.textContent).toContain('They speak as Aria on ElevenLabs');
    expect(speak.textContent).toContain('What Universe AI speaks with now');
    expect(speak.textContent).toContain(
      '2 Bricks speak with Cartesia. While it’s off, they speak as Aria on ElevenLabs, so none goes quiet. Turn Cartesia on again and they get their own voices back. A maker can pick another voice any time.'
    );
    expect(within(sheet).queryByTestId('off-recognition')).toBeNull();
    // People can add a Cartesia key whatever is on here, so the sheet doesn't say they can't
    expect(sheet.textContent).not.toContain('People can’t add');
    expect(patches()).toHaveLength(0);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual({ enabled: false });
  });

  it('says the bots answer in text when Universe AI has no starting voice to lend them', async () => {
    providers = [soniox(), { ...eleven(), defaultVoiceId: null, defaultVoiceName: null }, cartesia(), deepgram()];
    render(<VoiceSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disable Cartesia' }));
    const speak = within(await screen.findByRole('dialog')).getByTestId('off-speech');
    expect(speak.textContent).toBe('2 Bricks speak with Cartesia. They answer in text until it’s on again, or until their makers pick another voice.');
  });

  it('says a listening company\'s bot listens with Universe AI\'s current company while it is off', async () => {
    providers = [soniox(), eleven(), cartesia(), { ...deepgram(), enabled: true, bots: { recognition: 1, speech: 0, total: 1 } }];
    render(<VoiceSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disable Deepgram' }));
    const listen = within(await screen.findByRole('dialog')).getByTestId('off-recognition');
    expect(listen.textContent).toContain('It listens with Soniox');
    expect(listen.textContent).toContain('1 Brick listens with Deepgram. While it’s off, it listens with Soniox. Turn Deepgram on again and it listens with it again.');
  });

});

describe('Change what Universe AI listens with', () => {
  it('shows a disabled company but won\'t pick it, and keeps Save off until something changes', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-listen')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('heading', { name: 'Universe AI listens with' })).toBeTruthy();
    const deepgramCard = within(sheet).getByRole('radio', { name: /Deepgram/ });
    expect(deepgramCard.hasAttribute('disabled')).toBe(true);
    expect(deepgramCard.textContent).toContain('Disabled. Enable it to pick it.');
    expect((within(sheet).getByRole('radio', { name: /Soniox/ }) as HTMLButtonElement).getAttribute('aria-checked')).toBe('true');
    expect(within(sheet).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    // Nothing changes yet, and no bot listens with another company, so the line names only new bots
    expect(screen.getByTestId('default-listen').textContent).toContain('A Brick that turns voice on starts with this. Bricks on Soniox listen with this model too.');
    expect(screen.getByTestId('default-speak').textContent).toContain('A Brick that turns voice on starts with this voice. Bricks on ElevenLabs speak with this model too, in their own voices.');
    expect(within(sheet).getByTestId('listen-change-line').textContent).toBe('Bricks that turn voice on from now listen with it.');
    // Every company that can listen is offered the same way: none is marked Recommended
    expect(within(sheet).queryByText('Recommended')).toBeNull();
  });

  it('makes a company the default for listening with the model it starts on, first in its list', async () => {
    providers = [soniox(), eleven(), cartesia(), { ...deepgram(), enabled: true }];
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-listen')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('radio', { name: /Deepgram/ }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({ url: '/api/admin/voice-providers/v-deepgram', body: { defaultRecognition: true, models: [{ id: 'nova-3', label: 'Nova 3', kind: 'recognition' }] } });
  });
});

describe('Change what Universe AI speaks with', () => {
  it('opens on the default company, model and voice, with the company\'s free voices and samples', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    const list = await within(sheet).findByTestId('voice-list');
    expect(calls.some((call) => call.url === '/api/admin/voice-providers/v-eleven/voices?model=eleven_flash_v2_5')).toBe(true);
    expect(within(sheet).getByText('Samples come from ElevenLabs, free.')).toBeTruthy();
    expect(within(sheet).getByRole('searchbox', { name: 'Search voices' }).getAttribute('placeholder')).toBe('Search 2 voices');
    expect(within(list).getByRole('radio', { name: /Aria/ }).getAttribute('aria-checked')).toBe('true');
    // A voice with a sample has a Play button; one without has none
    expect(within(list).getByRole('button', { name: 'Play Aria' })).toBeTruthy();
    expect(within(list).queryByRole('button', { name: 'Play Sarah' })).toBeNull();
    expect(within(sheet).getByTestId('speak-change-line').textContent).toBe('Bricks that turn voice on from now start with it. The 2 Bricks speaking with Cartesia stay on Cartesia.');
    expect(within(sheet).queryByText('Recommended')).toBeNull();
  });

  it('keeps each voice in its own row, a long description cut to two lines and the languages to one', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    const list = await within(sheet).findByTestId('voice-list');
    // A grid list inside the sheet squeezed its rows on a short screen, so long descriptions ran over the next voice
    expect(list.className).not.toMatch(/\bgrid\b/);
    const description = within(list).getByText('Calm and clear.');
    expect(description.className).toContain('line-clamp-2');
    expect(description.getAttribute('title')).toBe('Calm and clear.');
    const languages = description.nextElementSibling as HTMLElement;
    expect(languages.className).toContain('line-clamp-1');
    expect(languages.getAttribute('title')).toBe(languages.textContent);
  });

  it('says that bots on the company it moves away from stay there', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('radio', { name: /Cartesia/ }));
    expect(within(sheet).getByTestId('speak-change-line').textContent).toBe('Bricks that turn voice on from now start with it. The 12 Bricks speaking with ElevenLabs stay on ElevenLabs.');
  });

  it('saves a new starting voice with its name, and only then', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    const list = await within(sheet).findByTestId('voice-list');
    const save = within(sheet).getByRole('button', { name: 'Save' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(list).getByRole('radio', { name: /Sarah/ }));
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({ url: '/api/admin/voice-providers/v-eleven', body: { defaultSpeech: true, defaultVoiceId: 'sarah', defaultVoiceName: 'Sarah' } });
  });

  it('lists the voices of the speaking model picked, and saves the voice again with a new model only from that model\'s list', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByTestId('voice-list');
    await pickModel(sheet, /Multilingual v2/);
    await waitFor(() => expect(calls.some((call) => call.url === '/api/admin/voice-providers/v-eleven/voices?model=eleven_multilingual_v2')).toBe(true));
    await within(sheet).findByTestId('voice-list');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    // Aria is in the new model's list, so it is sent again with the model and stays the starting voice
    expect(patches()[0].body).toMatchObject({ defaultVoiceId: 'aria', defaultVoiceName: 'Aria' });
  });

  it('keeps Save off while the voices of a newly picked model are loading, so a voice picked is never dropped', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(await within(sheet).findByTestId('voice-list')).getByRole('radio', { name: /Sarah/ }));
    let answerVoices: () => void = () => undefined;
    holdVoices = new Promise<void>((resolve) => (answerVoices = resolve));
    await pickModel(sheet, /Multilingual v2/);
    expect(within(sheet).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    answerVoices();
    await within(sheet).findByTestId('voice-list');
    await waitFor(() => expect(within(sheet).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false));
  });

  it('does not save a voice that the speaking model picked does not list', async () => {
    voicesAnswer = { ok: true, body: { voices: [{ voiceId: 'sarah', name: 'Sarah', description: '', languages: [], previewUrl: null }] } };
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByTestId('voice-list');
    await pickModel(sheet, /Multilingual v2/);
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('?model=eleven_multilingual_v2'))).toBe(true));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).not.toHaveProperty('defaultVoiceId');
  });

  it('says the voice picked is not one of a newly picked model\u2019s voices, so saving drops it in plain sight', async () => {
    voicesAnswer = { ok: true, body: { voices: [{ voiceId: 'sarah', name: 'Sarah', description: '', languages: [], previewUrl: null }] } };
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    await within(sheet).findByTestId('voice-list');
    // Aria is the saved voice but not in this model's list either: on the model it starts on, it stays picked and nothing is said
    expect(within(sheet).queryByTestId('voice-not-listed')).toBeNull();
    await pickModel(sheet, /Multilingual v2/);
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('?model=eleven_multilingual_v2'))).toBe(true));
    await within(sheet).findByTestId('voice-list');
    expect((await within(sheet).findByTestId('voice-not-listed')).textContent).toBe('Multilingual v2 doesn\u2019t speak the voice picked. Pick one here, or Bricks start with the first voice ElevenLabs lists.');
    expect(within(sheet).queryByText('No voice picked: Bricks start with the first voice ElevenLabs lists.')).toBeNull();
    // Picking one of its voices clears it
    fireEvent.click(within(within(sheet).getByTestId('voice-list')).getByRole('radio', { name: /Sarah/ }));
    expect(within(sheet).queryByTestId('voice-not-listed')).toBeNull();
  });

  it('searches the voices and says so when none match', async () => {
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    const list = await within(sheet).findByTestId('voice-list');
    fireEvent.change(within(sheet).getByRole('searchbox', { name: 'Search voices' }), { target: { value: 'warm' } });
    // The voice that is picked stays on screen however the list is searched
    expect(within(list).getByRole('radio', { name: /Sarah/ })).toBeTruthy();
    expect(within(list).getByRole('radio', { name: /Aria/ })).toBeTruthy();
    fireEvent.change(within(sheet).getByRole('searchbox', { name: 'Search voices' }), { target: { value: 'zzz' } });
    expect(within(list).getByText('No voice matches that.')).toBeTruthy();
  });

  it('can still save a company when its voices can\'t be listed, and says which voice bots then start with', async () => {
    voicesAnswer = { ok: false, status: 502, body: { error: 'Couldn’t reach Cartesia. Try again in a moment.' } };
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('radio', { name: /Cartesia/ }));
    await waitFor(() => expect(sheet.textContent).toContain('Couldn’t reach Cartesia. Try again in a moment.'));
    expect(sheet.textContent).toContain('Bricks start with the first voice Cartesia lists');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].url).toBe('/api/admin/voice-providers/v-cartesia');
    expect(patches()[0].body).toEqual({ defaultSpeech: true, models: [{ id: 'sonic-3', label: 'Sonic 3', kind: 'speech' }] });
  });

  it('keeps the sheet open and says why when the server turns the change down', async () => {
    patchAnswer = { ok: false, body: { error: 'The default for speaking must be on' } };
    render(<VoiceSection />);
    fireEvent.click(within(await screen.findByTestId('default-speak')).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    const list = await within(sheet).findByTestId('voice-list');
    fireEvent.click(within(list).getByRole('radio', { name: /Sarah/ }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    expect(await within(sheet).findByRole('alert')).toBeTruthy();
    expect(within(sheet).getByRole('alert').textContent).toBe('The default for speaking must be on');
  });
});

describe('what a change of Universe AI\u2019s company or model does to bots', () => {
  type Counted = Parameters<typeof defaultChangeLine>[0][number];
  const as = (row: Row) => row as unknown as Counted;
  const rows = [soniox(), { ...deepgram(), bots: { recognition: 3, speech: 0, total: 3 } }, eleven(), cartesia()].map(as);
  it('moves the bots already on the picked provider to a new model, and says they keep their voices', () => {
    expect(defaultChangeLine(rows, as(eleven()), 'speech', true)).toBe(
      'Bricks that turn voice on from now start with it. The 12 Bricks speaking with ElevenLabs move to this model and keep their voices. The 2 Bricks speaking with Cartesia stay on Cartesia.'
    );
    // Deepgram is off, so its bots borrow Universe AI's default: the new one
    expect(defaultChangeLine(rows, as(soniox()), 'recognition', true)).toBe('Bricks that turn voice on from now listen with it. The 14 Bricks listening with Soniox move to this model. The 3 Bricks on Deepgram listen with it while Deepgram is off.');
  });
  it('says the bots keep their model and voice on a company that ties each voice to its models (Polly, Rime, Together)', () => {
    for (const [adapter, name] of [['aws', 'AWS'], ['rime', 'Rime'], ['together', 'Together AI']]) {
      const tied = as({ ...eleven(), id: `v-${adapter}`, adapter, name });
      expect(defaultChangeLine([tied], tied, 'speech', true)).toBe(
        `Bricks that turn voice on from now start with it. The 12 Bricks speaking with ${name} keep their models and voices, since each ${name} voice speaks only in its own models.`
      );
    }
    const one = as({ ...eleven(), adapter: 'rime', name: 'Rime', bots: { recognition: 0, speech: 1, total: 1 } });
    expect(defaultChangeLine([one], one, 'speech', true)).toBe('Bricks that turn voice on from now start with it. The 1 Brick speaking with Rime keeps its model and voice, since each Rime voice speaks only in its own models.');
  });
  it('says nothing moves when the model stays, and counts one bot as a bot', () => {
    expect(defaultChangeLine(rows, as(eleven()), 'speech', false)).toBe('Bricks that turn voice on from now start with it. The 2 Bricks speaking with Cartesia stay on Cartesia.');
    expect(defaultChangeLine([as({ ...cartesia(), bots: { recognition: 0, speech: 1, total: 1 } })], as(eleven()), 'speech', false)).toBe('Bricks that turn voice on from now start with it. The 1 Brick speaking with Cartesia stays on Cartesia.');
  });
  it('says the bots on a provider that is off use the new default while it is off', () => {
    expect(defaultChangeLine([as({ ...cartesia(), enabled: false })], as(eleven()), 'speech', false)).toBe('Bricks that turn voice on from now start with it. The 2 Bricks on Cartesia speak with it while Cartesia is off.');
    expect(defaultChangeLine([as({ ...cartesia(), enabled: false, bots: { recognition: 0, speech: 1, total: 1 } })], as(eleven()), 'speech', false)).toBe('Bricks that turn voice on from now start with it. The 1 Brick on Cartesia speaks with it while Cartesia is off.');
  });
});

describe('the model Universe AI starts a bot on', () => {
  it('is the first one the provider lists for the job, so picking one moves it to the front of its own job only', () => {
    const models = [
      { id: 'l1', kind: 'recognition' as const },
      { id: 's1', kind: 'speech' as const },
      { id: 's2', kind: 'speech' as const },
      { id: 's3', kind: 'speech' as const },
    ];
    expect(withStartingModel(models, 'speech', 's3').map((model) => model.id)).toEqual(['l1', 's3', 's1', 's2']);
    expect(withStartingModel(models, 'speech', 's1')).toEqual(models);
    expect(withStartingModel(models, 'speech', 'nope')).toEqual(models);
  });
});

describe('New voice provider', () => {
  it('groups the four companies by what they do, then keeps Add provider off until the key is checked and a model is listed', async () => {
    render(<NewVoiceProviderPage />);
    expect(screen.getByRole('heading', { name: 'Pick a company' })).toBeTruthy();
    const listens = screen.getByRole('radiogroup', { name: 'Listens' });
    const speaks = screen.getByRole('radiogroup', { name: 'Speaks' });
    expect(['Soniox', 'Deepgram'].every((name) => within(listens).getByRole('radio', { name: new RegExp(`^${name}`) }))).toBe(true);
    expect(['ElevenLabs', 'Cartesia'].every((name) => within(speaks).getByRole('radio', { name: new RegExp(`^${name}`) }))).toBe(true);
    // Every company is offered the same way, in alphabetical order, with the same neutral line: none is marked Recommended or praised
    // A company that listens and speaks is under both, with the same line (#844)
    expect(within(listens).getAllByRole('radio').map((card) => card.textContent)).toEqual([
      'AssemblyAIListens. Uses your account at assemblyai.com.',
      'AWSListens, speaks and talks live. Uses your AWS account, in the region you pick.',
      'Azure AI SpeechListens and speaks. Uses your Azure Speech resource, in the region you pick.',
      'CartesiaListens and speaks. Uses your account at cartesia.ai.',
      'DeepgramListens and speaks. Uses your account at deepgram.com.',
      'ElevenLabsListens and speaks. Uses your account at elevenlabs.io.',
      'falListens. Uses your account at fal.ai.',
      'GladiaListens. Uses your account at gladia.io.',
      'GradiumListens and speaks. Uses your account at gradium.ai.',
      'GroqListens and speaks. Uses your account at groq.com.',
      'MetaListens. Uses your account at dev.meta.ai.',
      'MistralListens and speaks. Uses your account at mistral.ai.',
      'NVIDIAListens and speaks. Uses your account at build.nvidia.com.',
      'OpenAIListens and talks live. Uses your account at platform.openai.com.',
      'Sarvam AIListens and speaks. Uses your account at sarvam.ai.',
      'Smallest AIListens and speaks. Uses your account at smallest.ai.',
      'SonioxListens and speaks. Uses your account at soniox.com.',
      'SpeechmaticsListens and speaks. Uses your account at speechmatics.com.',
      'Together AIListens and speaks. Uses your account at together.ai.',
      'xAIListens, speaks and talks live. Uses your account at console.x.ai.',
      'ZoomListens and talks live. Talking live is in English. Uses your Zoom AI Services account.',
    ]);
    expect(within(speaks).getAllByRole('radio').map((card) => card.textContent?.split('.')[0])).toEqual(['AsyncSpeaks', 'AWSListens, speaks and talks live', 'Azure AI SpeechListens and speaks', 'BlandSpeaks', 'CAMB', 'CartesiaListens and speaks', 'DeepgramListens and speaks', 'ElevenLabsListens and speaks', 'Fish AudioSpeaks', 'GoogleSpeaks and talks live', 'GradiumListens and speaks', 'GroqListens and speaks', 'HumeSpeaks', 'MiniMaxSpeaks', 'MistralListens and speaks', 'NeuphonicSpeaks', 'NVIDIAListens and speaks', 'Resemble AISpeaks', 'RimeSpeaks', 'Sarvam AIListens and speaks', 'Smallest AIListens and speaks', 'SonioxListens and speaks', 'SpeechifySpeaks', 'SpeechmaticsListens and speaks', 'Together AIListens and speaks', 'xAIListens, speaks and talks live']);
    expect(screen.queryByText('Recommended')).toBeNull();
    fireEvent.click(within(speaks).getByRole('radio', { name: /^ElevenLabs/ }));
    expect(screen.getByRole('heading', { name: 'Set up ElevenLabs' })).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add provider' });
    expect(add.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk_0000000000000000a1b2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    expect(await screen.findByText('ElevenLabs knows this key. Nothing was spoken, so nothing was paid.')).toBeTruthy();
    // The key is checked, but no model is listed yet
    expect(add.hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'eleven_flash_v2_5' } });
    fireEvent.change(screen.getByLabelText('Name people see (optional)'), { target: { value: 'Flash v2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    expect(listedRows()).toHaveLength(1);
    expect(add.hasAttribute('disabled')).toBe(false);
    // A key changed after the check has to be checked again
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk_0000000000000000zzzz' } });
    expect(add.hasAttribute('disabled')).toBe(true);
    expect(calls.filter((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers/check')).toHaveLength(1);
  });

  it('adds the provider on, with its key, its models and the job its company does', async () => {
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Listens' })).getByRole('radio', { name: /^Soniox/ }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'soniox-key-1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('Soniox knows this key. Nothing was spoken, so nothing was paid.');
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'stt-rt-v6' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    // Soniox listens on a websocket address, which is allowed here
    fireEvent.click(screen.getByRole('button', { name: 'Its own address' }));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'http://nope.example.com' } });
    expect(screen.getByRole('alert').textContent).toBe('The address must start with https:// or wss://.');
    expect(screen.getByRole('button', { name: 'Add provider' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'wss://stt-rt.soniox.com/transcribe-websocket' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    const post = calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers');
    expect(post?.body).toEqual({
      adapter: 'soniox',
      name: 'Soniox',
      recognition: true,
      speech: false,
      enabled: true,
      apiKey: 'soniox-key-1234',
      models: [{ id: 'stt-rt-v6', kind: 'recognition' }],
      endpoint: 'wss://stt-rt.soniox.com/transcribe-websocket',
    });
  });

  it('asks for the region and both parts of the key for a company whose keys are made per region (AWS)', async () => {
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Speaks' })).getByRole('radio', { name: /^AWS/ }));
    expect(screen.getByRole('heading', { name: 'Pick the region' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Access key ID'), { target: { value: 'AKIAEXAMPLE' } });
    fireEvent.change(screen.getByLabelText('Secret access key'), { target: { value: 'secret-1234' } });
    // No check before a region is picked: the key only works in its own
    expect(screen.getByRole('button', { name: 'Check key' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Region' })).getByRole('radio', { name: /^Europe \(Stockholm\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('AWS knows this key. Nothing was spoken, so nothing was paid.');
    expect(calls.find((call) => call.url === '/api/admin/voice-providers/check')?.body).toEqual({ adapter: 'aws', apiKey: 'AKIAEXAMPLE:secret-1234', job: 'speech', region: 'eu-north-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'neural' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    expect(calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers')?.body).toMatchObject({
      adapter: 'aws',
      apiKey: 'AKIAEXAMPLE:secret-1234',
      region: 'eu-north-1',
      speech: true,
    });
  });

  it('asks Azure AI Speech\'s region before its key is checked, with where Azure shows it, and saves it', async () => {
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Speaks' })).getByRole('radio', { name: /^Azure AI Speech/ }));
    expect(screen.getByText(/Azure shows it as Location\/Region next to the key/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'azure-key-1234' } });
    expect(screen.getByRole('button', { name: 'Check key' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Region' })).getByRole('radio', { name: /^East US 2/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText(/^Azure AI Speech knows this key/);
    expect(calls.find((call) => call.url === '/api/admin/voice-providers/check')?.body).toEqual({ adapter: 'azure-speech', apiKey: 'azure-key-1234', job: 'speech', region: 'eastus2' });
  });

  it('sets up the job picked for a company that listens and speaks, asking it for that job\'s models (#844)', async () => {
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Listens' })).getByRole('radio', { name: /^Cartesia/ }));
    expect(screen.getByRole('heading', { name: 'Set up Cartesia' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk_car_0000000000001234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('Cartesia knows this key. Nothing was spoken, so nothing was paid.');
    expect(calls.find((call) => call.url === '/api/admin/voice-providers/check')?.body).toMatchObject({ adapter: 'cartesia', job: 'recognition' });
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'ink-whisper' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    expect(calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers')?.body).toMatchObject({
      adapter: 'cartesia',
      recognition: true,
      speech: false,
      models: [{ id: 'ink-whisper', kind: 'recognition' }],
    });
  });
});

describe('New voice provider, models the company lists (#840)', () => {
  it('lists the company\'s models after Check key to tick, each with what the company says, all of them on, one unticked stays off', async () => {
    checkAnswer = {
      ok: true,
      body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech', note: '2 languages · Fast.' }, { id: 'eleven_v3', label: 'Eleven v3', kind: 'speech' }] },
    };
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Speaks' })).getByRole('radio', { name: /^ElevenLabs/ }));
    expect(screen.getByText('Check the key and ElevenLabs’s models show here to tick.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk_0000000000000000a1b2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    expect(await screen.findByText('ElevenLabs knows this key and lists 2 models for it. Nothing was spoken, so nothing was paid.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a model' })).toBeNull();
    const add = screen.getByRole('button', { name: 'Add provider' });
    // The models Universe starts ElevenLabs keys on come first, then the company's; all are on, so it can be added as it is
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.map((box) => box.textContent)).toEqual([
      'Eleven v4 Turboeleven_v4_turbo',
      'Eleven Flash v2.5eleven_flash_v2_5 · 2 languages · Fast.',
      'Eleven v3eleven_v3',
    ]);
    expect(boxes.map((box) => box.getAttribute('aria-checked'))).toEqual(['true', 'true', 'true']);
    expect(add.hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: /^Eleven v3/ }));
    fireEvent.click(add);
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    const post = calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers');
    // Only the model is saved, never the company's line about it; the one unticked is kept off, so the company's list never adds it back
    expect(post?.body?.models).toEqual([
      { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' },
      { id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' },
    ]);
    expect(post?.body?.hiddenModels).toEqual(['speech:eleven_v3']);
  });

  it('starts from the new key’s own list when the key changes, so models ticked for the old key are not saved with it', async () => {
    checkAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' }, { id: 'eleven_v3', label: 'Eleven v3', kind: 'speech' }] } };
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Speaks' })).getByRole('radio', { name: /^ElevenLabs/ }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk_old_000000000000a1b2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText(/lists 2 models for it/);
    // Checking the same key again keeps what was unticked by hand
    fireEvent.click(screen.getByRole('checkbox', { name: /^Eleven v3/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await waitFor(() => expect(calls.filter((call) => call.url === '/api/admin/voice-providers/check')).toHaveLength(2));
    await screen.findByText(/lists 2 models for it/);
    expect(screen.getByRole('checkbox', { name: /^Eleven v3/ }).getAttribute('aria-checked')).toBe('false');
    // Another key lists other models: the old key's ticks go, and all of the new key's models are on (with the ones Universe
    // starts ElevenLabs keys on)
    checkAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_multilingual_v2', label: 'Eleven Multilingual v2', kind: 'speech' }] } };
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk_new_000000000000c3d4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText(/lists 1 model for it/);
    expect(screen.getAllByRole('checkbox').map((box) => [box.textContent, box.getAttribute('aria-checked')])).toEqual([
      ['Eleven v4 Turboeleven_v4_turbo', 'true'],
      ['Eleven Flash v2.5eleven_flash_v2_5', 'true'],
      ['Eleven Multilingual v2eleven_multilingual_v2', 'true'],
    ]);
    expect(screen.queryByRole('checkbox', { name: /^Eleven v3/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    const post = calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers');
    expect(post?.body?.models).toEqual([
      { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' },
      { id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' },
      { id: 'eleven_multilingual_v2', label: 'Eleven Multilingual v2', kind: 'speech' },
    ]);
    expect(post?.body?.hiddenModels).toEqual([]);
  });

  it('offers the models Universe knows to tick, or one to type, for a company that shares no list', async () => {
    render(<NewVoiceProviderPage />);
    fireEvent.click(screen.getByRole('radio', { name: /^Fish Audio/ }));
    expect(screen.getByText(/Fish Audio doesn’t share a list of its models\. Tick the ones Universe knows for it, or type one as Fish Audio writes it\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'S2.1 Pro' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 's2-pro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'S2.1 Pro (free)' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'fish-key-12345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('Fish Audio knows this key. Nothing was spoken, so nothing was paid.');
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    const post = calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers');
    expect(post?.body?.models).toEqual([
      { id: 's2.1-pro', label: 'S2.1 Pro', kind: 'speech' },
      { id: 's2-pro', kind: 'speech' },
      { id: 's2.1-pro-free', label: 'S2.1 Pro (free)', kind: 'speech' },
    ]);
  });
});

describe('New voice provider, Enter in a model field', () => {
  it('adds the model being typed and does not submit the form', async () => {
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Listens' })).getByRole('radio', { name: /^Soniox/ }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'soniox-key-1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('Soniox knows this key. Nothing was spoken, so nothing was paid.');
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'stt-rt-v6' } });
    fireEvent.keyDown(screen.getByLabelText('Model id'), { key: 'Enter' });
    await waitFor(() => expect(listedRows()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'second' } });
    fireEvent.keyDown(screen.getByLabelText('Name people see (optional)'), { key: 'Enter' });
    await waitFor(() => expect(listedRows()).toHaveLength(2));
    expect(calls.some((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers')).toBe(false);
  });
});

describe('New voice provider, a key the company turns away', () => {
  async function setUp(address: string | null) {
    checkAnswer = { ok: false, body: { error: 'Deepgram turned this key away. Check that you copied all of it.' } };
    render(<NewVoiceProviderPage />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Listens' })).getByRole('radio', { name: /^Deepgram/ }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'regional-key-1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('Deepgram turned this key away. Check that you copied all of it.');
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'nova-3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    if (address !== null) {
      fireEvent.click(screen.getByRole('button', { name: 'Its own address' }));
      fireEvent.change(screen.getByLabelText('Address'), { target: { value: address } });
    }
  }

  it('can still be added when an address is typed under Its own address, and says why', async () => {
    await setUp('https://api.eu.deepgram.com');
    expect(screen.getByText(/You can still add it\./)).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add provider' });
    expect(add.hasAttribute('disabled')).toBe(false);
    fireEvent.click(add);
    await waitFor(() => expect(push).toHaveBeenCalledWith('/admin/ai-providers'));
    const post = calls.find((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers');
    expect(post?.body).toMatchObject({ adapter: 'deepgram', apiKey: 'regional-key-1234', endpoint: 'https://api.eu.deepgram.com' });
  });

  it('stays off when no address is typed, or the typed address is not allowed, or the key changes after the check', async () => {
    await setUp(null);
    const add = screen.getByRole('button', { name: 'Add provider' });
    expect(add.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByText(/You can still add it\./)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Its own address' }));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'http://nope.example.com' } });
    expect(add.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'https://api.eu.deepgram.com' } });
    expect(add.hasAttribute('disabled')).toBe(false);
    // A key changed after the check has to be checked again, address or not
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'another-key-5678' } });
    expect(add.hasAttribute('disabled')).toBe(true);
  });
});

describe('a voice provider\u2019s page, after CodeRabbit\u2019s findings on the voice screens', () => {
  const open = async (id: string) => {
    const params = Object.assign(Promise.resolve({ id }), { status: 'fulfilled', value: { id } });
    render(<VoiceProviderPage params={params} />);
    return screen.findByRole('button', { name: 'Add a model' });
  };
  const addModel = async (id: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: id } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
  };

  it('keeps the saved model list on the page, so a second quick edit builds on the first and not on the old list', async () => {
    await open('v-cartesia');
    // The list that follows each save has not arrived yet
    holdList = true;
    await addModel('sonic-4');
    await waitFor(() => expect(patches()).toHaveLength(1));
    await waitFor(() => expect(screen.getAllByTestId('model-row')).toHaveLength(2));
    await addModel('sonic-5');
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect((patches()[1].body as { models: { id: string }[] }).models.map((model) => model.id)).toEqual(['sonic-3', 'sonic-4', 'sonic-5']);
  });

  it('keeps what was typed for a model when it could not be saved, and closes the form once it is', async () => {
    await open('v-cartesia');
    patchAnswer = { ok: false, body: { error: 'Cartesia is not reachable right now.' } };
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'sonic-4' } });
    fireEvent.change(screen.getByLabelText('Name people see (optional)'), { target: { value: 'Sonic 4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    expect(await screen.findByText('Cartesia is not reachable right now.')).toBeTruthy();
    expect((screen.getByLabelText('Model id') as HTMLInputElement).value).toBe('sonic-4');
    expect((screen.getByLabelText('Name people see (optional)') as HTMLInputElement).value).toBe('Sonic 4');
    expect(screen.getAllByTestId('model-row')).toHaveLength(1);
    patchAnswer = { ok: true, body: { provider: {} } };
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    await waitFor(() => expect(screen.queryByLabelText('Model id')).toBeNull());
    expect(patches().at(-1)?.body).toEqual({ models: [{ id: 'sonic-3', label: 'Sonic 3', kind: 'speech' }, { id: 'sonic-4', label: 'Sonic 4', kind: 'speech' }], takenOff: [] });
  });

  it('checks the default\u2019s last model against the list just saved, not the one from before it', async () => {
    // ElevenLabs is the default for speaking, so it keeps a speaking model
    await open('v-eleven');
    holdList = true;
    fireEvent.click(screen.getByRole('button', { name: 'Take Flash v2.5 off' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    // Only the one taken off is named, so a model the company's list added meanwhile is kept and this one stays off
    expect(patches()[0].body?.takenOff).toEqual(['speech:eleven_flash_v2_5']);
    await waitFor(() => expect(screen.getAllByTestId('model-row')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Take Multilingual v2 off' }));
    expect(await screen.findByText(/keeps a speaking model/)).toBeTruthy();
    expect(patches()).toHaveLength(1);
  });

  it('says where its bots borrow a voice while it is off, as the list does, and turns it off only on Disable', async () => {
    await open('v-cartesia');
    expect(screen.getByText('Bricks and people’s own keys can use it. Off, its Bricks borrow Universe AI’s current default until it’s on again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'On' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('heading', { name: 'Disable Cartesia?' })).toBeTruthy();
    expect(within(sheet).getByTestId('off-speech').textContent).toContain(
      '2 Bricks speak with Cartesia. While it’s off, they speak as Aria on ElevenLabs, so none goes quiet. Turn Cartesia on again and they get their own voices back.',
    );
    expect(sheet.textContent).not.toContain('answer in text');
    expect(sheet.textContent).not.toContain('People can’t add');
    expect(patches()).toHaveLength(0);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches()).toHaveLength(0);
    fireEvent.click(screen.getByRole('switch', { name: 'On' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disable' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({ url: '/api/admin/voice-providers/v-cartesia', body: { enabled: false } });
  });

  it('turns off at once when no bot uses it', async () => {
    providers = [soniox(), eleven(), { ...cartesia(), bots: { recognition: 0, speech: 0, total: 0 } }];
    await open('v-cartesia');
    fireEvent.click(screen.getByRole('switch', { name: 'On' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(patches()[0].body).toEqual({ enabled: false });
  });
});

describe('the Change buttons for what Universe AI listens and speaks with', () => {
  it('wait for the list that follows a save, so a sheet opened again can\u2019t save the old default back', async () => {
    providers = [soniox(), eleven(), cartesia(), { ...deepgram(), enabled: true }];
    render(<VoiceSection />);
    const listen = await screen.findByTestId('default-listen');
    await waitFor(() => expect((within(listen).getByRole('button', { name: 'Change' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(listen).getByRole('button', { name: 'Change' }));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('radio', { name: /Deepgram/ }));
    holdList = true;
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((within(screen.getByTestId('default-listen')).getByRole('button', { name: 'Change' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(screen.getByTestId('default-speak')).getByRole('button', { name: 'Change' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('the voice limits', () => {
  it('offers Never for listening a day, which the range allows, and saves it as 0', () => {
    const rows = voiceServerLimits({ ...VOICE_LIMITS_RECOMMENDED }, { signedIn: 30, guest: 10 });
    const listening = rows.find((row) => row.id === 'listenMinutesPerDay')!;
    expect(listening.range?.min).toBe(0);
    expect(listening.options[0]).toMatchObject({ value: 0, label: 'Never' });
    expect(listening.options.map((option) => option.value)).toEqual([0, 15, 30, 60, 120, 240]);
  });

  it('say what 5 guest replies is from the voice replies a guest really has, after the replies kept for text', () => {
    const meaning = (guest: number, textReserveShare = VOICE_LIMITS_RECOMMENDED.textReserveShare) =>
      voiceServerLimits({ ...VOICE_LIMITS_RECOMMENDED, textReserveShare }, { signedIn: 30, guest }).find((row) => row.id === 'guestVoiceReplies')!.options.find((option) => option.value === 5)!.meaning;
    // 1 in 6 kept: 10 replies keep 2, 20 keep 4, 8 keep 2
    expect(meaning(10)).toBe('5 of the 8 voice replies a guest has.');
    expect(meaning(20)).toBe('5 of the 16 voice replies a guest has.');
    expect(meaning(8)).toBe('5 of the 6 voice replies a guest has.');
    // 5 replies keep 1 for text, so only 4 are left for voice
    expect(meaning(5)).toBe('All 4 voice replies a guest has.');
    // 1 in 2 kept: 8 replies keep 4, so 4 are left
    expect(meaning(8, 2)).toBe('All 4 voice replies a guest has.');
    expect(meaning(2)).toBe('The only voice reply a guest has.');
    expect(meaning(1)).toBe('Guests get text only.');
  });

  it('are the 7 from #740, the four a key can change first, each with its recommended value', () => {
    const rows = voiceServerLimits({ ...VOICE_LIMITS_RECOMMENDED }, { signedIn: 30, guest: 10 });
    expect(rows.map((row) => row.id)).toEqual(['turnSeconds', 'replyCharacters', 'replySeconds', 'listenMinutesPerDay', 'followUpSeconds', 'voicesShownFirst', 'textReserveShare', 'guestVoiceReplies', 'longestNoteSeconds', 'noteMinutesPerPerson', 'guestNoteMinutesPerGuest', 'guestNoteMinutesPerUniverse', 'notesAtOnce', 'noteMinutesPerHour']);
    for (const row of rows) {
      expect(row.value).toBe(row.recommended);
      expect(row.options.some((option) => option.value === row.value)).toBe(true);
    }
    const reserve = rows.find((row) => row.id === 'textReserveShare')!;
    expect(reserve.hint).toContain('30 replies keep 5 for text.');
    expect(rows.find((row) => row.id === 'guestVoiceReplies')!.hint).toContain('from their 10 replies');
  });

  it('show a value a super admin set that is not one of the steps, and keep the recommended one beside it', () => {
    const rows = voiceServerLimits({ ...VOICE_LIMITS_RECOMMENDED, textReserveShare: 8, replyCharacters: 900 }, { signedIn: 30, guest: 10 });
    const reserve = rows.find((row) => row.id === 'textReserveShare')!;
    expect(reserve.options.map((option) => option.value)).toEqual([3, 6, 8, 10]);
    expect(reserve.recommended).toBe(6);
    expect(rows.find((row) => row.id === 'replyCharacters')!.value).toBe(900);
  });
});

describe('A voice provider\u2019s key', () => {
  const open = async (id: string) => {
    // Already settled, so React's use() reads it without suspending
    const params = Object.assign(Promise.resolve({ id }), { status: 'fulfilled', value: { id } });
    render(<VoiceProviderPage params={params} />);
    return screen.findByRole('button', { name: 'Replace' });
  };
  const checks = () => calls.filter((call) => call.method === 'POST' && call.url === '/api/admin/voice-providers/check');
  const saves = () => calls.filter((call) => call.method === 'PATCH');

  it('is asked about at the company before it replaces the saved one, and a refused key is not saved', async () => {
    fireEvent.click(await open('v-eleven'));
    checkAnswer = { ok: false, body: { error: 'ElevenLabs doesn\u2019t know this key.' } };
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'sk_new_key_0000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and replace' }));
    expect(await screen.findByText('ElevenLabs doesn\u2019t know this key.')).toBeTruthy();
    expect(checks()).toHaveLength(1);
    expect(checks()[0].body).toEqual({ adapter: 'elevenlabs', apiKey: 'sk_new_key_0000' });
    expect(saves()).toHaveLength(0);
    checkAnswer = { ok: true, body: { ok: true } };
    fireEvent.click(screen.getByRole('button', { name: 'Check and replace' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toEqual({ apiKey: 'sk_new_key_0000' });
  });

  it('is replaced without asking the company when the provider has its own address, which the company can\u2019t vouch for', async () => {
    providers = [soniox(), provider({ ...eleven(), endpoint: 'https://eleven.example.com' })];
    fireEvent.click(await open('v-eleven'));
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'sk_custom_host_0000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0].body).toEqual({ apiKey: 'sk_custom_host_0000' });
    expect(checks()).toHaveLength(0);
  });

  it('is asked about in the provider\u2019s saved region for a company whose keys are made per region (AWS, Azure AI Speech)', async () => {
    providers = [soniox(), provider({ id: 'v-azure', adapter: 'azure-speech', name: 'Azure AI Speech', recognition: false, speech: true, enabled: true, apiKeyLast4: '5e6f', region: 'uaenorth', models: [{ id: 'azure-tts', kind: 'speech' }] })];
    fireEvent.click(await open('v-azure'));
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'azure-new-key-0000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and replace' }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(checks()[0].body).toEqual({ adapter: 'azure-speech', apiKey: 'azure-new-key-0000', region: 'uaenorth' });
    expect(saves()[0].body).toEqual({ apiKey: 'azure-new-key-0000' });
  });

  it('says the company can\u2019t check it when the provider has its own address, instead of a refusal', async () => {
    providers = [soniox(), provider({ ...eleven(), endpoint: 'https://eleven.example.com' })];
    await open('v-eleven');
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    expect(await screen.findByText('This provider uses its own address, so ElevenLabs can\u2019t check its key.')).toBeTruthy();
    expect(calls.some((call) => call.url.endsWith('/check'))).toBe(false);
  });
});

describe('A voice provider\u2019s models, from the company\u2019s own list for its key', () => {
  const open = async (id: string) => {
    const params = Object.assign(Promise.resolve({ id }), { status: 'fulfilled', value: { id } });
    render(<VoiceProviderPage params={params} />);
    return screen.findByRole('button', { name: 'Check key' });
  };

  it('ticks from what the company lists after Check key, keeping a model it doesn\u2019t list as a row', async () => {
    savedCheckAnswer = {
      ok: true,
      body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech', note: '2 languages' }, { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] },
    };
    fireEvent.click(await open('v-eleven'));
    expect(screen.getByText('Check the key to tick models from ElevenLabs\u2019s own list for it.')).toBeTruthy();
    expect(await screen.findByText('ElevenLabs knows this key and lists 2 models for it. Checked just now, nothing paid.')).toBeTruthy();
    const boxes = screen.getAllByRole('checkbox');
    // The saved one it lists first, ticked, then the rest of the company's list
    expect(boxes.map((box) => box.textContent)).toEqual(['Eleven Flash v2.5eleven_flash_v2_5 · 2 languages', 'Eleven v4 Turboeleven_v4_turbo']);
    expect(boxes.map((box) => box.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    // Multilingual v2 isn't on the company's list for this key: it stays a row, to take off by hand
    expect(listedRows().map((row) => row.textContent)).toEqual(['Multilingual v2eleven_multilingual_v2']);
    fireEvent.click(screen.getByRole('checkbox', { name: /^Eleven v4 Turbo/ }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    // Saved in order, the new tick last, and only the model: never the company's line about it
    expect(patches()[0].body).toEqual({
      models: [
        { id: 'eleven_flash_v2_5', label: 'Flash v2.5', kind: 'speech' },
        { id: 'eleven_multilingual_v2', label: 'Multilingual v2', kind: 'speech' },
        { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' },
      ],
      // Nothing was taken off by this tick, so nothing is kept off the company's list
      takenOff: [],
    });
  });

  it('keeps a model off the company\u2019s list when it is unticked, so it does not come back by itself', async () => {
    savedCheckAnswer = {
      ok: true,
      body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' }, { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] },
    };
    fireEvent.click(await open('v-eleven'));
    await screen.findByText('ElevenLabs knows this key and lists 2 models for it. Checked just now, nothing paid.');
    // What the server holds after the save: the model is off its list, so the next read does not have it
    providers = [soniox(), { ...eleven(), models: [{ id: 'eleven_multilingual_v2', label: 'Multilingual v2', kind: 'speech' }] }];
    const before = reads();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Eleven Flash v2\.5/ }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0].body as { takenOff: string[] }).takenOff).toEqual(['speech:eleven_flash_v2_5']);
    // After the list is read again it stays unticked: it does not come back by itself
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Eleven Flash v2\.5/ }).getAttribute('aria-checked')).toBe('false'));
    expect(patches()).toHaveLength(1);
  });

  it('catches a model typed again that is already ticked on the company\u2019s list', async () => {
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await screen.findByText('ElevenLabs knows this key and lists 1 model for it. Checked just now, nothing paid.');
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'eleven_flash_v2_5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
    expect(await screen.findByText('That model is already on the list.')).toBeTruthy();
    expect(patches()).toHaveLength(0);
  });

  it('keeps what is being typed in Add a model when Check key brings the company\u2019s list in', async () => {
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' }] } };
    const check = await open('v-eleven');
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    fireEvent.change(screen.getByLabelText('Model id'), { target: { value: 'half_typed_model' } });
    fireEvent.click(check);
    await screen.findByText('ElevenLabs knows this key and lists 1 model for it. Checked just now, nothing paid.');
    expect((screen.getByLabelText('Model id') as HTMLInputElement).value).toBe('half_typed_model');
  });

  it('drops the answer of a Check key that was still out when the key was replaced, so the old key\u2019s list never shows for the new one', async () => {
    let release!: () => void;
    holdSavedCheck = new Promise<void>((resolve) => {
      release = resolve;
    });
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('/v-eleven/check'))).toBe(true));
    // The key is replaced while that check is still out
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'sk_new_key_0000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and replace' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true));
    await screen.findByText('ElevenLabs knows this key. Checked just now, nothing paid.');
    // Now the old key's answer comes in
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.getByText('ElevenLabs knows this key. Checked just now, nothing paid.')).toBeTruthy();
  });

  // The Address section's own Change, then a new address saved
  const changeAddress = async (address: string) => {
    const section = screen.getByText('Address', { selector: 'h3, h2, p, span, div, label' }).closest('section') as HTMLElement;
    fireEvent.click(within(section).getByRole('button', { name: 'Change' }));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: address } });
    fireEvent.submit(screen.getByLabelText('Address').closest('form') as HTMLFormElement);
  };

  // The Name section's own Change, then a new name saved (it reads the provider again)
  const rename = async (name: string) => {
    const section = screen.getByText('Name', { selector: 'h3, h2, p, span, div, label' }).closest('section') as HTMLElement;
    fireEvent.click(within(section).getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } });
    fireEvent.submit(screen.getByLabelText('Name').closest('form') as HTMLFormElement);
  };
  const reads = () => calls.filter((call) => call.method === 'GET' && call.url === '/api/admin/voice-providers').length;

  it('drops the company\u2019s list when the address changes, so models of the old address can\u2019t be ticked', async () => {
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await screen.findByText('ElevenLabs knows this key and lists 1 model for it. Checked just now, nothing paid.');
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await changeAddress('https://eleven.example.com');
    await waitFor(() => expect(patches().some((patch) => (patch.body as { endpoint?: string }).endpoint === 'https://eleven.example.com')).toBe(true));
    await waitFor(() => expect(screen.queryAllByRole('checkbox')).toHaveLength(0));
    expect(screen.queryByText(/lists 1 model for it/)).toBeNull();
  });

  it('drops the answer of a Check key that was still out when the address changed', async () => {
    let release!: () => void;
    holdSavedCheck = new Promise<void>((resolve) => {
      release = resolve;
    });
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('/v-eleven/check'))).toBe(true));
    await changeAddress('https://eleven.example.com');
    await waitFor(() => expect(patches().some((patch) => (patch.body as { endpoint?: string }).endpoint === 'https://eleven.example.com')).toBe(true));
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByText(/knows this key/)).toBeNull();
  });

  it('does not save a list over 200 models, says so, and still saves unticking one', async () => {
    const many = Array.from({ length: 200 }, (_, index) => ({ id: `m${index}`, label: `Model ${index}`, kind: 'speech' }));
    providers = [soniox(), { ...eleven(), models: many }];
    savedCheckAnswer = { ok: true, body: { ok: true, models: [...many, { id: 'extra', label: 'Extra model', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await screen.findByText('ElevenLabs knows this key and lists 201 models for it. Checked just now, nothing paid.');
    fireEvent.click(screen.getByRole('checkbox', { name: /^Extra model/ }));
    expect(await screen.findByText('A provider can list up to 200 models. Take one off first.')).toBeTruthy();
    expect(patches()).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox', { name: /^Model 0/ }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect((patches()[0].body as { models: unknown[] }).models).toHaveLength(199);
  });

  it('does not say the first ticked model is what bots start on', async () => {
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await screen.findByText('ElevenLabs knows this key and lists 1 model for it. Checked just now, nothing paid.');
    expect(screen.queryByText(/first ticked/i)).toBeNull();
    expect(screen.getByText(/Tick one to let bots pick it, untick one to take it off\./)).toBeTruthy();
  });

  it('drops the list when the provider is read again with another address, and keeps it when only the name changed', async () => {
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] } };
    fireEvent.click(await open('v-eleven'));
    await screen.findByText('ElevenLabs knows this key and lists 1 model for it. Checked just now, nothing paid.');
    // Only the name is different when it is read again: the list stays
    providers = [soniox(), { ...eleven(), name: 'ElevenLabs main' }];
    const before = reads();
    await rename('ElevenLabs main');
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await screen.findByRole('heading', { name: 'ElevenLabs main' });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    // The address is different when it is read again (changed elsewhere): the list and the check are dropped, and nothing is saved from it
    providers = [soniox(), { ...eleven(), name: 'ElevenLabs main', endpoint: 'https://other.example.com' }];
    const again = reads();
    await rename('ElevenLabs');
    await waitFor(() => expect(reads()).toBeGreaterThan(again));
    await waitFor(() => expect(screen.queryAllByRole('checkbox')).toHaveLength(0));
    expect(screen.queryByText(/lists 1 model for it/)).toBeNull();
    expect(patches().every((patch) => !('models' in (patch.body as object)))).toBe(true);
  });

  it('does not take a key changed elsewhere for one replaced here, even when the key replaced here ended in the same four characters', async () => {
    savedCheckAnswer = { ok: true, body: { ok: true, models: [{ id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', kind: 'speech' }] } };
    await open('v-eleven');
    // The key is replaced here with one that ends the same as the saved one (a1b2)
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    fireEvent.change(screen.getByLabelText('New key'), { target: { value: 'sk_new_key_a1b2' } });
    const before = reads();
    fireEvent.click(screen.getByRole('button', { name: 'Check and replace' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await screen.findByText('ElevenLabs knows this key. Checked just now, nothing paid.');
    // The company's list is read for the new key
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await screen.findByText('ElevenLabs knows this key and lists 1 model for it. Checked just now, nothing paid.');
    // Then the key is changed from another tab: the next read has another key, which is not ours
    providers = [soniox(), { ...eleven(), apiKeyLast4: 'zz99' }];
    const again = reads();
    await rename('ElevenLabs main');
    await waitFor(() => expect(reads()).toBeGreaterThan(again));
    await waitFor(() => expect(screen.queryAllByRole('checkbox')).toHaveLength(0));
  });

  it('keeps the rows when the company has no list or it can\u2019t be read', async () => {
    fireEvent.click(await open('v-eleven'));
    expect(await screen.findByText('ElevenLabs knows this key. Checked just now, nothing paid.')).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(listedRows()).toHaveLength(2);
  });
});
