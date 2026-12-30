import { seenText } from '@/app/admin/devices/seen';

/** Beyond a week Orbit keeps only the day, as midnight UTC: the words must name that day wherever they are read. */
it('names the day that was kept, also west of Greenwich', () => {
  const said = jest.spyOn(Date.prototype, 'toLocaleDateString');
  const text = seenText(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-20T00:00:00Z'));
  expect(said).toHaveBeenCalledWith([], expect.objectContaining({ timeZone: 'UTC' }));
  expect(text).toContain('2026');
  said.mockRestore();
});
