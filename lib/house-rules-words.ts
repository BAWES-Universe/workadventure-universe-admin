/** The words of the House rules screen (universe, world and room), in English and Arabic. */
import type { PlaceLevel } from '@/lib/house-rules';

// A place's name is kept in its own direction inside an Arabic sentence.
const own = (name: string) => `\u2068${name}\u2069`;

export const houseRulesWords = {
  en: {
    title: 'House rules',
    forEveryone: (level: PlaceLevel, name: string) =>
      `For everyone inside ${level === 'room' && !/^the\s/i.test(name) ? 'the ' : ''}${name}`,
    invites: 'Invites',
    friendRequests: 'Friend requests',
    privacy: 'Privacy',
    decides: 'Each person decides',
    decidesNote: 'Their own settings apply',
    members: 'Members only',
    invitesMembers: (name: string) => `Only members of ${name} can invite people here`,
    requestsMembers: (name: string) => `Only members of ${name} can send friend requests to people here`,
    noInvites: 'No invites here',
    noInvitesNote: {
      universe: 'A quiet universe. Nobody gets invited inside',
      world: 'A quiet world. Nobody gets invited inside',
      room: 'A quiet room. Nobody gets invited inside',
    },
    nobody: 'Nobody',
    nobodyNote: 'No friend requests inside',
    stricter: (name: string) => `Off: ${name} is stricter`,
    setBy: (name: string) => `Set by ${name}`,
    setByTapFor: (setter: string, name: string) => `Set by ${setter}. Tap to keep it to members of ${name}`,
    findByName: 'Hide people from name search',
    findByNameNote: 'Nobody inside can be found by name',
    hideRoomName: { universe: 'Hide room names', world: 'Hide room names', room: 'Hide the room’s name' },
    hideRoomNameNote: (level: PlaceLevel, name: string, world: string) =>
      level === 'room'
        ? `Friends see “${world}”, not “${name}”`
        : level === 'world'
          ? `Friends see “${name}”, not the room`
          : 'Friends see the world, not the room',
    footer: 'A place can only make things quieter. The strictest rule wins, and each person’s own settings still apply.',
    save: 'Save changes',
    saved: 'Saved',
    saveFailed: 'Could not save the house rules.',
    loading: 'Loading house rules',
    loadFailed: 'We couldn’t load the house rules.',
    retry: 'Try again',
  },
  ar: {
    title: 'قواعد المكان',
    forEveryone: (_level: PlaceLevel, name: string) => `لكل من في ${own(name)}`,
    invites: 'الدعوات',
    friendRequests: 'طلبات الصداقة',
    privacy: 'الخصوصية',
    decides: 'كل شخص يقرّر',
    decidesNote: 'تسري إعداداته الخاصة',
    members: 'الأعضاء فقط',
    invitesMembers: (name: string) => `أعضاء ${own(name)} فقط يمكنهم دعوة من هنا`,
    requestsMembers: (name: string) => `أعضاء ${own(name)} فقط يمكنهم إرسال طلبات صداقة لمن هنا`,
    noInvites: 'لا دعوات هنا',
    noInvitesNote: {
      universe: 'كون هادئ. لا تصل الدعوات لأحد فيه',
      world: 'عالم هادئ. لا تصل الدعوات لأحد فيه',
      room: 'غرفة هادئة. لا تصل الدعوات لأحد فيها',
    },
    nobody: 'لا أحد',
    nobodyNote: 'لا طلبات صداقة هنا',
    stricter: (name: string) => `متوقف: ${own(name)} أكثر تشددًا`,
    setBy: (name: string) => `وضعها ${own(name)}`,
    setByTapFor: (setter: string, name: string) => `وضعها ${own(setter)}. اضغط لحصرها في أعضاء ${own(name)}`,
    findByName: 'إخفاء الناس من البحث بالاسم',
    findByNameNote: 'لا يمكن العثور على أحد هنا بالاسم',
    hideRoomName: { universe: 'إخفاء أسماء الغرف', world: 'إخفاء أسماء الغرف', room: 'إخفاء اسم الغرفة' },
    hideRoomNameNote: (level: PlaceLevel, name: string, world: string) =>
      level === 'room'
        ? `يرى الأصدقاء «${own(world)}»، لا «${own(name)}»`
        : level === 'world'
          ? `يرى الأصدقاء «${own(name)}»، لا الغرفة`
          : 'يرى الأصدقاء العالم، لا الغرفة',
    footer: 'يمكن للمكان أن يجعل الأمور أهدأ فقط. تسري القاعدة الأشد، وتبقى إعدادات كل شخص الخاصة سارية.',
    save: 'حفظ التغييرات',
    saved: 'تم الحفظ',
    saveFailed: 'تعذّر حفظ قواعد المكان.',
    loading: 'جارٍ تحميل قواعد المكان',
    loadFailed: 'تعذّر تحميل قواعد المكان.',
    retry: 'حاول مرة أخرى',
  },
};
