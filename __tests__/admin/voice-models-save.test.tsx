/** @jest-environment jsdom */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * The models sheet of a voice key, from the tap to what the company's list does afterwards: what Save sends goes through the real
 * change (lib/voice-keys.ts) and the real discovery (lib/voice-discovery.ts). The database is a stand-in holding one key, and the
 * company is one too.
 */

const fetchMock = jest.fn();
// The real client doesn't load in a browser-like environment, and the database here is the stand-in below
jest.mock('@prisma/client', () => ({ Prisma: { DbNull: null } }));
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));
jest.mock('@/lib/encryption', () => ({ decryptApiKey: (value: string) => value, encryptApiKey: (value: string) => value }));
jest.mock('@/lib/voice-key-check', () => ({ listCompanyModels: jest.fn(), loadVoiceKeyLists: jest.fn() }));
jest.mock('@/lib/voice-limits', () => ({ getVoiceLimits: jest.fn(async () => ({ limits: { turnSeconds: 180, replyCharacters: 600, replySeconds: 60, listenMinutesPerDay: 60 } })) }));
jest.mock('@/lib/db', () => {
  const store: { row: Record<string, unknown> & { lends: { id: string; models: string[] }[] } } = { row: { lends: [] } };
  const $queryRaw = jest.fn(async () => []);
  const voiceProvider = {
    findFirst: jest.fn(async () => store.row),
    findUnique: jest.fn(async () => store.row),
    update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(store.row, data)),
  };
  const voiceKeyLend = {
    findMany: jest.fn(async () => store.row.lends),
    delete: jest.fn(async ({ where }: { where: { id: string } }) => (store.row.lends = store.row.lends.filter((lend) => lend.id !== where.id))),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: { models: string[] } }) => Object.assign(store.row.lends.find((lend) => lend.id === where.id)!, data)),
  };
  const client = { $queryRaw, voiceProvider, voiceKeyLend, voiceKeyUsage: { findMany: async () => [] }, bot: { findMany: async () => [] } };
  return { store, prisma: { ...client, $transaction: async (run: (tx: unknown) => unknown) => run(client) } };
});

import { VoiceModelsSheet } from '@/app/admin/you/ai-keys/voice-models-sheet';
import { discoverVoiceModels, forgetDiscovery } from '@/lib/voice-discovery';
import { listCompanyModels } from '@/lib/voice-key-check';
import { updateVoiceKey, updateVoiceKeySchema, type VoiceKeySummary } from '@/lib/voice-keys';

const { store } = jest.requireMock('@/lib/db') as { store: { row: Record<string, unknown> & { models: { id: string; kind: string }[]; lends: { id: string; models: string[] }[] } } };
const list = listCompanyModels as jest.Mock;

const models = [
  { id: 'scribe_v1', label: 'Scribe v1', kind: 'recognition' as const },
  { id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5', kind: 'speech' as const },
  { id: 'eleven_v3', label: 'Eleven v3', kind: 'speech' as const },
];
const added = { id: 'eleven_v4', label: 'Eleven v4', kind: 'speech' as const };
const ids = () => store.row.models.map((model) => model.id);
const companyLists = (all: { id: string; kind: string }[]) => list.mockImplementation(async (_company: unknown, _key: unknown, job: string) => all.filter((model) => model.kind === job));
const discover = async () => {
  forgetDiscovery();
  await discoverVoiceModels([store.row as never]);
};

beforeEach(() => {
  store.row = {
    id: 'vk-1',
    ownerId: 'sara',
    adapter: 'elevenlabs',
    name: 'My ElevenLabs',
    enabled: true,
    recognition: true,
    speech: true,
    endpoint: null,
    apiKeyEncrypted: 'sk-eleven',
    apiKeyLast4: 'even',
    models,
    hiddenModels: null,
    voiceLimits: null,
    createdAt: new Date('2026-10-30T10:00:00.000Z'),
    lends: [{ id: 'lend-1', models: ['speech:eleven_v3'], universe: { id: 'u-2', name: 'Plugn', ownerId: 'omar' } } as never],
  };
  companyLists(models);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
    const key = await updateVoiceKey('sara', 'vk-1', updateVoiceKeySchema.parse(JSON.parse(init.body)));
    return { ok: true, status: 200, json: async () => ({ key }) };
  });
});

/** The sheet as the page opens it: with the key as it is at that moment. */
function open() {
  const onSaved = jest.fn();
  const target = { id: 'vk-1', name: 'My ElevenLabs', models: [...models], lentTo: [] } as unknown as VoiceKeySummary;
  render(<VoiceModelsSheet target={target} onClose={() => undefined} onSaved={onSaved} />);
  const sheet = screen.getByRole('dialog');
  return {
    untickAndSave: async (name: RegExp) => {
      fireEvent.click(within(sheet).getByRole('checkbox', { name }));
      fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
    },
  };
}

it('keeps an unticked model off when the company’s list is read again, so the lend it pulled stays right', async () => {
  await open().untickAndSave(/Eleven v3/);
  expect(store.row.lends).toEqual([]);
  await discover();
  expect(ids()).toEqual(['scribe_v1', 'eleven_flash_v2_5']);
});

it('keeps a model the company’s list added while the sheet was open', async () => {
  const sheet = open();
  companyLists([...models, added]);
  await discover();
  expect(ids()).toContain('eleven_v4');
  await sheet.untickAndSave(/Eleven v3/);
  expect(ids()).toEqual(['scribe_v1', 'eleven_flash_v2_5', 'eleven_v4']);
  await discover();
  expect(ids()).toEqual(['scribe_v1', 'eleven_flash_v2_5', 'eleven_v4']);
});
