import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { NoteReadError, type NoteSnapshot } from './git-notes.js';

const exec = promisify(execFile);
const fields = { path: z.string(), text: z.string().refine(text => text.isWellFormed() && !text.includes('\0')) };
const offset = z.number().int().nonnegative();
export const editSchema = z.strictObject({
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  operations: z.array(z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('create'), ...fields }),
    z.strictObject({ op: z.literal('append'), ...fields }),
    z.strictObject({ op: z.literal('replace'), ...fields, start: offset, end: offset }),
  ])).min(1).max(100),
});

type Edit = z.infer<typeof editSchema>;
type Source = 'muse' | 'chatgpt';
const failure = (status: number, error: string) => ({ status, body: { error } });
const hasBody = (bytes: Buffer) => bytes.toString('utf8')
  .replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, '').trim().length > 0;

export function noteEdits(repo: string, branch: string, allowed: ReadonlySet<string>, snapshot: () => Promise<NoteSnapshot>) {
  let tail = Promise.resolve();
  const shared = `refs/heads/${branch}`;

  async function publish({ commit, operations }: Edit, source: Source) {
    try {
      if (operations.some(({ path }) => !allowed.has(path))) return failure(404, 'not_found');
      const view = await snapshot();
      if (view.commit !== commit) return failure(409, 'revision_changed');
      const work = await mkdtemp(join(tmpdir(), 'bridge-edit-'));
      try {
        const env = { ...process.env, GIT_INDEX_FILE: join(work, 'index'), GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
          GIT_AUTHOR_NAME: `Obsidian Bridge (${source})`, GIT_AUTHOR_EMAIL: 'bridge@users.noreply.github.com',
          GIT_COMMITTER_NAME: 'Obsidian Bridge', GIT_COMMITTER_EMAIL: 'bridge@users.noreply.github.com' };
        const git = async (...args: string[]) => (await exec('git', args, { cwd: repo, env, timeout: 15_000 })).stdout;
        const grouped = Map.groupBy(operations, op => op.path);
        // Seed only the private index with the full tree; never materialize excluded blobs.
        await git('read-tree', commit);
        const file = join(work, 'note');
        const changed = new Map<string, string>();
        let needsApproval = false;
        for (const [path, edits] of grouped) {
          const entry = await git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', path);
          const match = /^100(644|755) blob ([a-f0-9]+)\t/.exec(entry);
          if (entry && !match) return failure(404, 'not_found');
          let original: Buffer | undefined;
          if (match) {
            await view.copyBlob(match[2]!, file);
            original = await readFile(file);
            await rm(file);
            if (!isUtf8(original)) return failure(422, 'invalid_utf8');
          }
          let bytes = original;
          for (const edit of edits) {
            const text = Buffer.from(edit.text);
            if (edit.op === 'create') {
              if (bytes) return failure(409, 'note_exists');
              bytes = text;
            } else {
              if (!bytes) return failure(404, 'not_found');
              const start = edit.op === 'append' ? bytes.length : edit.start;
              const end = edit.op === 'append' ? bytes.length : edit.end;
              // A valid UTF-8 string can only be spliced between complete code points.
              if (end < start || end > bytes.length || ((bytes[start] ?? 0) & 0xc0) === 0x80
                || ((bytes[end] ?? 0) & 0xc0) === 0x80) return failure(416, 'range_not_satisfiable');
              bytes = Buffer.concat([bytes.subarray(0, start), text, bytes.subarray(end)]);
            }
          }
          if (!bytes || original?.equals(bytes)) continue;
          if (original && hasBody(original) && !hasBody(bytes)) needsApproval = true;
          await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
          const oid = (await git('hash-object', '-w', '--no-filters', '--', file)).trim();
          await rm(file);
          await git('update-index', '--add', '--cacheinfo', `100${match?.[1] ?? '644'},${oid},${path}`);
          changed.set(path, original ? 'M' : 'A');
        }
        if (changed.size === 0) return failure(409, 'no_changes');
        const tree = (await git('write-tree')).trim();
        const diff = (await git('diff-tree', '-r', '--no-renames', '--name-status', '-z', commit, tree)).split('\0');
        const paths: string[] = [];
        for (let i = 0; i < diff.length - 1; i += 2) {
          const path = diff[i + 1]!;
          if (changed.get(path) !== diff[i]) return failure(409, 'unexpected_diff');
          paths.push(path);
        }
        if (paths.length !== changed.size) return failure(409, 'unexpected_diff');
        if (needsApproval || paths.length >= 10) return failure(409, 'approval_required');
        const candidate = (await git('-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', commit,
          '-m', `Publish note edit (${source})`)).trim();
        if ((await snapshot()).commit !== commit) return failure(409, 'revision_changed');
        const sent = await git('push', '--no-follow-tags', '--recurse-submodules=no', 'origin', `${candidate}:${shared}`)
          .then(() => true, () => false);
        const confirmed = (await snapshot()).commit;
        if (candidate !== confirmed) {
          const included = await git('merge-base', '--is-ancestor', candidate, confirmed).then(() => true, () => false);
          if (!included) return !sent && confirmed !== commit
            ? failure(409, 'revision_changed') : failure(503, 'publication_unconfirmed');
        }
        return { status: 200, body: { commit: candidate, paths, source } };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    } catch (error) {
      return failure(503, error instanceof NoteReadError ? 'shared_state_unavailable' : 'edit_unavailable');
    }
  }

  return (input: unknown, source: Source) => {
    const edit = editSchema.safeParse(input);
    if (!edit.success) return Promise.resolve(failure(400, 'invalid_edit'));
    const result = tail.then(() => publish(edit.data, source));
    tail = result.then(() => {}, () => {});
    return result;
  };
}
