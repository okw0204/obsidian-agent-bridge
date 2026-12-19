import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { NoteSnapshot } from './git-notes.js';
import { type Move, UnclearLink } from './move-links.js';
import { verifyMove } from './verify-move.js';

const exec = promisify(execFile);
const response = z.union([
  z.array(z.tuple([z.string(), z.string()])),
  z.strictObject({ path: z.string(), raw: z.string().min(1) }),
]);

export async function isolatedMove(notes: Map<string, string>, move: Move,
  attachments: ReadonlyMap<string, string>, view: NoteSnapshot) {
  // Keep Git objects and credentials outside. Transfer one attachment at a time.
  async function* request() {
    yield JSON.stringify({ move: { path: move.path, to: move.to }, notes: [...notes], attachments: [...attachments.keys()] }) + '\n';
    for (const oid of attachments.values()) {
      const bytes = await view.readBlob(oid, 0, await view.blobSize(oid));
      yield bytes.toString('base64') + '\n';
    }
  }
  const job = exec('bridge-isolated-move', [], {
    env: { PATH: process.env.PATH }, timeout: 120_000, maxBuffer: 256 * 1024 * 1024,
  });
  const [{ stdout }] = await Promise.all([job, pipeline(request(), job.child.stdin!)]);
  const output = response.parse(JSON.parse(stdout));
  if (!Array.isArray(output)) {
    const source = output.path === move.to ? move.path : output.path;
    if (!notes.get(source)?.includes(output.raw)) throw new Error('Invalid link question');
    throw new UnclearLink(source, output.raw);
  }
  const result = new Map(output);
  if (result.size !== output.length) throw new Error('Duplicate move output');
  verifyMove(notes, result, move, new Set(attachments.keys()));
  return result;
}
