'use client';

import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { allowedFileValue, FILE_CEILINGS, FILE_DEFAULTS, FILE_KEYS, type FileLimit, type FileValues } from '@/lib/file-limit-values';

type Copy = [string, string];
type Explanation = keyof typeof why;
const why = {
  upload: ['Signed-in chat accepts files up to this size. Larger uploads also use more memory. A deployment may accept less.', 'هذا أقصى حجم تقبله محادثات المسجّلين. رفع الملفات الأكبر يستهلك ذاكرة أكثر، وقد يقبل الخادم حجمًا أصغر.'],
  broadcast: ['A broadcast buffers one audio file in memory and sends it to everyone in the audience.', 'يُحفظ ملف صوتي واحد في الذاكرة لإرساله إلى جميع مستمعي البث.'],
  group: ['Larger batches may lose earlier files when a message is retried.', 'قد تفقد الدفعات الأكبر الملفات الأولى عند إعادة المحاولة.'],
  forward: ['The encrypted message must fit in one delivery. More destinations also multiply uploads.', 'يجب أن تتّسع الرسالة المشفّرة لكل المرفقات. زيادة الوجهات تكرّر عمليات الرفع.'],
  preview: ['Large previews can exhaust phone memory. The overall preview limit and archive extraction checks still apply.', 'المعاينات الكبيرة قد تستنفد ذاكرة الهاتف. يبقى الحد العام للمعاينة وفحوص فك الضغط سارية.'],
  layout: ['More content can freeze the viewer while it lays out text and cells.', 'قد تتوقّف المعاينة أثناء ترتيب نصوص وخلايا أكثر.'],
  audio: ['Decoding a waveform needs extra memory. Playback is separate.', 'يحتاج رسم الموجة الصوتية إلى ذاكرة إضافية. التشغيل مستقل.'],
  read: ['The reader reserves memory for the file and its decoded contents.', 'يحجز القارئ ذاكرة للملف ولمحتواه بعد فتحه.'],
  write: ['Larger workbooks need more memory during creation. Service uploads also have a separate size limit.', 'إنشاء جداول أكبر يحتاج إلى ذاكرة أكثر. لرفع ملفات الخدمة حد مستقل أيضًا.'],
  guest: ['Guest chat verifies the upload and holds the files for one turn in memory.', 'تتحقّق محادثة الضيف من الرفع وتحتفظ بملفات الرسالة في الذاكرة.'],
  input: ['The computer checks the copy against its download budget.', 'يتحقّق الكمبيوتر من حجم النسخة ضمن حد التنزيل.'],
} satisfies Record<string, Copy>;
const labels: Record<FileLimit, [string, string, Explanation]> = {
  personFileMb: ['Person to person', 'من شخص إلى شخص', 'upload'],
  brickFileMb: ['To a Brick or bot', 'إلى بريك أو بوت', 'upload'],
  broadcastAudioMb: ['Broadcast audio', 'صوت البث', 'broadcast'],
  filesPerSend: ['Files per message', 'الملفات في الرسالة', 'group'],
  forwardChats: ['Chats per forward', 'المحادثات في كل إعادة توجيه', 'forward'],
  forwardNoteChars: ['Characters in a forwarding note', 'أحرف ملاحظة إعادة التوجيه', 'forward'],
  forwardFiles: ['Files per forward', 'الملفات في كل إعادة توجيه', 'forward'],
  htmlPageMb: ['HTML page', 'صفحة HTML', 'preview'],
  textPreviewMb: ['Text and code', 'النص والكود', 'preview'],
  previewMb: ['Overall preview', 'المعاينة العامة', 'preview'],
  codeChars: ['Highlighted characters', 'أحرف الكود الملوّنة', 'layout'],
  codeLines: ['Lines of code', 'أسطر الكود', 'layout'],
  tableRows: ['Rows in a table', 'صفوف الجدول', 'layout'],
  tableColumns: ['Columns in a table', 'أعمدة الجدول', 'layout'],
  wordMb: ['Document', 'المستند', 'preview'],
  sheetMb: ['Spreadsheet', 'جدول البيانات', 'preview'],
  cellChars: ['Characters per cell', 'الأحرف في الخلية', 'layout'],
  waveformMb: ['Audio waveform', 'الموجة الصوتية', 'audio'],
  brickReadMb: ['Read a file', 'قراءة ملف', 'read'],
  brickImageMb: ['Read an image', 'قراءة صورة', 'read'],
  brickMakeMb: ['Create a file', 'إنشاء ملف', 'write'],
  brickMakeCells: ['Cells per new workbook', 'الخلايا في المصنّف الجديد', 'write'],
  brickMakeTabs: ['Sheets per new workbook', 'الأوراق في المصنّف الجديد', 'write'],
  brickSendMb: ['Send a file', 'إرسال ملف', 'upload'],
  guestFileMb: ['Guest file', 'ملف الضيف', 'guest'],
  guestTurnMb: ['Total per guest message', 'إجمالي حجم رسالة الضيف', 'guest'],
  guestFiles: ['Files per guest message', 'الملفات في رسالة الضيف', 'guest'],
  computerInputMb: ['Copy to a computer', 'نسخ إلى الكمبيوتر', 'input'],
  brickSheetRows: ['Rows read', 'الصفوف المقروءة', 'read'],
  brickSheetColumns: ['Columns read', 'الأعمدة المقروءة', 'read'],
  brickSheetLinks: ['Links read', 'الروابط المقروءة', 'read'],
  brickSheetCellChars: ['Characters read per cell', 'الأحرف المقروءة في الخلية', 'read'],
  brickSheetTabs: ['Sheets scanned', 'الأوراق المفحوصة', 'read'],
};
const sections: { title: Copy; fields: FileLimit[] }[] = [
  { title: ['Sending', 'الإرسال'], fields: ['personFileMb', 'brickFileMb', 'filesPerSend', 'forwardChats', 'forwardFiles', 'forwardNoteChars', 'broadcastAudioMb'] },
  { title: ['Previews', 'المعاينات'], fields: ['htmlPageMb', 'textPreviewMb', 'previewMb', 'wordMb', 'sheetMb', 'waveformMb', 'codeChars', 'codeLines', 'tableRows', 'tableColumns', 'cellChars'] },
  { title: ['Bricks', 'البريكات'], fields: ['brickReadMb', 'brickImageMb', 'brickMakeMb', 'brickSendMb', 'computerInputMb', 'brickMakeCells', 'brickMakeTabs', 'brickSheetRows', 'brickSheetColumns', 'brickSheetLinks', 'brickSheetCellChars', 'brickSheetTabs'] },
  { title: ['Guests', 'الضيوف'], fields: ['guestFileMb', 'guestTurnMb', 'guestFiles'] },
];

