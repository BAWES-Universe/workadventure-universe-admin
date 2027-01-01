import { localDay, validZone } from '@/lib/daily-publishing/record';
import { currentWeek, progress } from '@/lib/daily-publishing/progress';

it('defines civil days at success, even across a DST change', () => {
  expect(validZone('Asia/Kuwait')).toBe(true);
  expect(validZone('invalid')).toBe(false);
  expect(localDay(new Date('2026-03-08T04:59Z'), 'America/New_York')).toBe('2026-03-07');
  expect(localDay(new Date('2026-03-09T03:59Z'), 'America/New_York')).toBe('2026-03-08');
  expect(currentWeek('2027-01-01')).toEqual([
    '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03',
  ]);
});

it('credits distinct days only, freezes protect a gap without earning a day', () => {
  const days = ['2026-12-14', '2026-12-14', '2026-12-16'];
  // Deliberately arbitrary test inputs, never product defaults.
  const settings = { pointsPerDay: 13, streakFreezes: 1 };
  expect(progress(days, '2026-12-17', {})).toEqual({ streak: 1, points: null });
  expect(progress(days, '2026-12-17', settings)).toEqual({ streak: 2, points: 2 * settings.pointsPerDay });
  expect(progress(days, '2026-12-18', settings)).toEqual({ streak: 0, points: 2 * settings.pointsPerDay });
});
