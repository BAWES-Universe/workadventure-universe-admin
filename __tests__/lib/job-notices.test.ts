import { jobMessage, receivesState, type JobUpdate } from '@/lib/job-notices/message';
import { DEFAULT_PUSH_SETTINGS, applyPushSettingsChange, readStoredPushSettings } from '@/lib/push-settings';
import { inQuietHours, wantsPush } from '@/lib/push';

jest.mock('@/lib/db', () => ({ prisma: {} }));

const progress = {
  id: 'job-id', sequence: 1, state: 'working', brickId: 'brick-id', chatRoomId: '!chat:example.test',
  files: true, steps: { done: 4, total: 10 },
} satisfies JobUpdate;

describe('long jobs on the lock screen', () => {
  it('renders only controlled copy, even when given a title containing a file name', () => {
    const input = { ...progress, title: 'report-7.pdf', name: 'Cobalt', stepLabel: 'sales-2.zip', result: 'new.xlsx' };
    expect(jobMessage(input, 'en', true)).toEqual({
      title: 'Brick', body: 'Checking your files. 4 of 10 done.', tag: 'job:job-id',
      job: { sequence: 1, state: 'working', brickId: 'brick-id', chatRoomId: '!chat:example.test' },
    });
    expect(jobMessage({ ...input, state: 'needsYou' }, 'fr', true).body).toBe('I need your help with one file.');
    expect(jobMessage({ ...input, state: 'done' }, 'en', true).body).toBe('Done.');
    expect(jobMessage({ ...input, files: false, steps: { done: 4, total: 2 } }, null, true).body).toBe('Working on your task.');
  });

  it('localizes each state and respects previews', () => {
    expect(jobMessage(progress, 'ar-SA', true)).toMatchObject({ title: 'بريك', body: 'أراجع ملفاتك. أنجزت ٤ من ١٠.' });
    expect(jobMessage({ ...progress, state: 'needsYou' }, 'ar', true).body).toBe('أحتاج إلى مساعدتك في ملف واحد.');
    expect(jobMessage({ ...progress, state: 'done' }, 'ar', true).body).toBe('تمّ.');
    expect(jobMessage(progress, 'ar', false).body).toBe('أعمل على مهمتك.');
    expect(jobMessage({ ...progress, state: 'needsYou' }, 'en', false).body).toBe('I need your help.');
  });

  it('blocks progress for Apple delivery, iPhone, iPad and unrecognized platforms only', () => {
    const devices = [
      { label: 'Safari on Mac', endpoint: 'https://web.push.apple.com/test' },
      { label: 'Universe app on iPad', endpoint: 'https://fcm.googleapis.com/test' },
      { label: 'Universe app on iPhone', endpoint: 'https://fcm.googleapis.com/test' },
      { label: 'Browser on this device', endpoint: 'https://fcm.googleapis.com/test' },
      { label: 'Chrome on Android', endpoint: 'https://fcm.googleapis.com/test' },
    ];
    expect(devices.map(device => receivesState('working', device))).toEqual([false, false, false, false, true]);
    expect(devices.every(device => receivesState('needsYou', device) && receivesState('done', device))).toBe(true);
  });

  it('defaults on for old settings, accepts a boolean, rejects bad values and honors overnight quiet hours', () => {
    expect(readStoredPushSettings({ friendLive: true }).longJobs).toBe(true);
    expect(applyPushSettingsChange(DEFAULT_PUSH_SETTINGS, { longJobs: false })?.longJobs).toBe(false);
    expect(applyPushSettingsChange(DEFAULT_PUSH_SETTINGS, { longJobs: 'false' })).toBeNull();
    const night = { start: '23:00', end: '07:00', timeZone: 'UTC' };
    const midnight = new Date('2026-12-28T00:00:00Z');
    expect(inQuietHours(night, midnight)).toBe(true);
    expect(wantsPush({ ...DEFAULT_PUSH_SETTINGS, quietHours: night }, 'longJobs', midnight)).toBe(false);
  });
});