export function FileLimitsPanel() {
  const [ar, setAr] = useState(false);
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<FileValues>();
  const [group, setGroup] = useState(0);
  const [field, setField] = useState<FileLimit>('personFileMb');
  const [draft, setDraft] = useState('');
  const [state, setState] = useState<'idle' | 'loading' | 'failed' | 'saved'>('idle');
  useEffect(() => {
    setAr([document.documentElement.lang, navigator.language].some(lang => /^ar\b/i.test(lang)) || document.documentElement.dir === 'rtl');
  }, []);
  const t = (en: string, arabic: string) => ar ? arabic : en;
  const mb = (key: FileLimit) => key.endsWith('Mb') ? t(' MB', ' م.ب') : '';
  const value = Number(draft);
  const valid = allowedFileValue(field, value);
  const busy = state === 'loading';
  const select = (key: FileLimit) => {
    setField(key);
    setDraft(String(values?.[key] ?? ''));
    setState('idle');
  };
  async function refresh(save = false) {
    setState('loading');
    try {
      const { authenticatedFetch } = await import('@/lib/client-auth');
      const response = await authenticatedFetch('/api/admin/file-limits', {
        cache: 'no-store',
        ...(save && { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: field, value }) }),
      });
      if (!response.ok) throw new Error('FILE_LIMIT_READ');
      const next = (await response.json()).values;
      if (!next || !FILE_KEYS.every(key => allowedFileValue(key, next[key])) || (save && next[field] !== value)) throw new Error('FILE_LIMIT_INVALID');
      setValues(next);
      setDraft(String(next[field]));
      setState(save ? 'saved' : 'idle');
    } catch {
      setState('failed');
    }
  }
  return (
    <section lang={t('en-US', 'ar-SA')} dir={t('ltr', 'rtl')} className="min-w-0 rounded-2xl border bg-card" data-testid="file-limit-panel">
      <button type="button" className="flex w-full items-center justify-between gap-3 p-4 text-start" disabled={busy} aria-expanded={open}
        onClick={() => { if (!open) void refresh(); setOpen(!open); }}>
        <span className="grid gap-1">
          <strong>{t('File sizes and counts', 'أحجام الملفات وأعدادها')}</strong>
          <span className="text-sm text-muted-foreground">{t('Sending, forwarding, previews and files for Bricks', 'الإرسال وإعادة التوجيه والمعاينات وملفات البريكات')}</span>
        </span>
        <ChevronDown aria-hidden="true" size={18} className={open ? 'rotate-180' : ''} />
      </button>
      {open && <div className="grid min-w-0 gap-4 border-t p-4 text-sm">
        {state === 'failed' && <div role="alert">
          {t('Couldn’t confirm the saved limits. Check again before editing.', 'تعذّر تأكيد الحدود المحفوظة. تحقّق منها مجددًا قبل التعديل.')}
          <Button variant="outline" className="ms-2" onClick={() => void refresh()}>{t('Retry', 'أعد المحاولة')}</Button>
        </div>}
        {busy && <span role="status">{t('Checking saved limits…', 'جارٍ التحقّق من الحدود المحفوظة…')}</span>}
        {values && state !== 'failed' && <>
          <div className="flex flex-wrap gap-2">
            {sections.map(({ title, fields }, i) => <button type="button" key={i} disabled={busy} aria-pressed={group === i}
              className="rounded-full border px-3 py-2 font-medium aria-pressed:bg-foreground aria-pressed:text-background"
              onClick={() => { setGroup(i); select(fields[0]); }}>{t(...title)}</button>)}
          </div>
          <div className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
            <div className="grid min-w-0 gap-1">
              {sections[group].fields.map(key => <button type="button" key={key} disabled={busy} aria-pressed={field === key}
                className="flex min-w-0 items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-start hover:bg-muted aria-pressed:bg-muted aria-pressed:font-semibold"
                onClick={() => select(key)}>
                <span>{labels[key][ar ? 1 : 0]}</span><bdi className="shrink-0 tabular-nums">{values[key]}{mb(key)}</bdi>
              </button>)}
            </div>
            <div className="grid min-w-0 gap-3 rounded-xl border bg-background/50 p-4">
              <label htmlFor="file-limit-value" className="text-base font-semibold">{labels[field][ar ? 1 : 0]}</label>
              <div className="flex items-center gap-2">
                <Input id="file-limit-value" className="w-32" inputMode="numeric" type="number" min={1} step={1} max={FILE_CEILINGS[field]}
                  aria-invalid={!valid} aria-describedby="file-limit-range" value={draft} disabled={busy}
                  onChange={e => { setDraft(e.currentTarget.value); setState('idle'); }} />
                <span>{mb(field)}</span>
              </div>
              <p id="file-limit-range" className="text-muted-foreground">
                {t('Default', 'الافتراضي')} {FILE_DEFAULTS[field]}{mb(field)} · {t('Technical maximum', 'الحد التقني')} {FILE_CEILINGS[field]}{mb(field)}
              </p>
              <p>{why[labels[field][2]][ar ? 1 : 0]}</p>
              {!valid && <p role="alert" className="text-destructive">{t('Use a positive whole number within the technical limit.', 'أدخل عددًا صحيحًا موجبًا ضمن الحد التقني.')}</p>}
              {valid && value > FILE_DEFAULTS[field] && <p role="alert" className="rounded-lg bg-amber-500/10 p-3 text-amber-800 dark:text-amber-200">
                {t('Above the default. Larger files may run out of memory on phones or fail during transfer. You can still save this value.', 'أعلى من الافتراضي. قد لا تكفي ذاكرة الهاتف للملفات الأكبر أو قد يفشل نقلها. يمكنك حفظ هذه القيمة.')}
              </p>}
              {valid && labels[field][2] === 'preview' && field !== 'previewMb' && value > values.previewMb &&
                <p role="alert">{t('The overall preview limit applies first.', 'يُطبّق حد المعاينة العام أولًا.')}</p>}
              <p className="text-muted-foreground">{t('For everyone on the next settings refresh.', 'للجميع عند التحديث التالي للإعدادات.')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={!valid || busy || value === values[field]} onClick={() => void refresh(true)}>{t('Save', 'حفظ')}</Button>
                <Button variant="outline" disabled={busy} onClick={() => { setDraft(String(FILE_DEFAULTS[field])); setState('idle'); }}>{t('Use default', 'استخدم الافتراضي')}</Button>
                {state === 'saved' && <span role="status">{t('Saved', 'تم الحفظ')}</span>}
              </div>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{t('Each MB is 1,048,576 bytes. The smallest applicable limit wins. A Brick may receive a file that is too large to read or copy. Service uploads have a separate server limit of 10 MB by default.', 'كل م.ب يساوي 1,048,576 بايت. يُطبّق أصغر حد سارٍ. قد يستلم بريك ملفًا أكبر مما يستطيع قراءته أو نسخه. حد رفع ملفات الخدمة على الخادم مستقل وافتراضيًا هو 10 م.ب.')}</p>
        </>}
      </div>}
    </section>
  );
}
