/** Only structured signals belong on a locked screen. No title, instruction, result, name or label is interpolated. */
export type JobState = 'working' | 'needsYou' | 'done';
export interface JobUpdate {
  id: string;
  brickId: string;
  chatRoomId?: string;
  sequence: number;
  state: JobState;
  steps?: { done: number; total: number };
  files?: boolean;
  goal?: boolean;
}

export function jobMessage(update: JobUpdate, language: unknown, previews: boolean) {
  const ar = typeof language === 'string' && /^ar(?:-|$)/i.test(language);
  const { id, sequence, state, brickId, chatRoomId, steps } = update;
  const number = (n: number) => n.toLocaleString(ar ? 'ar-EG' : 'en');
  let body: string;
  if (state === 'done') {
    body = ar ? 'تمّ.' : 'Done.';
  } else if (state === 'needsYou') {
    if (previews && update.goal) body = ar ? 'أحتاج إلى مساعدتك في هدفك.' : 'I need your help with your goal.';
    else if (previews && update.files) body = ar ? 'أحتاج إلى مساعدتك في ملف واحد.' : 'I need your help with one file.';
    else body = ar ? 'أحتاج إلى مساعدتك.' : 'I need your help.';
  } else {
    if (previews && update.files) body = ar ? 'أراجع ملفاتك.' : 'Checking your files.';
    else body = ar ? 'أعمل على مهمتك.' : 'Working on your task.';
    if (previews && steps && Number.isSafeInteger(steps.total) && Number.isSafeInteger(steps.done)
      && steps.total > 0 && steps.done >= 0 && steps.done <= steps.total) {
      body += ar
        ? ` أنجزت ${number(steps.done)} من ${number(steps.total)}.`
        : ` ${number(steps.done)} of ${number(steps.total)} done.`;
    }
  }
  return {
    title: ar ? 'بريك' : 'Brick',
    body,
    tag: `job:${id}`,
    // A worker from before job pushes treats a top-level room as a chat and discards our tag.
    job: { sequence, state, brickId, ...(chatRoomId ? { chatRoomId } : {}) },
  };
}

/** Apple push endpoints also cover an iPad identifying as a desktop Mac. Prefer missing progress to a noisy push. */
export function receivesState(state: JobState, device: { endpoint: string; label: string }): boolean {
  if (state !== 'working') return true;
  // https://github.com/BAWES-Universe/workadventure-universe-admin/blob/6467cd15/lib/push-devices.ts#L24-L29
  // Unknown or unparseable platforms are treated like iPhone. Orbit's device labels use these exact suffixes.
  // https://github.com/BAWES-Universe/workadventure-universe/blob/ef18ab67/play/src/front/Notification/Push/PushDevice.ts#L64-L81
  if (!/ on (Android|Mac|Linux|Windows)$/.test(device.label)) return false;
  try {
    return !/(?:^|\.)push\.apple\.com$/i.test(new URL(device.endpoint).hostname);
  } catch {
    return false;
  }
}
