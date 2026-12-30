/**
 * What Orbit writes for the Home page on a Brick's computer: the status it makes from a job, the command that writes it (run for real in a shell, as the
 * computer's own user), and the rules for when it is written (only a machine that is awake, a job's step at most once in ten seconds, never an older state over a newer one).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('@/lib/db', () => ({
  prisma: {
    brickComputer: { findUnique: jest.fn() },
    bot: { findUnique: jest.fn() },
    computerJob: { findFirst: jest.fn(), findUnique: jest.fn() },
  },
}));
jest.mock('@/lib/computer-provider', () => ({ getComputerProvider: () => ({ kind: 'real', exec: (...args: unknown[]) => (jest.requireMock('@/lib/computer-provider') as { exec: (...a: unknown[]) => unknown }).exec(...args) }), exec: jest.fn() }));

import { prisma } from '@/lib/db';
import { QUIET_WRITE_MS, holdScreenWrites, readBesideJob, untilLooked, untilScreenWritten, homeStatusFile, homeStatusOf, homeWriteCommand, resetScreenHomeForTests, showAfterHandsChanged, showJobOnScreen, showOnScreen, type HomeJob } from '@/lib/computer-screen-home';

const job = (over: Partial<HomeJob> = {}): HomeJob => ({ title: 'Blender live view', status: 'running', stepDone: 2, stepTotal: 6, stepLabel: 'Installing Blender 4.5', waitingFor: null, startedAt: new Date('2026-12-05T10:00:00Z'), ...over });
const mockDb = prisma as unknown as { brickComputer: { findUnique: jest.Mock }; bot: { findUnique: jest.Mock }; computerJob: { findFirst: jest.Mock; findUnique: jest.Mock } };
const mockExec = (jest.requireMock('@/lib/computer-provider') as { exec: jest.Mock }).exec;
const NOW = new Date('2026-12-05T10:02:11Z');

describe('the status the Home page shows', () => {
  it('says Working with the job, its clock and the step it is on', () => {
    const status = homeStatusOf({ name: 'Research Brick', holding: job(), last: null, now: NOW });
    expect(status).toMatchObject({ state: 'working', name: 'Research Brick', title: 'Blender live view', step: 'Installing Blender 4.5 · step 2 of 6', since: Date.parse('2026-12-05T10:00:00Z') / 1000, at: NOW.getTime() / 1000 });
    expect(status.spec).toEqual({ cpu: 2, memoryGb: 4, diskGb: 4 });
  });

  it('says what a waiting job waits for, with no clock', () => {
    for (const [waitingFor, words] of [['signin', 'Waiting for you to sign in'], ['details', 'Waiting for your details'], ['pay', 'Waiting for you to pay'], ['submit', 'Waiting for you to submit'], ['upload', 'Waiting for your upload'], ['answer', 'Waiting for your answer'], [null, 'Waiting for you']] as const) {
      const status = homeStatusOf({ name: 'Brick', holding: job({ status: 'waiting', waitingFor }), last: null, now: NOW });
      expect(status).toMatchObject({ state: 'waiting', step: words, since: null, title: 'Blender live view' });
    }
  });

  it('shows only the step the bar would show: a step with a secret in it is replaced, and a step that was not named shows nothing', () => {
    const secret = homeStatusOf({ name: 'Brick', holding: job({ stepLabel: 'curl -H "Authorization: Bearer abc123def456ghi789" https://x.test' }), last: null, now: NOW });
    expect(secret.step).toBe('Working on it · step 2 of 6');
    expect(JSON.stringify(secret)).not.toMatch(/Bearer|abc123/);
    expect(homeStatusOf({ name: 'Brick', holding: job({ stepLabel: null }), last: null, now: NOW }).step).toBeNull();
    expect(homeStatusOf({ name: 'Brick', holding: job({ stepLabel: 'Typing', stepTotal: null, stepDone: 0 }), last: null, now: NOW }).step).toBe('Typing');
  });

  it('says Done after a job that finished well, and Ready after any other ending or none', () => {
    expect(homeStatusOf({ name: 'Brick', holding: null, last: job({ status: 'done' }), now: NOW })).toMatchObject({ state: 'done', title: 'Blender live view', step: null, since: null });
    for (const status of ['failed', 'stopped']) expect(homeStatusOf({ name: 'Brick', holding: null, last: job({ status }), now: NOW })).toMatchObject({ state: 'ready', title: null });
    expect(homeStatusOf({ name: null, holding: null, last: null, now: NOW })).toMatchObject({ state: 'ready', name: null, title: null });
  });

  it('is in Arabic when the owner plays in Arabic: the page is told, and what Orbit itself writes is Arabic', () => {
    for (const language of ['ar-SA', 'ar']) {
      expect(homeStatusOf({ name: 'Brick', holding: job(), last: null, now: NOW, language })).toMatchObject({ lang: 'ar', step: 'Installing Blender 4.5 · الخطوة 2 من 6' });
      expect(homeStatusOf({ name: 'Brick', holding: job({ status: 'waiting', waitingFor: 'signin' }), last: null, now: NOW, language })).toMatchObject({ lang: 'ar', step: 'بانتظار أن تسجّل الدخول' });
      expect(homeStatusOf({ name: 'Brick', holding: job({ status: 'waiting', waitingFor: null }), last: null, now: NOW, language })).toMatchObject({ step: 'بانتظارك' });
      expect(homeStatusOf({ name: 'Brick', holding: null, last: null, now: NOW, language })).toMatchObject({ lang: 'ar', state: 'ready' });
    }
    for (const language of ['en-US', 'fr-FR', 'arn', undefined, null, 3]) {
      const status = homeStatusOf({ name: 'Brick', holding: job(), last: null, now: NOW, language });
      expect(status).not.toHaveProperty('lang');
      expect(status.step).toBe('Installing Blender 4.5 · step 2 of 6');
    }
  });

  it('keeps every text short, on one line, and free of control characters', () => {
    const status = homeStatusOf({ name: 'N'.repeat(300), holding: job({ title: `Line one\nline two\u2028${'t'.repeat(400)}` }), last: null, now: NOW });
    expect(Array.from(status.name!).length).toBeLessThanOrEqual(40);
    expect(Array.from(status.title!).length).toBeLessThanOrEqual(120);
    expect(status.title).not.toMatch(/[\u0000-\u001f\u2028\u2029]/);
  });

  it('writes a file that can never close the page’s script, whatever the words', () => {
    const text = homeStatusFile(homeStatusOf({ name: 'Brick', holding: job({ title: '</script><script>alert(1)</script>\u2028\u2029' }), last: null, now: NOW }));
    expect(text.startsWith('window.UNIVERSE_NOW = {')).toBe(true);
    expect(text).not.toContain('</script');
    expect(text).not.toMatch(/[\u2028\u2029]/);
    // It still reads back to the same words
    const value = new Function(`var window = {}; ${text}; return window.UNIVERSE_NOW;`)();
    expect(value.title).toContain('</script><script>alert(1)</script>');
  });
});

describe('the command that writes it on the machine', () => {
  const run = (command: string, home: string) => spawnSync('sh', ['-c', command], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'universe-screen-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('writes the file under the computer’s own home folder, in one step, and the page’s status reads back whatever quotes and markup the words hold', () => {
    const status = homeStatusOf({ name: `Bri'ck "$HOME" \`x\``, holding: job({ title: `it's "a" $(touch ${join(home, 'owned')}) <b>x</b>`, stepLabel: "O'Neil's \\ step" }), last: null, now: NOW });
    const done = run(homeWriteCommand(status), home);
    expect(done.status).toBe(0);
    const file = join(home, '.universe', 'screen', 'now.js');
    expect(readFileSync(file, 'utf8')).toBe(homeStatusFile(status));
    // Nothing the words held was run, and no half-written file is left beside it
    expect(existsSync(join(home, 'owned'))).toBe(false);
    expect(existsSync(`${file}.new`)).toBe(false);
  });

  it('gives a computer with no font for Arabic the English page, and one that has the font the Arabic page', () => {
    const facts = { name: 'Brick', holding: job({ status: 'waiting', waitingFor: 'signin' }), last: null, now: NOW };
    const arabic = homeStatusOf({ ...facts, language: 'ar-SA' });
    const english = homeStatusOf(facts);
    const file = join(home, '.universe', 'screen', 'now.js');
    expect(run(homeWriteCommand(arabic, english, 'false'), home).status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(homeStatusFile(english));
    expect(readFileSync(file, 'utf8')).toContain('Waiting for you to sign in');
    expect(run(homeWriteCommand(arabic, english, 'true'), home).status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(homeStatusFile(arabic));
    // The check the computer runs looks for a font file or asks fontconfig; an English page has nothing to check
    expect(homeWriteCommand(arabic, english)).toContain('fc-list :lang=ar');
    expect(homeWriteCommand(english)).not.toContain('fc-list');
    expect(run(homeWriteCommand(arabic, english), home).status).toBe(0);
  });

  it('replaces the file each time it is written', () => {
    run(homeWriteCommand(homeStatusOf({ name: 'Brick', holding: job(), last: null, now: NOW })), home);
    run(homeWriteCommand(homeStatusOf({ name: 'Brick', holding: null, last: job({ status: 'done' }), now: NOW })), home);
    expect(readFileSync(join(home, '.universe', 'screen', 'now.js'), 'utf8')).toContain('"state":"done"');
  });
});

describe('when it is written', () => {
  const row = { machine: 'working', provider: 'real', providerRef: 'ref-1', controlState: 'agent' };
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    resetScreenHomeForTests();
    jest.clearAllMocks();
    mockDb.brickComputer.findUnique.mockResolvedValue(row);
    mockDb.bot.findUnique.mockResolvedValue({ name: 'Research Brick' });
    mockDb.computerJob.findFirst.mockResolvedValue(job());
    mockExec.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', truncated: false });
  });
  afterEach(() => {
    resetScreenHomeForTests();
    jest.useRealTimers();
  });

  it('writes to the machine the job holds, as its own user (no root asked)', async () => {
    expect(await showOnScreen('bot-1')).toBe(true);
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockExec.mock.calls[0][0]).toBe('ref-1');
    expect(mockExec.mock.calls[0][1]).toContain('now.js');
    expect(mockExec.mock.calls[0][2]).not.toHaveProperty('user');
  });

  it('writes it in the owner’s saved language', async () => {
    mockDb.bot.findUnique.mockResolvedValue({ name: 'Research Brick', owner: { preferences: [{ value: 'ar-SA' }] } });
    expect(await showOnScreen('bot-1')).toBe(true);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[0][1])![1], 'base64').toString()).toContain('"lang":"ar"');
  });

  it('leaves a machine that is not awake alone (a command would wake it), and one this server does not hold', async () => {
    for (const other of [{ ...row, machine: 'resting' }, { ...row, machine: 'cold' }, { ...row, providerRef: null }, { ...row, provider: 'fake' }, null]) {
      mockDb.brickComputer.findUnique.mockResolvedValue(other);
      resetScreenHomeForTests();
      expect(await showOnScreen('bot-1')).toBe(false);
    }
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('writes nothing when no job holds the machine, except for the clean-up that closes the last one', async () => {
    mockDb.computerJob.findFirst.mockResolvedValueOnce(null);
    expect(await showOnScreen('bot-1')).toBe(false);
    expect(mockExec).not.toHaveBeenCalled();
    resetScreenHomeForTests();
    mockDb.computerJob.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(job({ status: 'done', endedAt: new Date() } as Partial<HomeJob>));
    expect(await showOnScreen('bot-1', { final: true })).toBe(true);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[0][1])![1], 'base64').toString()).toContain('"state":"done"');
  });

  it('says so in the log and writes nothing more when the machine refuses, and never throws', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockExec.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'no', truncated: false });
    expect(await showOnScreen('bot-1')).toBe(false);
    mockExec.mockRejectedValueOnce(new Error('machine did not answer'));
    resetScreenHomeForTests();
    expect(await showOnScreen('bot-1')).toBe(false);
    mockDb.brickComputer.findUnique.mockRejectedValueOnce(new Error('database down'));
    resetScreenHomeForTests();
    expect(await showOnScreen('bot-1')).toBe(false);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('writes a step at most once in ten seconds, the latest last', async () => {
    expect(await showOnScreen('bot-1', { quiet: true })).toBe(true);
    // Three more steps in the next seconds: none is written yet, and one write is kept for when the time has passed
    for (let i = 0; i < 3; i++) {
      jest.advanceTimersByTime(1_000);
      expect(await showOnScreen('bot-1', { quiet: true })).toBe(false);
    }
    expect(mockExec).toHaveBeenCalledTimes(1);
    mockDb.computerJob.findFirst.mockResolvedValue(job({ stepLabel: 'The latest step' }));
    await jest.advanceTimersByTimeAsync(QUIET_WRITE_MS);
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[1][1])![1], 'base64').toString()).toContain('The latest step');
  });

  it('writes a change of state at once, even in the ten seconds after a step', async () => {
    await showOnScreen('bot-1', { quiet: true });
    mockDb.computerJob.findFirst.mockResolvedValue(job({ status: 'waiting', waitingFor: 'signin' }));
    expect(await showOnScreen('bot-1')).toBe(true);
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('never lets an older state land over a newer one: an ask that comes while a write runs is answered by one more write after it', async () => {
    let release: () => void = () => undefined;
    mockExec.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ exitCode: 0, stdout: '', stderr: '', truncated: false }); }));
    const first = showOnScreen('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(await showOnScreen('bot-1')).toBe(false);
    expect(await showOnScreen('bot-1')).toBe(false);
    expect(mockExec).toHaveBeenCalledTimes(1);
    release();
    await first;
    // Two asks came meanwhile and one write follows, from what is true then
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('makes a final write itself when it comes while another write runs: it waits for that one and is not left to a re-run that would find the machine resting', async () => {
    let release: () => void = () => undefined;
    mockExec.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ exitCode: 0, stdout: '', stderr: '', truncated: false }); }));
    const first = showOnScreen('bot-1', { quiet: true });
    await jest.advanceTimersByTimeAsync(0);
    mockDb.computerJob.findFirst.mockReset();
    mockDb.computerJob.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(job({ status: 'done' }));
    let finalDone: boolean | null = null;
    const final = showOnScreen('bot-1', { final: true }).then((wrote) => { finalDone = wrote; });
    await jest.advanceTimersByTimeAsync(100);
    // Still waiting: the caller has not been told it is done (it would go on to rest the machine)
    expect(finalDone).toBeNull();
    // The machine rests the moment the final write has been made: the first write's re-run must not be what carries it
    release();
    await first;
    await final;
    expect(finalDone).toBe(true);
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[1][1])![1], 'base64').toString()).toContain('"state":"done"');
  });

  it('still writes the ask that came while a write failed: a failure of one try does not drop the one queued behind it', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail: (error: Error) => void = () => undefined;
    mockExec.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const first = showOnScreen('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    // Waiting for the person comes meanwhile
    expect(await showOnScreen('bot-1')).toBe(false);
    fail(new Error('machine did not answer'));
    // The first try is lost; the queued one is written, and the answer says so
    expect(await first).toBe(true);
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('starts no command when a fence took the hold while the rows were being read', async () => {
    let free: () => void = () => undefined;
    // The job row is slow: the fence takes the hold while it is read
    mockDb.computerJob.findFirst.mockImplementationOnce(async () => {
      free = holdScreenWrites('bot-1');
      return job();
    });
    expect(await showOnScreen('bot-1')).toBe(false);
    expect(mockExec).not.toHaveBeenCalled();
    free();
    expect(await showOnScreen('bot-1')).toBe(true);
  });

  it('writes nothing while the machine is changing hands (the take over and the hand back run the fence, which would stop or count a command of ours)', async () => {
    for (const controlState of ['fencing', 'returning']) {
      mockDb.brickComputer.findUnique.mockResolvedValue({ ...row, controlState });
      resetScreenHomeForTests();
      expect(await showOnScreen('bot-1')).toBe(false);
    }
    expect(mockExec).not.toHaveBeenCalled();
    // The person's own time on the screen is not a fence: Home may still be written
    mockDb.brickComputer.findUnique.mockResolvedValue({ ...row, controlState: 'human_ready' });
    resetScreenHomeForTests();
    expect(await showOnScreen('bot-1')).toBe(true);
  });

  it('writes nothing while a fence is held in this process, and a write that is running is waited for before the fence starts', async () => {
    let release: () => void = () => undefined;
    mockExec.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ exitCode: 0, stdout: '', stderr: '', truncated: false }); }));
    const running = showOnScreen('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    const free = holdScreenWrites('bot-1');
    let waited = false;
    const wait = untilScreenWritten('bot-1').then(() => { waited = true; });
    await jest.advanceTimersByTimeAsync(100);
    expect(waited).toBe(false);
    release();
    await running;
    await wait;
    expect(waited).toBe(true);
    // Held: a new ask, a step and a final write all do nothing; and no step is kept waiting for later
    expect(await showOnScreen('bot-1')).toBe(false);
    expect(await showOnScreen('bot-1', { final: true })).toBe(false);
    expect(await showOnScreen('bot-1', { quiet: true })).toBe(false);
    await jest.advanceTimersByTimeAsync(QUIET_WRITE_MS * 2);
    expect(mockExec).toHaveBeenCalledTimes(1);
    free();
    free();
    expect(await showOnScreen('bot-1')).toBe(true);
  });

  it('a final write comes before ordinary replays: two healthy writes do not use up its waiting, and its own write is made', async () => {
    const releases: Array<() => void> = [];
    mockExec.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve({ exitCode: 0, stdout: '', stderr: '', truncated: false })); }));
    const first = showOnScreen('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    // Ordinary asks come while it runs: each would be replayed after the write that runs
    void showOnScreen('bot-1');
    mockDb.computerJob.findFirst.mockReset();
    mockDb.computerJob.findFirst.mockResolvedValueOnce(null).mockResolvedValue(job({ status: 'done' }));
    let finalWrote: boolean | null = null;
    const final = showOnScreen('bot-1', { final: true }).then((wrote) => { finalWrote = wrote; });
    await jest.advanceTimersByTimeAsync(10);
    releases[0]();
    await jest.advanceTimersByTimeAsync(10);
    // The final write is the next command, not the ordinary replay
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[1][1])![1], 'base64').toString()).toContain('"state":"done"');
    // Another ordinary ask while the final one runs is queued behind it
    void showOnScreen('bot-1');
    releases[1]();
    await jest.advanceTimersByTimeAsync(10);
    // The queued asks are answered by one more write after the final one
    expect(mockExec).toHaveBeenCalledTimes(3);
    releases[2]();
    await jest.advanceTimersByTimeAsync(10);
    await Promise.all([first, final]);
    expect(finalWrote).toBe(true);
  });

  it('keeps a final write that a fence turned away and makes it once the hands have changed', async () => {
    const free = holdScreenWrites('bot-1');
    mockDb.computerJob.findFirst.mockReset();
    mockDb.computerJob.findFirst.mockResolvedValueOnce(null).mockResolvedValue(job({ status: 'done' }));
    expect(await showOnScreen('bot-1', { final: true })).toBe(false);
    free();
    expect(mockExec).not.toHaveBeenCalled();
    // The take over has reached the person (or control went back): the final write is made, as the final one, after the last job
    mockDb.brickComputer.findUnique.mockResolvedValue({ ...row, controlState: 'human_ready' });
    showAfterHandsChanged('bot-1');
    await jest.advanceTimersByTimeAsync(10);
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[0][1])![1], 'base64').toString()).toContain('"state":"done"');
  });

  it('keeps a final write that failed for the next change of hands even when a queued ask is replayed after it', async () => {
    mockDb.computerJob.findFirst.mockReset();
    // Nobody holds the machine; the last job is over (only a final write writes then)
    mockDb.computerJob.findFirst.mockImplementation(async (args: { where: { status?: unknown } }) => (args.where.status ? null : job({ status: 'done' })));
    let fail: (value: { exitCode: number; stdout: string; stderr: string; truncated: boolean }) => void = () => undefined;
    mockExec.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve; }));
    const final = showOnScreen('bot-1', { final: true });
    await jest.advanceTimersByTimeAsync(0);
    // An ordinary ask comes while the final write runs: it is replayed after it
    void showOnScreen('bot-1');
    fail({ exitCode: 1, stdout: '', stderr: 'no', truncated: false });
    await jest.advanceTimersByTimeAsync(10);
    expect(await final).toBe(false);
    expect(mockExec).toHaveBeenCalledTimes(1);
    // The hands change: the final write that did not land is made now, as the final one
    showAfterHandsChanged('bot-1');
    await jest.advanceTimersByTimeAsync(10);
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[1][1])![1], 'base64').toString()).toContain('"state":"done"');
  });

  it('makes a final write again when the hands changed while it was reading (the change was announced before its refusal was recorded)', async () => {
    mockDb.computerJob.findFirst.mockReset();
    mockDb.computerJob.findFirst.mockImplementation(async (args: { where: { status?: unknown } }) => (args.where.status ? null : job({ status: 'done' })));
    // The first read of the computer's row is slow, and says the computer is still changing hands
    let answer: (value: unknown) => void = () => undefined;
    mockDb.brickComputer.findUnique.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const final = showOnScreen('bot-1', { final: true });
    await jest.advanceTimersByTimeAsync(0);
    // Control goes back to Brick's and Home is told, while that read is still out: nothing is kept yet, so this finds nothing to make
    showAfterHandsChanged('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    expect(mockExec).not.toHaveBeenCalled();
    answer({ ...row, controlState: 'returning' });
    await jest.advanceTimersByTimeAsync(20);
    await final;
    // The refusal is not left kept for a change that already happened: the final write is made now, with no job holding the computer
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[0][1])![1], 'base64').toString()).toContain('"state":"done"');
    // And nothing is left waiting for the next change
    mockExec.mockClear();
    showAfterHandsChanged('bot-1');
    await jest.advanceTimersByTimeAsync(20);
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('writes the status that changed while a fence held writes off, once the person has the computer', async () => {
    const free = holdScreenWrites('bot-1');
    mockDb.computerJob.findFirst.mockResolvedValue(job({ status: 'waiting', waitingFor: 'signin' }));
    expect(await showOnScreen('bot-1')).toBe(false);
    free();
    expect(mockExec).not.toHaveBeenCalled();
    mockDb.brickComputer.findUnique.mockResolvedValue({ ...row, controlState: 'human_ready' });
    showAfterHandsChanged('bot-1');
    await jest.advanceTimersByTimeAsync(10);
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(Buffer.from(/printf %s '([^']+)'/.exec(mockExec.mock.calls[0][1])![1], 'base64').toString()).toContain('Waiting for you to sign in');
    // Nothing waits in the wings for a later write when none was turned away
    showAfterHandsChanged('bot-2');
    await jest.advanceTimersByTimeAsync(10);
  });

  it('does not wait for a fence when no write is running, and gives up on a write that never ends', async () => {
    await untilScreenWritten('bot-1');
    mockExec.mockImplementationOnce(() => new Promise(() => undefined));
    void showOnScreen('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    let done = false;
    void untilScreenWritten('bot-1', 1_000).then(() => { done = true; });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(true);
  });

  it('tells a read that was waited for too long that it may not send anything any more', async () => {
    let allowed: (() => boolean) | undefined;
    void readBesideJob('bot-1', (stillOn) => {
      allowed = stillOn;
      return new Promise(() => undefined);
    });
    expect(allowed?.()).toBe(true);
    const waited = untilLooked('bot-1', 1_000);
    await jest.advanceTimersByTimeAsync(1_010);
    await waited;
    expect(allowed?.()).toBe(false);
  });

  it('has one limit for a read and a write that both never end', async () => {
    let done = false;
    await untilScreenWritten('bot-1');
    void readBesideJob('bot-1', () => new Promise(() => undefined));
    mockExec.mockImplementationOnce(() => new Promise(() => undefined));
    void showOnScreen('bot-1');
    await jest.advanceTimersByTimeAsync(0);
    void untilScreenWritten('bot-1', 1_000).then(() => { done = true; });
    await jest.advanceTimersByTimeAsync(1_010);
    expect(done).toBe(true);
  });

  it('finds the Brick of a job, and does nothing for a job that is gone', async () => {
    mockDb.computerJob.findUnique.mockResolvedValueOnce({ botId: 'bot-9' });
    expect(await showJobOnScreen('job-1')).toBe(true);
    expect(mockDb.brickComputer.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { botId: 'bot-9' } }));
    mockDb.computerJob.findUnique.mockResolvedValueOnce(null);
    expect(await showJobOnScreen('job-2')).toBe(false);
  });
});
