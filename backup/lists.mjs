// The list of what existed at one moment. Its first line says what it is a list of and its last how many entries it
// has, so a list that was cut off, or one of something else, is never used to remove anything.
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { Safe } from './errors.mjs';

export const linesOf = (file) => createInterface({ input: createReadStream(file), crlfDelay: Infinity });

/** `fill` is given `add(line)`. Returns how many entries were written. */
export async function writeList(file, head, fill) {
  const out = createWriteStream(file, { mode: 0o600 });
  const write = async (line) => {
    if (!out.write(`${line}\n`)) await once(out, 'drain');
  };
  let count = 0;
  await write(JSON.stringify(head));
  await fill(async (line) => {
    count++;
    // As a JSON string, so a name with a line break in it stays one entry
    await write(JSON.stringify(line));
  });
  await write(`#end\t${count}`);
  out.end();
  await finished(out);
  return count;
}

/** Gives every entry to `each`, and throws unless the list is the one asked for and whole. */
export async function readList(file, { kind, name }, each) {
  let head;
  let held;
  let count = 0;
  for await (const line of linesOf(file)) {
    if (!head) {
      head = JSON.parse(line);
      if (head.kind !== kind || head.name !== name) throw new Safe(`this is a list of the ${head.kind} ${head.name}, not of the ${kind} ${name}`);
      continue;
    }
    if (held !== undefined) {
      count++;
      await each(JSON.parse(held), head);
    }
    held = line;
  }
  if (held !== `#end\t${count}`) throw new Safe('the list of what existed is cut off');
  return head;
}
