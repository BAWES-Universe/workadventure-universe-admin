// MB follows the existing chat conversion. See universe-ux #81 for the reader, queue and transport sources.
export const FILE_DEFAULTS = {
  personFileMb: 20, brickFileMb: 10, filesPerSend: 10,
  forwardChats: 5, forwardNoteChars: 1000, forwardFiles: 10, broadcastAudioMb: 10,
  textPreviewMb: 1, previewMb: 100, codeChars: 300_000, codeLines: 10_000,
  tableRows: 1000, tableColumns: 100, wordMb: 30, sheetMb: 30, cellChars: 1024, waveformMb: 10,
  brickReadMb: 25, brickImageMb: 25, brickMakeMb: 8, brickMakeCells: 250_000,
  brickMakeTabs: 50, brickSendMb: 50, guestFileMb: 15, guestTurnMb: 40, guestFiles: 10,
  computerInputMb: 25, brickSheetRows: 200, brickSheetColumns: 100, brickSheetLinks: 100,
  brickSheetCellChars: 2000, brickSheetTabs: 5000,
};
export type FileLimit = keyof typeof FILE_DEFAULTS;
export type FileValues = Record<FileLimit, number>;
export const FILE_KEYS = Object.keys(FILE_DEFAULTS) as FileLimit[];

// Larger values may exceed the original defaults, up to the media service upload size,
// overall reader allocation or service uploader. Other caps match the consuming codecs and queues.
export const FILE_CEILINGS: FileValues = {
  ...FILE_DEFAULTS,
  personFileMb: 50,
  // A Brick is not sent more than it can read
  brickFileMb: FILE_DEFAULTS.brickReadMb,
  textPreviewMb: FILE_DEFAULTS.previewMb,
  wordMb: FILE_DEFAULTS.previewMb, sheetMb: FILE_DEFAULTS.previewMb,
  brickMakeMb: 10,
};

export function isFileLimit(key: unknown): key is FileLimit {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(FILE_DEFAULTS, key);
}

export function allowedFileValue(key: FileLimit, value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= FILE_CEILINGS[key];
}
