/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import WorldUploads from '@/app/admin/components/world-uploads';

const fetchMock = jest.fn();
jest.mock('@/lib/client-auth', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

const upload = (id: string, name: string, places: unknown, mine = true) => ({
  id, name, tags: ['Furniture'], depthOffset: 0, mine, ownerName: mine ? 'Me' : 'Sara',
  pictures: [{ id, url: `https://storage.test/${id}.png` }], places,
});
const UPLOADS = [
  upload('a', 'Bookcase', [{ room: 'Lobby', count: 2 }, { room: 'Lounge', count: 1 }]),
  upload('b', 'Gate', null, false),
];

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ canEdit: true, uploads: UPLOADS }) }));
});

const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse((init.body as FormData).get('change') as string));

it('lists where each upload is, locks what can’t be changed there, and searches', async () => {
  render(<WorldUploads worldId="w1" />);
  const rows = await screen.findAllByTestId('upload-row');
  expect(rows[0].textContent).toContain('3 places in 2 rooms');
  expect((within(rows[0]).getByRole('button', { name: 'Delete Bookcase' }) as HTMLButtonElement).disabled).toBe(false);
  expect((within(rows[1]).getByRole('button', { name: 'Delete Gate' }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(rows[1]).getByRole('button', { name: 'Replace the picture of Gate' }) as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'gat' } });
  expect(screen.getAllByTestId('upload-row')).toHaveLength(1);
});

it('asks before deleting and names the rooms', async () => {
  render(<WorldUploads worldId="w1" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Bookcase' }));
  const box = screen.getByRole('alertdialog');
  expect(box.textContent).toContain('Lobby');
  expect(box.textContent).toContain('Lounge');
  expect(sent()).toHaveLength(0);
  fireEvent.click(within(box).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(sent()).toEqual([{ type: 'delete', id: 'a' }]));
  expect(await screen.findByText('Deleted.')).toBeTruthy();
});

it('saves a name, category and blocked squares', async () => {
  render(<WorldUploads worldId="w1" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Bookcase' }));
  const picture = screen.getByRole('dialog').querySelector('img')!;
  Object.defineProperty(picture, 'naturalWidth', { value: 64 });
  Object.defineProperty(picture, 'naturalHeight', { value: 64 });
  fireEvent.load(picture);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Shelf' } });
  fireEvent.click(screen.getByRole('button', { name: 'Row 2, column 1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(sent()).toEqual([
      { type: 'modify', id: 'a', name: 'Shelf', tags: ['Furniture'], depthOffset: 0, collisionGrid: [[0, 0], [1, 0]] },
    ]),
  );
});

it('renders the list, replace view and confirmation in Arabic including the dialog portal', async () => {
  const original = document.documentElement.lang;
  document.documentElement.lang = 'ar-SA';
  try {
    render(<WorldUploads worldId="w1" />);
    const input = await screen.findByRole('searchbox', { name: 'ابحث في المرفوعات' });
    expect(input.closest('section')?.dir).toBe('rtl');
    fireEvent.click(screen.getByRole('button', { name: 'استبدال صورة Bookcase' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.dir).toBe('rtl');
    expect(dialog.textContent).toContain('ستتغير في هذه المواضع (3)');
    fireEvent.click(within(dialog).getByRole('button', { name: 'إبقاء القديمة' }));
    fireEvent.click(screen.getByRole('button', { name: 'حذف Bookcase' }));
    expect(screen.getByRole('alertdialog').dir).toBe('rtl');
    expect(sent()).toHaveLength(0);
  } finally {
    document.documentElement.lang = original;
  }
});

it('requires the same dimensions, sends the selected variant once and can put the original picture back', async () => {
  const oldFetch = global.fetch;
  const oldCreate = URL.createObjectURL;
  const oldRevoke = URL.revokeObjectURL;
  URL.createObjectURL = jest.fn().mockReturnValueOnce('blob:wrong').mockReturnValueOnce('blob:correct');
  URL.revokeObjectURL = jest.fn();
  global.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(['old'], { type: 'image/png' }) });
  const loadPicture = (node: HTMLImageElement, height: number) => {
    Object.defineProperties(node, {
      naturalWidth: { value: 64, configurable: true },
      naturalHeight: { value: height, configurable: true },
    });
    fireEvent.load(node);
  };
  try {
    const pictures = [...UPLOADS[0].pictures, { id: 'side', url: 'https://storage.test/side.png' }];
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ canEdit: true, uploads: [{ ...UPLOADS[0], pictures }] }) });
    render(<WorldUploads worldId="w1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Replace the picture of Bookcase' }));
    fireEvent.click(screen.getByRole('button', { name: 'Picture 2' }));
    const dialog = screen.getByRole('dialog');
    loadPicture(dialog.querySelector<HTMLImageElement>('figure img')!, 96);
    const choose = (height: number) => {
      fireEvent.change(screen.getByTestId('replace-file'), { target: { files: [new File(['new'], 'new.png', { type: 'image/png' })] } });
      loadPicture(dialog.querySelector<HTMLImageElement>('figure label img')!, height);
    };
    const replace = screen.getByRole('button', { name: 'Replace' }) as HTMLButtonElement;
    choose(48);
    expect(replace.disabled).toBe(true);
    expect(sent()).toHaveLength(0);
    choose(96);
    expect(replace.disabled).toBe(false);
    fireEvent.click(replace);
    expect(replace.disabled).toBe(true);
    const undo = await screen.findByRole('button', { name: 'Undo' });
    expect(sent()).toEqual([{ type: 'replace', id: 'side', fileName: 'new.png' }]);
    fireEvent.click(undo);
    expect(await screen.findByText('Put back.')).toBeTruthy();
    expect(sent()[1]).toEqual({ type: 'replace', id: 'side', fileName: 'side.png' });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:correct');
  } finally {
    global.fetch = oldFetch;
    URL.createObjectURL = oldCreate;
    URL.revokeObjectURL = oldRevoke;
  }
});
