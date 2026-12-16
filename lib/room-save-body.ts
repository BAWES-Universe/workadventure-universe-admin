/**
 * What the room details form sends when it saves (Orbit #1109, GPT and Opus reads of #1116).
 *
 * Only what the person actually changed is sent, compared with the room as the form loaded it. A form that was loaded
 * before somebody else renamed the room or changed its description must not write its old values back over theirs; and
 * a name change carries the name the form started from, so the server can refuse (409) a change that was made from an
 * out-of-date page instead of moving the room.
 */
export interface LoadedRoom {
  slug: string;
  name: string;
  description: string | null;
  mapUrl: string | null;
  templateMapId: string | null;
  isPublic: boolean;
}

export interface RoomForm {
  slug: string;
  name: string;
  description: string;
  mapUrl: string;
  templateMapId: string | null;
  isPublic: boolean;
}

export interface RoomSaveBody {
  slug?: string;
  /** The name the form was loaded with; sent only together with `slug`. */
  expectedSlug?: string;
  name?: string;
  description?: string | null;
  isPublic?: boolean;
  mapUrl?: string;
  templateMapId?: string | null;
}

export function buildRoomSaveBody(room: LoadedRoom, form: RoomForm, useCustomMap: boolean): RoomSaveBody {
  const body: RoomSaveBody = {};
  if (form.slug !== room.slug) {
    body.slug = form.slug;
    body.expectedSlug = room.slug;
  }
  if (form.name !== room.name) body.name = form.name;
  if ((form.description || null) !== (room.description || null)) body.description = form.description || null;
  if (form.isPublic !== room.isPublic) body.isPublic = form.isPublic;
  if (useCustomMap) {
    const mapUrl = form.mapUrl.trim();
    if (mapUrl !== (room.mapUrl ?? '') || room.templateMapId !== null) {
      body.mapUrl = mapUrl;
      body.templateMapId = null; // clears the template reference
    }
  } else if (form.templateMapId !== room.templateMapId) {
    body.templateMapId = form.templateMapId; // the server takes the map link from the template
  }
  return body;
}
