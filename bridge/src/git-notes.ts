import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';

export const MAX_READ_BYTES = 256 * 1024;
const exec = promisify(execFile);
const ref = 'refs/bridge/shared';
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };

export class NoteReadError extends Error {
  constructor(readonly status: 404 | 409 | 413 | 416 | 503, readonly totalBytes?: number) {
    super('Note read failed');
  }
}

export function gitNotes(cwd: string, branch: string) {
  const git = async (...args: string[]) => (await exec('git', args, { cwd, env, timeout: 15_000 })).stdout.trim();
  const source = `refs/heads/${branch}`;
  let active: Promise<string> | undefined;
  let queued: Promise<string> | undefined;

  function fetchLatest() {
    const fetched = (async () => {
      await git('check-ref-format', source);
      await git('fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', 'origin', `+${source}:${ref}`);
      return git('rev-parse', '--verify', `${ref}^{commit}`);
    })().finally(() => { active = undefined; });
    active = fetched;
    return fetched;
  }

  function latest() {
    if (queued) return queued;
    if (!active) return fetchLatest();
    // A fetch already in progress may have observed the branch before this read began.
    return queued = active.catch(() => {}).then(() => {
      queued = undefined;
      return fetchLatest();
    });
  }

  async function blobRange(oid: string, offset: number, length: number) {
    if (length === 0) return Buffer.alloc(0);
    const child = spawn('git', ['cat-file', 'blob', oid], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
    const closed = once(child, 'close');
    const result = Buffer.alloc(length);
    let position = 0;
    let written = 0;
    try {
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        const start = Math.max(0, offset - position);
        if (start < chunk.length) {
          written += chunk.copy(result, written, start, start + Math.min(length - written, chunk.length - start));
          if (written === length) break;
        }
        position += chunk.length;
      }
    } finally {
      child.kill();
      await closed;
    }
    if (written !== length) throw new NoteReadError(503);
    return result;
  }

  return async (path: string, range?: { offset: number; limit: number; commit?: string }) => {
    try {
      const commit = await latest();
      if (range?.commit !== undefined && range.commit !== commit) throw new NoteReadError(409);
      const entry = await git('--literal-pathspecs', 'ls-tree', '--full-tree', commit, '--', path);
      const oid = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
      if (!oid) throw new NoteReadError(404);
      const totalBytes = Number(await git('cat-file', '-s', oid));
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) throw new NoteReadError(503);
      if (!range && totalBytes > MAX_READ_BYTES) throw new NoteReadError(413, totalBytes);
      const offset = range?.offset ?? 0;
      if (offset > totalBytes) throw new NoteReadError(416);
      const bytes = await blobRange(oid, offset, Math.min(range?.limit ?? totalBytes, totalBytes - offset));
      return { bytes, commit, totalBytes };
    } catch (error) {
      if (error instanceof NoteReadError) throw error;
      throw new NoteReadError(503);
    }
  };
}
