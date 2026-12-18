import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { moveNotes } from './obsidian-move.js';
import { UnclearLink } from './move-links.js';

const request = z.strictObject({
  move: z.strictObject({ path: z.string(), to: z.string() }),
  notes: z.array(z.tuple([z.string(), z.string()])),
  attachments: z.array(z.string()),
});

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  const input = lines[Symbol.asyncIterator]();
  const header = await input.next();
  if (header.done) throw new Error('Missing move request');
  const { move, notes, attachments } = request.parse(JSON.parse(header.value));
  const blobs = new Map(attachments.map(path => [path, path]));
  const result = await moveNotes('/tmp/Demo', new Map(notes), move, blobs, {
    async copyBlob(_, file) {
      const line = await input.next();
      if (line.done) throw new Error('Missing attachment');
      await writeFile(file, line.value, { encoding: 'base64', flag: 'wx', mode: 0o600 });
    },
  });
  if (!(await input.next()).done) throw new Error('Unexpected input');
  process.stdout.write(JSON.stringify([...result]));
} catch (error) {
  if (error instanceof UnclearLink) process.stdout.write(JSON.stringify({ path: error.path, raw: error.raw }));
  else process.exitCode = 1;
} finally {
  lines.close();
}
