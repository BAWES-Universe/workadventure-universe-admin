import { z } from 'zod';
import { listOffset, personSchema, sentZone, versionNumber } from '@/lib/artifact-http';
import { MAX_QUERY_LENGTH } from '@/lib/library';

/**
 * The bodies of the team Library routes (/api/library/...). Like the artifact routes they are called by the game's server
 * (ADMIN_API_TOKEN), never by a browser, and name the person on whose behalf they ask. A person who may not be in a Library
 * hears the same as for one that does not exist.
 */
const id = z.string().trim().min(1).max(255);

export const libraryListSchema = z
  .object({
    universeId: id,
    person: personSchema,
    query: z.string().max(MAX_QUERY_LENGTH).nullish(),
    shelfId: id.nullish(),
    offset: listOffset.optional(),
    includeWithdrawn: z.boolean().optional(),
  })
  .strict();

/** The person's teams; with `artifactId` (their own), also the team copy of it in each. */
export const libraryTeamsSchema = z.object({ person: personSchema, artifactId: id.nullish() }).strict();

export const libraryAddSchema = z.object({ universeId: id, person: personSchema, artifactId: id, version: versionNumber.nullish(), shelfId: id.nullish(), timeZone: sentZone }).strict();

/** The read-only look before Add or Update: the same names as Add, no shelf. */
export const libraryCheckSchema = z.object({ universeId: id, person: personSchema, artifactId: id, version: versionNumber.nullish() }).strict();

export const libraryItemSchema = z.object({ person: personSchema, version: versionNumber.nullish() }).strict();

/** Update team copy names the version it brings in: the one the person was looking at, never "whatever is latest when the server reads it". */
export const libraryUpdateSchema = z.object({ person: personSchema, version: versionNumber, teamVersion: versionNumber.nullish(), timeZone: sentZone }).strict();

export const libraryPersonSchema = z.object({ person: personSchema }).strict();

export const libraryShelvesSchema = z.object({ universeId: id, person: personSchema }).strict();

export const libraryShelfCreateSchema = z.object({ universeId: id, person: personSchema, name: z.string().max(200) }).strict();

export const libraryShelfRenameSchema = z.object({ person: personSchema, name: z.string().max(200) }).strict();

export const libraryShelfItemSchema = z.object({ person: personSchema, itemId: id }).strict();

export const libraryShelfOrderSchema = z.object({ person: personSchema, itemIds: z.array(id).max(200) }).strict();
