import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

export function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !/[\\:\x00-\x1f\x7f]/.test(value)
    && value.split('/').every(part => part !== '' && !part.startsWith('.'));
}

export type NotePaths = readonly string[] | 'all-markdown';
export function markdownPath(path: unknown): path is string {
  return safePath(path) && /\.md$/i.test(path);
}

export const MAX_READ_BYTES = 256 * 1024;
export const MAX_LINK_SOURCE_BYTES = 16 * 1024 * 1024;
const exec = promisify(execFile);
const ref = 'refs/bridge/shared';
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };

export class NoteReadError extends Error {
  constructor(readonly status: 404 | 409 | 413 | 416 | 503, readonly totalBytes?: number) {
    super('Note read failed');
  }
}

export type ByteRange = { offset: number; limit: number; commit?: string };

export interface NoteSnapshot {
  commit: string;
  entries(paths: NotePaths): Promise<Map<string, string>>;
  read(path: string, range?: ByteRange): Promise<{ bytes: Buffer; totalBytes: number }>;
  search(paths: readonly string[], query: string): Promise<Set<string>>;
  readForLinks(oid: string): Promise<{ totalBytes: number; bytes?: Buffer }>;
  readBlob(oid: string, offset: number, length: number): Promise<Buffer>;
  blobSize(oid: string): Promise<number>;
  copyBlob(oid: string, file: string): Promise<void>;
}

export function gitNotes(cwd: string, branch: string) {
  async function runGit(args: string[], allowNoMatch = false) {
    try {
      return (await exec('git', args, { cwd, env, timeout: 15_000 })).stdout;
    } catch (error) {
      if (allowNoMatch && error instanceof Error && 'code' in error && error.code === 1) return '';
      throw new NoteReadError(503);
    }
  }
  const git = async (...args: string[]) => (await runGit(args)).trim();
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

  const streamBlob = (oid: string) => spawn('git', ['cat-file', 'blob', oid],
    { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });

  async function blobRange(oid: string, offset: number, length: number) {
    if (length === 0) return Buffer.alloc(0);
    const child = streamBlob(oid);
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

  const size = async (oid: string) => {
    const length = Number(await git('cat-file', '-s', oid));
    if (!Number.isSafeInteger(length) || length < 0) throw new NoteReadError(503);
    return length;
  };

  // Only server-pinned proposals and their bases may override the shared revision.
  return async (pinned?: string): Promise<NoteSnapshot> => {
    const commit = pinned ?? await latest();
    const entries = async (paths: NotePaths) => {
      const found = new Map<string, string>();
      if (paths.length === 0) return found;
      const args = paths === 'all-markdown'
        ? ['ls-tree', '-rz', '--full-tree', commit]
        : ['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', ...paths];
      const child = spawn('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 });
      const consume = async () => {
        let pending = '';
        for await (const chunk of child.stdout.setEncoding('utf8')) {
          const records = (pending + chunk).split('\0');
          pending = records.pop()!;
          for (const entry of records) {
            const match = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry);
            if (!match) continue;
            const path = entry.slice(match[0].length);
            if (paths !== 'all-markdown' || markdownPath(path)) found.set(path, match[1]);
          }
        }
        if (pending) throw new NoteReadError(503);
      };
      try {
        const [[code]] = await Promise.all([once(child, 'close'), consume()]);
        if (code !== 0) throw new NoteReadError(503);
      } catch {
        child.kill();
        throw new NoteReadError(503);
      }
      return found;
    };

    return {
      commit,
      entries,
      readBlob: blobRange,
      blobSize: size,
      async copyBlob(oid, file) {
        const child = streamBlob(oid);
        const [closed, copied] = await Promise.allSettled([
          once(child, 'close'),
          pipeline(child.stdout, createWriteStream(file, { flags: 'wx', mode: 0o600 })),
        ]);
        if (closed.status !== 'fulfilled' || closed.value[0] !== 0 || copied.status !== 'fulfilled') {
          throw new NoteReadError(503);
        }
      },
      async read(path, range) {
        if (range?.commit !== undefined && range.commit !== commit) throw new NoteReadError(409);
        const oid = (await entries([path])).get(path);
        if (!oid) throw new NoteReadError(404);
        const totalBytes = await size(oid);
        if (!range && totalBytes > MAX_READ_BYTES) throw new NoteReadError(413, totalBytes);
        const offset = range?.offset ?? 0;
        if (offset > totalBytes) throw new NoteReadError(416);
        const bytes = await blobRange(oid, offset, Math.min(range?.limit ?? totalBytes, totalBytes - offset));
        return { bytes, totalBytes };
      },
      async search(paths, query) {
        const matches = new Set<string>();
        if (paths.length === 0) return matches;
        const stdout = await runGit(['--literal-pathspecs', 'grep', '--no-textconv',
          '-a', '-l', '-z', '-i', '-F', '-e', query, commit, '--', ...paths], true);
        const prefix = `${commit}:`;
        for (const record of stdout.split('\0')) {
          if (record.startsWith(prefix)) matches.add(record.slice(prefix.length));
        }
        return matches;
      },
      async readForLinks(oid) {
        const totalBytes = await size(oid);
        if (totalBytes > MAX_LINK_SOURCE_BYTES) return { totalBytes };
        return { totalBytes, bytes: await blobRange(oid, 0, totalBytes) };
      },
    };
  };
}
