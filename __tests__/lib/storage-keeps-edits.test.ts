/**
 * @jest-environment node
 */
import { storageKeepsEdits } from '@/lib/map-storage';

const answers = (withoutKey: number, wrongKey: number) => {
  global.fetch = jest.fn(async (_url: string, init?: { headers?: unknown }) => ({ status: init?.headers ? wrongKey : withoutKey })) as unknown as typeof fetch;
};

it('is true only for a storage that turns a wrong key away from a room-file check', async () => {
  answers(404, 401);
  expect(await storageKeepsEdits('https://storage.example.com/map-storage/')).toBe(true);
  expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe('https://storage.example.com/map-storage/orbit/nothing-here.wam?_wamCheck=1');
  // The storage before it reads the address like any other, key or no key.
  answers(404, 404);
  expect(await storageKeepsEdits('https://storage.example.com')).toBe(false);
  // A door in front of the storage that turns everyone away says nothing about what is behind it.
  answers(401, 401);
  expect(await storageKeepsEdits('https://storage.example.com')).toBe(false);
  global.fetch = jest.fn(async () => Promise.reject(new Error('down'))) as unknown as typeof fetch;
  expect(await storageKeepsEdits('https://storage.example.com')).toBe(false);
});
