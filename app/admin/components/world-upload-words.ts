'use client';

import { useSyncExternalStore } from 'react';
import type { WorldUploadRow } from '@/lib/world-uploads';

function subscribe(listener: () => void) {
  window.addEventListener('languagechange', listener);
  return () => window.removeEventListener('languagechange', listener);
}

export function useUploadWords() {
  const ar = useSyncExternalStore(
    subscribe,
    () => navigator.language.startsWith('ar') || document.documentElement.lang.startsWith('ar'),
    () => false,
  );
  return ar ? arabic : english;
}

function words(ar: boolean) {
  const edit = ar ? 'تعديل' : 'Edit';
  const remove = ar ? 'حذف' : 'Delete';
  const replace = ar ? 'استبدال الصورة' : 'Replace the picture';
  const notPlaced = ar ? 'لم توضع بعد' : 'Not placed yet';
  return {
    attrs: { dir: ar ? 'rtl' : 'ltr', lang: ar ? 'ar-SA' : 'en-US' },
    title: ar ? 'المرفوعات' : 'Uploads',
    loading: ar ? 'جارٍ تحميل المرفوعات' : 'Loading uploads',
    loadError: ar ? 'تعذّر تحميل المرفوعات.' : 'Couldn’t load the uploads.',
    retry: ar ? 'حاول مرة أخرى' : 'Try again',
    intro: ar ? 'الصور التي أضافها الأشخاص إلى خرائط هذا العالم.' : 'Pictures people added to this world’s maps.',
    ownOnly: ar ? 'تظهر لك الصور التي أضفتها فقط.' : 'You see the ones you added.',
    empty: ar ? 'لا توجد مرفوعات بعد' : 'No uploads yet',
    emptyText: ar ? 'تظهر هنا الصور المضافة في محرر الخريطة.' : 'Pictures added in the map editor show up here.',
    search: ar ? 'ابحث في المرفوعات' : 'Search uploads',
    none: ar ? 'لا توجد نتائج' : 'Nothing matches.',
    owner: (upload: WorldUploadRow) => upload.mine ? (ar ? 'أنت' : 'You') : upload.ownerName ?? (ar ? 'شخص ما' : 'Someone'),
    notPlaced,
    places: (places: WorldUploadRow['places']) => {
      if (places === null) return ar ? 'موضوعة في مكان لا يمكنك تعديله' : 'Placed where you can’t edit';
      const total = places.reduce((sum, room) => sum + room.count, 0);
      if (total === 0) return notPlaced;
      if (ar) return `المواضع: ${total} · الغرف: ${places.length}`;
      return `${total} ${total === 1 ? 'place' : 'places'} in ${places.length} ${places.length === 1 ? 'room' : 'rooms'}`;
    },
    replace,
    replaceOf: (name: string) => ar ? `استبدال صورة ${name}` : `Replace the picture of ${name}`,
    picture: (n: number) => ar ? `الصورة ${n}` : `Picture ${n}`,
    now: ar ? 'الحالية' : 'Now',
    choose: ar ? 'اختر صورة' : 'Choose a picture',
    next: ar ? 'الجديدة' : 'New',
    formats: ar ? 'استخدم صورة بصيغة PNG أو JPEG أو WebP.' : 'Use a PNG, JPEG or WebP picture.',
    fits: ar ? 'بالحجم نفسه، فتناسب كل المواضع' : 'Same size, so it fits every place',
    size: ar ? 'اختر صورة بالحجم نفسه' : 'Choose a picture of the same size',
    changesIn: (n: number) => ar ? `ستتغير في هذه المواضع (${n}):` : `It changes in ${n} ${n === 1 ? 'place' : 'places'}:`,
    stays: ar ? 'يبقى اسمها ومواضعها والمربعات الحمراء كما هي.' : 'Its name, places and red squares stay as they are.',
    keepOld: ar ? 'إبقاء القديمة' : 'Keep the old',
    confirm: ar ? 'استبدال' : 'Replace',
    replaced: ar ? 'تم استبدال الصورة.' : 'Picture replaced.',
    undo: ar ? 'تراجع' : 'Undo',
    restored: ar ? 'تمت إعادة الصورة السابقة.' : 'Put back.',
    edit,
    editUpload: ar ? 'تعديل الملف المرفوع' : 'Edit upload',
    name: ar ? 'الاسم' : 'Name',
    category: ar ? 'الفئة' : 'Category',
    blocked: ar ? 'أماكن لا يمكن المشي فيها' : 'Where people can’t walk',
    toggle: ar ? 'اضغط على مربع لمنع المشي فيه أو السماح به.' : 'Tap a square to block or free it.',
    cell: (row: number, column: number) => ar ? `الصف ${row}، العمود ${column}` : `Row ${row}, column ${column}`,
    save: ar ? 'حفظ' : 'Save',
    saved: ar ? 'تم الحفظ.' : 'Saved.',
    cancel: ar ? 'إلغاء' : 'Cancel',
    remove,
    deleteTitle: (name: string) => ar ? `حذف ${name}؟` : `Delete ${name}?`,
    deletePlaced: ar ? 'ستُحذف من هذه الغرف أيضًا. لا يمكن التراجع عن الحذف.' : 'It goes from these rooms too. This can’t be undone.',
    deleteUnused: ar ? 'لم توضع في أي مكان. لا يمكن التراجع عن الحذف.' : 'It isn’t placed anywhere. This can’t be undone.',
    keep: ar ? 'إبقاء' : 'Keep it',
    deleted: ar ? 'تم الحذف.' : 'Deleted.',
    failure: (status?: number) => {
      if (status === 401) return ar ? 'سجّل الدخول للمتابعة.' : 'Sign in to continue.';
      if (status === 403) return ar ? 'توجد نسخة في مكان لا يمكنك تعديله، لذا يستطيع محررو الخريطة فقط تغييرها.' : 'Only a map editor can change this one: a copy is where you can’t edit.';
      if (status === 404) return ar ? 'لم يعد الملف المرفوع موجودًا.' : 'There is no such upload.';
      if (status === 409) return ar ? 'يجب أن تكون الصورة الجديدة بالحجم نفسه.' : 'The new picture has to be the same size.';
      if (status === 413) return ar ? 'حجم الصورة كبير جدًا.' : 'That picture is too large.';
      return ar ? 'تعذّر إتمام التغيير. حاول مرة أخرى.' : 'That didn’t work. Please try again.';
    },
  };
}

const english = words(false);
const arabic = words(true);
