import { NextRequest } from 'next/server';
import { BODY_BYTES, NOTE_MAX, WHY_MAX, cleanNote, cleanWhy, note, pin } from '@/lib/daily-publishing/http';

// These calls stop before the database: a refused body or a field over its size never reaches the handler.
const who = { person: { signedIn: true, identifier: 'someone@example.com' }, timeZone: 'Asia/Kuwait' };
const call = (route: typeof note, body: unknown, token = process.env.ADMIN_API_TOKEN) => route(new NextRequest('https://test.invalid/', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { authorization: 'Bearer ' + token },
}));

describe('daily publishing text', () => {
  it('refuses a note or a reason over its size, and says which field', async () => {
    const long = await call(note, { ...who, date: '2026-12-15', note: 'x'.repeat(NOTE_MAX + 1) });
    expect(long.status).toBe(400);
    expect(JSON.stringify(await long.json())).toContain('note');
    const reason = await call(pin, { ...who, artifactId: 'a', version: 1, why: 'y'.repeat(WHY_MAX + 1) });
    expect(reason.status).toBe(400);
    expect(JSON.stringify(await reason.json())).toContain('why');
  });

  it('reads no more than the body room, however the request arrives', async () => {
    const huge = JSON.stringify({ ...who, date: '2026-12-15', note: 'a'.repeat(BODY_BYTES) });
    expect((await call(note, huge)).status).toBe(413);
    // Same refusal with no length header up front: the read itself stops
    const streamed = new NextRequest('https://test.invalid/', {
      method: 'POST', headers: { authorization: 'Bearer ' + process.env.ADMIN_API_TOKEN },
      body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(huge)); controller.close(); } }),
      duplex: 'half',
    });
    expect((await note(streamed)).status).toBe(413);
    expect((await call(note, huge, 'wrong')).status).toBe(401);
  });

  it('removes control characters and direction marks, keeps letters, joiners and a note’s line break', () => {
    expect(cleanNote(' a\u0000b\u202Ec\u2067\r\nd\te\u0085 ')).toBe('abc\nd\te');
    expect(cleanWhy(' one\r\ntwo\u2028three\u202Efour\u0000 ')).toBe('one two threefour');
    const kept = 'تعلمت \u200D\u200C 👩\u200D💻';
    expect(cleanNote(kept)).toBe(kept);
    expect(cleanWhy('   ')).toBe('');
  });
});
