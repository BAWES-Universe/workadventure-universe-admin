import { register } from '@/instrumentation';

jest.mock('@sentry/nextjs', () => ({ captureRequestError: jest.fn() }));
jest.mock('@/sentry.server.config', () => ({}));
jest.mock('@/lib/funding/instant-funds', () => ({ wireInstantFunds: jest.fn() }));
jest.mock('@/lib/provider-apps/connect-kind', () => ({ freezeConnectKinds: jest.fn(async () => {}) }));
jest.mock('@/lib/workbench/timer', () => ({ startCodeJobSweep: jest.fn() }));
jest.mock('@/lib/discover-sweep', () => ({ startDiscoverSweep: jest.fn() }));
// register() also starts these long-lived workers. Keep them in the same test boundary as the other sweeps.
jest.mock('@/lib/discover-case-alerts', () => ({ startDiscoverCaseAlerts: jest.fn() }));
jest.mock('@/lib/library-sweep', () => ({ startLibrarySweep: jest.fn() }));
jest.mock('@/lib/forget-notes-sweep', () => ({ startForgetNotesSweep: jest.fn() }));

it('logs one missing-key notice at startup, never the key', async () => {
  const env = process.env;
  const output = jest.spyOn(console, 'info').mockImplementation(() => {});
  try {
    process.env = { ...env, NEXT_RUNTIME: 'nodejs', POSTHOG_API_KEY: 'made-up-key' };
    await register();
    expect(output).not.toHaveBeenCalled();
    delete process.env.POSTHOG_API_KEY;
    await register();
    await register();
    expect(output).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith(expect.stringContaining('POSTHOG_API_KEY is missing'));
  } finally {
    output.mockRestore();
    process.env = env;
  }
});

it('warns at startup when the chat-link proof secret is missing or short, never printing it, and stays quiet when it is set', async () => {
  const env = process.env;
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    process.env = { ...env, NEXT_RUNTIME: 'nodejs', POSTHOG_API_KEY: 'made-up-key', CHAT_LINK_PROOF_SECRET: 'x'.repeat(40) };
    await register();
    expect(warn).not.toHaveBeenCalled();
    delete process.env.CHAT_LINK_PROOF_SECRET;
    await register();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('proof_secret_missing'));
    process.env.CHAT_LINK_PROOF_SECRET = 'short-secret-value';
    await register();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('proof_secret_too_short'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('short-secret-value');
  } finally {
    warn.mockRestore();
    process.env = env;
  }
});
