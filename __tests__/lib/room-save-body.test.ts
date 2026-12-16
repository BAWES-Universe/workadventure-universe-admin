import { buildRoomSaveBody, type LoadedRoom, type RoomForm } from '@/lib/room-save-body';

const loaded: LoadedRoom = {
  slug: 'lounge',
  name: 'Lounge',
  description: 'A place to sit',
  mapUrl: 'https://maps.example.test/lounge.tmj',
  templateMapId: null,
  isPublic: true,
};
const formOf = (over: Partial<RoomForm> = {}): RoomForm => ({
  slug: loaded.slug,
  name: loaded.name,
  description: loaded.description ?? '',
  mapUrl: loaded.mapUrl ?? '',
  templateMapId: null,
  isPublic: loaded.isPublic,
  ...over,
});

describe('what the room details form sends (Orbit #1116 reads)', () => {
  it('an untouched form sends nothing, so an out-of-date page can never write its old values back', () => {
    expect(buildRoomSaveBody(loaded, formOf(), true)).toEqual({});
  });

  it('a changed description sends the description only: not the name, not the slug, not the map', () => {
    expect(buildRoomSaveBody(loaded, formOf({ description: 'New words' }), true)).toEqual({ description: 'New words' });
  });

  it('an emptied description is sent as null; an empty description that was null is no change', () => {
    expect(buildRoomSaveBody(loaded, formOf({ description: '' }), true)).toEqual({ description: null });
    expect(buildRoomSaveBody({ ...loaded, description: null }, formOf({ description: '' }), true)).toEqual({});
  });

  it('a real rename sends the new name together with the name the form started from', () => {
    expect(buildRoomSaveBody(loaded, formOf({ slug: 'lounge-two' }), true)).toEqual({ slug: 'lounge-two', expectedSlug: 'lounge' });
  });

  it('name and visibility are sent only when they changed', () => {
    expect(buildRoomSaveBody(loaded, formOf({ name: 'Lounge 2', isPublic: false }), true)).toEqual({ name: 'Lounge 2', isPublic: false });
  });

  it('a custom map link is sent only when it changed (trimmed), and then clears the template reference', () => {
    expect(buildRoomSaveBody(loaded, formOf({ mapUrl: ' https://maps.example.test/lounge.tmj ' }), true)).toEqual({});
    expect(buildRoomSaveBody(loaded, formOf({ mapUrl: 'https://maps.example.test/garden.tmj' }), true)).toEqual({
      mapUrl: 'https://maps.example.test/garden.tmj',
      templateMapId: null,
    });
  });

  it('switching a template room to a custom map link sends the link, even though it equals the old one', () => {
    const templateRoom = { ...loaded, templateMapId: '5d1c2d4e-3b0a-4f0e-9a43-0c3a1b8f2e71' };
    expect(buildRoomSaveBody(templateRoom, formOf({ templateMapId: templateRoom.templateMapId }), true)).toEqual({
      mapUrl: 'https://maps.example.test/lounge.tmj',
      templateMapId: null,
    });
  });

  it('a template room sends its template only when another one was chosen', () => {
    const id = '5d1c2d4e-3b0a-4f0e-9a43-0c3a1b8f2e71';
    const templateRoom = { ...loaded, templateMapId: id };
    expect(buildRoomSaveBody(templateRoom, formOf({ templateMapId: id }), false)).toEqual({});
    const other = '9a1c2d4e-3b0a-4f0e-9a43-0c3a1b8f2e72';
    expect(buildRoomSaveBody(templateRoom, formOf({ templateMapId: other }), false)).toEqual({ templateMapId: other });
  });
});
