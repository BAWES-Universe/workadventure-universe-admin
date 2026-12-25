/**
 * The test that fails when a table, or a column that can hold a person, is left out of "Download my data" and "Delete my account"
 * (Orbit #508, #509). The list is lib/account/registry.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { ACCOUNT_DATA, type Entry } from '@/lib/account/registry';
import type { Person } from '@/lib/account/ids';

const PERSON: Person = { userId: 'u1', uuid: 'sub', email: 'a@example.com', matrixChatId: null, refs: ['u1', 'sub'], keys: ['person:u1', 'guest:sub'], token: 'erased-x' };

const models = Prisma.dmmf.datamodel.models;
const entries = ACCOUNT_DATA as Record<string, Entry>;

/** Column names that can hold somebody's id, email or name. */
const NAMES_A_PERSON = /(user|owner|person|email|uuid|reporter|buyer|visitor|guest|actor|sender|requester|asker|talked|payer|invited|recipient|author|member|subject|ipaddress|chat(id|ids)$|by(id|name)?$)/i;

const columnsOf = (where: Record<string, unknown>): string[] =>
  Object.entries(where).flatMap(([name, value]) => (name === 'OR' || name === 'AND' ? (value as Record<string, unknown>[]).flatMap(columnsOf) : [name]));

/** The columns a part finds rows by, or rewrites. */
const covered = (entry: Entry): Set<string> =>
  new Set([...(entry.parts ?? []).flatMap((part) => [...columnsOf(part.mine(PERSON)), ...(typeof part.erase === 'function' ? Object.keys(part.erase(PERSON)) : [])]), ...(entry.names_nobody ?? [])]);

/** The relations of each table that delete its rows with the row they point to, read from the schema itself. */
const CASCADES = new Map<string, { to: string; columns: string[] }[]>(
  [...readFileSync(join(process.cwd(), 'prisma/schema.prisma'), 'utf8').matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map(([, name, body]) => [
    name,
    body.split('\n').flatMap((line) => {
      const found = /^\s*\w+\s+(\w+)\??\s+@relation\(.*fields: \[([^\]]+)\].*onDelete: Cascade/.exec(line);
      return found ? [{ to: found[1], columns: found[2].split(',').map((column) => column.trim()) }] : [];
    }),
  ]),
);

describe('the list of what is kept about a person', () => {
  it('names every table and nothing that is not one', () => {
    expect(Object.keys(entries).sort()).toEqual(models.map((model) => model.name).sort());
  });

  it('says what happens to every column that can name a person', () => {
    const missed = models.flatMap((model) => {
      const known = covered(entries[model.name] ?? {});
      return model.fields
        .filter((field) => field.kind === 'scalar' && (field.type === 'String' || field.type === 'Json') && NAMES_A_PERSON.test(field.name) && !known.has(field.name))
        .map((field) => `${model.name}.${field.name}`);
    });
    expect(missed).toEqual([]);
  });

  it('only calls a row gone with the account when the database really removes it', () => {
    const cascades = (name: string, columns: string[] | null, seen = new Set<string>()): boolean => {
      if (seen.has(name)) return false;
      seen.add(name);
      return (CASCADES.get(name) ?? []).some((relation) => (!columns || relation.columns.some((column) => columns.includes(column))) && (relation.to === 'User' || cascades(relation.to, null, seen)));
    };
    const wrong = Object.entries(entries).flatMap(([name, entry]) =>
      (entry.parts ?? [])
        .filter((part) => part.erase === 'cascade')
        .flatMap((part) => columnsOf(part.mine(PERSON)).filter((column) => !cascades(name, [column])).map((column) => `${name}.${column}`)),
    );
    expect(wrong).toEqual([]);
  });

  it('only calls a row gone with its parent when it has one that takes it', () => {
    const wrong = Object.entries(entries)
      .filter(([, entry]) => (entry.parts ?? []).some((part) => part.erase === 'with'))
      .filter(([name]) => !CASCADES.get(name)?.length)
      .map(([name]) => name);
    expect(wrong).toEqual([]);
  });
});
