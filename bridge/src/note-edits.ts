import { isUtf8 } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createHash, randomBytes } from 'node:crypto';
import { access, constants, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { NoteReadError, type NotePaths, type NoteSnapshot } from './git-notes.js';
import type { isolatedMove } from './isolated-move.js';
import { UnclearLink } from './move-links.js';
import { RecoveryError } from './recovery.js';

const exec = promisify(execFile);
const fields = { path: z.string(), text: z.string().refine(text => text.isWellFormed() && !text.includes('\0')) };
const offset = z.number().int().nonnegative();
const revision = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const conflict = '競合の解消';
const withdrawn = '変更対象の一部を取り下げ';
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const editSchema = z.strictObject({
  commit: revision,
  resolve: revision.optional(),
  requestId: requestId.optional().describe('同じ編集依頼の続きには前のバッチの requestId を指定する。新しい依頼では省略する。'),
  operations: z.array(z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('create'), ...fields }),
    z.strictObject({ op: z.literal('append'), ...fields }),
    z.strictObject({ op: z.literal('replace'), ...fields, start: offset, end: offset }),
    z.strictObject({ op: z.literal('delete'), path: z.string() }),
    z.strictObject({ op: z.literal('move'), path: z.string(), to: z.string() }),
    z.strictObject({ op: z.literal('merge'), ...fields, from: z.string() }),
  ])).min(1).max(100),
});

type Edit = z.infer<typeof editSchema>;
const sourceSchema = z.enum(['muse', 'chatgpt']);
type Source = z.infer<typeof sourceSchema>;
type Result = { status: number; body: object };
export const ownerAction = z.enum(['approve', 'retry', 'reject', 'cancel']);
export const retrySchema = z.strictObject({ retry: revision });
const metadata = z.object({
  id: z.union([revision, z.uuidv4()]), requestId: requestId.optional(),
  source: sourceSchema, reasons: z.array(z.string()), branch: z.string(),
  conflicted: z.boolean().optional(),
  move: z.object({ path: z.string(), to: z.string() }).optional(),
  merges: z.array(z.object({ from: z.string(), path: z.string() })),
});
interface Candidate { base: string; candidate: string; paths: string[]; source: Source; requestId: string }
export interface Batch {
  requestId?: string;
  id: string;
  commit: string;
  date: string;
  source: Source;
  base: string;
  move?: z.infer<typeof metadata>['move'];
  merges: z.infer<typeof metadata>['merges'];
}
type Proposal = Candidate & Pick<z.infer<typeof metadata>, 'merges' | 'reasons' | 'conflicted'> & {
  original?: { candidate: string; paths: string[] };
  reason: string;
};
const journal = z.object({ id: revision, edit: editSchema, source: sourceSchema, branch: z.string(), date: z.string() });
type Request = z.infer<typeof journal>;
const checksum = (value: string) => createHash('sha256').update(value).digest('hex');
type QueueState = { status: 'pending'; proposal: Proposal; shared: NoteSnapshot }
  | { status: 'interrupted'; candidate: string; reason: 'preparation_interrupted'; move: boolean }
  | { status: 'blocked'; reason: 'recovery_required' | 'shared_state_unavailable' }
  | { status: 'restricted'; candidate: string; interrupted?: boolean }
  | { status: 'published'; candidate: string; requestId: string } | { status: 'none'; lastPublished?: string };
type Action = z.infer<typeof ownerAction>;
export interface ApprovalQueue {
  history(tip: string): Promise<Batch[]>;
  batch(selected: Batch, tip: string, batches: Batch[]): Promise<{
    paths: string[]; later: Map<string, { path: string; commit: string }>;
  } | undefined>;
  inspect(): Promise<QueueState>;
  lastApproved(): Promise<string>;
  decide(candidate: string, action: Action, expires: number): Promise<Result>;
}
const failure = (status: number, error: string) => ({ status, body: { error } });
const approvalRequired = (requestId: string) => ({ status: 409, body: { error: 'approval_required', requestId } });
function hasBody(bytes: Buffer) {
  const text = bytes.toString('utf8');
  const opening = /^\uFEFF?---[ \t]*(?:\r\n|\n|\r)/.exec(text);
  if (!opening) return text.trim().length > 0;
  const afterOpening = text.slice(opening[0].length);
  const closing = /(?:^|[\r\n])---[ \t]*(?:\r\n|\n|\r|$)/.exec(afterOpening);
  return (closing ? afterOpening.slice(closing.index + closing[0].length) : text).trim().length > 0;
}

export async function noteEdits(repo: string, branch: string,
  allowed: { has(path: string): boolean; paths: NotePaths },
  snapshot: (pinned?: string) => Promise<NoteSnapshot>,
  runMove?: typeof isolatedMove, attachmentPaths: readonly string[] = []) {
  let tail = Promise.resolve();
  const shared = `refs/heads/${branch}`;

  const pendingRef = 'refs/bridge/pending';
  const originalRef = (candidate: string) => `refs/bridge/original/${candidate}`;
  const receiptRef = `refs/bridge/last-approved/${branch}`;
  const publishedRef = `refs/bridge/last-published/${branch}`;
  const attemptRef = `refs/bridge/approval-attempt/${branch}`;
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
  const local = async (...args: string[]) => (await exec('git', args, { cwd: repo, env: gitEnv, timeout: 15_000 })).stdout;
  async function resolveRef(ref: string) {
    return local('rev-parse', '--verify', '--quiet', ref).then(value => value.trim(), error => {
      if (error.code === 1 && !error.stderr) return '';
      throw error;
    });
  }

  async function inHistory(candidate: string, tip: string) {
    return candidate === tip || local('merge-base', '--is-ancestor', candidate, tip).then(() => true, error => {
      if (error.code === 1) return false;
      throw error;
    });
  }

  async function finish(candidate: string, outcome: 'approved' | 'automatic' | 'discarded') {
    if (outcome !== 'discarded') await local('update-ref', publishedRef, candidate);
    if (outcome === 'approved') await local('update-ref', receiptRef, candidate);
    await local('update-ref', '-d', pendingRef, candidate);
    await local('update-ref', '-d', originalRef(candidate));
  }

  function targets(paths: string[], merges: { path: string }[]) {
    return new Set([...paths, ...merges.map(op => op.path)]);
  }

  async function changedPaths(base: string, candidate: string) {
    const paths = (await local('diff-tree', '-r', '--no-renames', '--name-only', '-z', base, candidate)).split('\0');
    paths.pop();
    return paths;
  }

  function visiblePaths(paths: string[], merges: Batch['merges']) {
    return paths.every(path => allowed.has(path)) && merges.every(op => allowed.has(op.path) && allowed.has(op.from));
  }

  async function readDraft(candidate: string) {
    const [base, message] = (await local('show', '-s', '--format=%P%n%B', candidate)).split('\n');
    const info = metadata.parse(JSON.parse(message!));
    const paths = await changedPaths(base!, candidate);
    if (info.branch !== branch || !paths.length) throw new Error('変更案と現在の共有設定が一致しません');
    return { base: base!, recordedRequestId: info.requestId, info: { ...info, requestId: info.requestId ?? info.id }, paths };
  }

  async function history(tip: string) {
    // Stream only commit headers; note bodies are read for the selected batch only.
    const log = spawn('git', ['log', '--no-merges', '--min-parents=1', '--committer=<bridge@users.noreply.github.com>',
      '--grep=^{"source":', '--grep=^Publish note edit ', '--format=%H %P %cI %s', tip, '--'],
      { cwd: repo, env: gitEnv, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(log, 'close');
    const batches: Batch[] = [];
    for await (const line of createInterface({ input: log.stdout })) {
      const match = /^([a-f0-9]+) ([a-f0-9]+) (\S+) (.+)$/s.exec(line);
      if (!match) continue;
      const [, commit, base, date, message] = match;
      // Before approval support, automatic edits had only a source and a commit.
      const legacy = /^Publish note edit \((muse|chatgpt)\)$/.exec(message!);
      let value;
      try {
        value = legacy ? { source: legacy[1], id: commit, branch, reasons: [], merges: [] } : JSON.parse(message!);
      } catch {
        continue;
      }
      const info = metadata.safeParse(value);
      if (!info.success || info.data.branch !== branch) continue;
      const { id, source, requestId, move, merges } = info.data;
      batches.push({ commit: commit!, base: base!, date: date!, source, id, requestId, move, merges });
    }
    if ((await closed)[0] !== 0) throw new NoteReadError(503);
    return batches;
  }

  async function batch({ base, commit, merges }: Batch, tip: string, batches: Batch[]) {
    const changed = await changedPaths(base, commit);
    if (!visiblePaths(changed, merges)) return;
    const later = new Map<string, { path: string; commit: string }>();
    const moves = new Map<string, Map<string, string>>();
    for (const batch of batches) {
      if (!batch.move) continue;
      const { path, to } = batch.move;
      if (!moves.has(path)) moves.set(path, new Map());
      moves.get(path)!.set(batch.commit, to);
    }
    const log = ['--literal-pathspecs', 'log', '--full-history', '--simplify-merges', '--show-pulls',
      '--ancestry-path', '--format=%H'];
    const paths = [...targets(changed, merges)];
    for (const original of paths) {
      let path = original;
      let since = commit;
      while (since !== tip && moves.has(path)) {
        // A deletion or recreation before the move means a different note now owns this path.
        const changes = await local(...log, '--no-renames', '--diff-merges=first-parent', '--diff-filter=AD',
          '--reverse', `${since}..${tip}`, '--', path);
        const first = changes.split('\n', 1)[0]!;
        const to = moves.get(path)!.get(first);
        if (!to) break;
        if (!allowed.has(to)) return;
        since = first;
        path = to;
      }
      // Comparing endpoints alone misses changes that were subsequently undone.
      const last = since === tip ? '' : (await local(...log, '-1', `${since}..${tip}`, '--', path)).trim();
      if (last || since !== commit) later.set(original, { path, commit: last || since });
    }
    return { paths, later };
  }

  const requestFile = join(repo, 'bridge-edit.json');
  function permitted(edit: Edit) {
    return edit.operations.every(op => allowed.has(op.path) && (op.op !== 'merge' || allowed.has(op.from))
      && (op.op !== 'move' || allowed.has(op.to)));
  }

  async function reconcileJournal(checkOnly = false) {
    const raw = await readFile(requestFile).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (raw === undefined) return;
    if (!isUtf8(raw)) return 'damaged';
    let request: Request;
    try {
      const record = z.object({ digest: revision, request: journal }).parse(JSON.parse(raw.toString()));
      if (record.digest !== checksum(JSON.stringify(record.request))) return 'damaged';
      request = record.request;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof z.ZodError) return 'damaged';
      throw error;
    }
    if (request.branch !== branch) throw new Error('保存中の共有設定が一致しません');
    const pending = await resolveRef(pendingRef);
    if (pending === (request.edit.resolve ?? '')) return request;
    // The candidate ref was installed just before the process stopped.
    if (!pending || JSON.parse(await local('show', '-s', '--format=%B', pending)).id !== request.id) {
      throw new Error('保存中の変更案と候補が一致しません');
    }
    if (!checkOnly) await rm(requestFile);
  }

  async function inspect(): Promise<QueueState> {
    const request = await reconcileJournal();
    if (request === 'damaged') return { status: 'blocked', reason: 'recovery_required' };
    if (request) {
      if (!permitted(request.edit) || (request.edit.resolve && !await visibleDraft(request.edit.resolve))) {
        return { status: 'restricted', candidate: request.id, interrupted: true };
      }
      return {
        status: 'interrupted', candidate: request.id, reason: 'preparation_interrupted',
        move: request.edit.operations[0]?.op === 'move'
      };
    }
    return inspectCandidate();
  }

  async function visibleDraft(candidate: string) {
    const { base, info, paths, recordedRequestId } = await readDraft(candidate);
    const first = await resolveRef(originalRef(candidate));
    if (!first && (info.conflicted || info.reasons.includes(conflict) || info.reasons.includes(withdrawn))) {
      throw new RecoveryError('編集');
    }
    let original;
    if (first) {
      const draft = await readDraft(first);
      if (first === candidate || (recordedRequestId && draft.recordedRequestId && recordedRequestId !== draft.recordedRequestId)) {
        throw new RecoveryError('編集');
      }
      original = { candidate: first, paths: [...targets(draft.paths, draft.info.merges)] };
    }
    if (!visiblePaths(paths, info.merges) || original?.paths.some(path => !allowed.has(path))) {
      return;
    }
    return { base, info, paths, original };
  }

  async function inspectCandidate(): Promise<QueueState> {
    const candidate = await resolveRef(pendingRef);
    if (!candidate) return { status: 'none' };
    const draft = await visibleDraft(candidate);
    // A push can succeed even if the subsequent fetch or local ref cleanup failed.
    const shared = await snapshot().catch(error => {
      if (!(error instanceof NoteReadError)) throw error;
    });
    if (!shared) return { status: 'blocked', reason: 'shared_state_unavailable' };
    if (await inHistory(candidate, shared.commit)) {
      const info = draft?.info ?? (await readDraft(candidate)).info;
      await finish(candidate, info.reasons.length ? 'approved' : 'automatic');
      return { status: 'published', candidate, requestId: info.requestId };
    }
    if (!draft) return { status: 'restricted', candidate };
    const { base, info, paths, original } = draft;
    return {
      status: 'pending', shared, proposal: {
        base, candidate, paths, source: info.source, requestId: info.requestId,
        reasons: info.reasons, merges: info.merges, original,
        conflicted: info.conflicted, reason: shared.commit !== base ? 'revision_changed'
          : info.reasons.length && await resolveRef(attemptRef) !== candidate ? 'approval_required' : 'publication_unconfirmed',
      }
    };
  }

  type Workspace = { git: (...args: string[]) => Promise<string>; work: string; env: NodeJS.ProcessEnv };
  async function workspace(commit: string, source: Source, run: (context: Workspace) => Promise<Result>) {
    const work = await mkdtemp(join(tmpdir(), 'bridge-edit-'));
    try {
      const env = {
        ...gitEnv, GIT_INDEX_FILE: join(work, 'index'),
        GIT_AUTHOR_NAME: `Obsidian Bridge (${source})`, GIT_AUTHOR_EMAIL: 'bridge@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'Obsidian Bridge', GIT_COMMITTER_EMAIL: 'bridge@users.noreply.github.com',
        BRIDGE_PUSH_BASE: commit, BRIDGE_PUSH_REF: shared, BRIDGE_PRE_PUSH: ''
      };
      const git = async (...args: string[]) => (await exec('git', args, { cwd: repo, env, timeout: 15_000 })).stdout;
      return await run({ git, work, env });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async function publish(edit: Edit, source: Source, resume?: Request, expires?: number) {
    let { commit, operations, resolve } = edit;
    const move = operations.find(op => op.op === 'move');
    if (move && (operations.length !== 1 || move.path === move.to)) return failure(400, 'invalid_edit');
    if (!permitted(edit)) return failure(404, 'not_found');
    const state = resume ? await inspectCandidate() : await inspect();
    if (state.status === 'interrupted') return failure(409, state.reason);
    if (state.status === 'blocked') return failure(503, state.reason);
    const previous = state.status === 'pending' ? state.proposal : undefined;
    if (state.status === 'restricted' || (previous && !resolve)) return failure(409,
      previous?.reason === 'publication_unconfirmed' ? previous.reason : 'approval_pending');
    if (resolve && (previous?.candidate !== resolve || previous.base === commit
      || (edit.requestId !== undefined && edit.requestId !== previous.requestId))) {
      return failure(409, 'proposal_changed');
    }
    const latest = state.status === 'pending' ? state.shared : await snapshot();
    const stale = latest.commit !== commit;
    if (stale && !resume) return failure(409, 'revision_changed');
    // Reconstruct a stale draft for comparison only, never apply its offsets to newer text.
    const view = stale ? await snapshot(commit) : latest;
    if (move && !runMove) return failure(503, 'move_unavailable');
    const request = resume ?? { id: randomBytes(32).toString('hex'), edit, source, branch, date: new Date().toISOString() };
    // A partial write must remain visible and block further edits after a crash.
    if (!resume) {
      const data = JSON.stringify(request);
      await writeFile(requestFile, `{"digest":"${checksum(data)}","request":${data}}`, { mode: 0o600, flag: 'wx', flush: true });
    }
    let prepared = false;
    const result = await workspace(commit, source, async context => {
      const { git, work } = context;
      let movedMode: string | undefined;
      let originals: Map<string, string> | undefined;
      if (move && runMove) {
        const entries = await view.entries(allowed.paths);
        if (!entries.has(move.path)) return failure(404, 'not_found');
        if (await git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', move.to)) {
          return failure(409, 'note_exists');
        }
        const notes = new Map<string, string>();
        for (const [path, oid] of entries) {
          const bytes = await view.readBlob(oid, 0, await view.blobSize(oid));
          if (!isUtf8(bytes)) return failure(422, 'invalid_utf8');
          notes.set(path, bytes.toString());
        }
        originals = notes;
        const attachments = await view.entries(attachmentPaths);
        const result = await runMove(notes, move, attachments, view);
        operations = [{ op: 'delete', path: move.path }, { op: 'create', path: move.to, text: result.get(move.to)! }];
        for (const [path, original] of notes) {
          if (path === move.path) continue;
          const text = result.get(path)!;
          if (original !== text) operations.push({ op: 'replace', path, start: 0, end: Buffer.byteLength(original), text });
        }
      }
      const grouped = Map.groupBy(operations, op => op.path);
      const reasons = new Set<string>();
      const merges = [];
      for (const op of operations) {
        if (op.op !== 'merge') continue;
        if (grouped.has(op.from)) return failure(400, 'invalid_edit');
        grouped.set(op.from, [{ op: 'delete', path: op.from }]);
        merges.push({ from: op.from, path: op.path });
        reasons.add('ノートの統合');
      }
      // Seed only the private index with the full tree; never materialize excluded blobs.
      await git('read-tree', commit);
      const file = join(work, 'note');
      const changed = new Map<string, string>();
      for (const [path, edits] of grouped) {
        const entry = await git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', commit, '--', path);
        const match = /^100(644|755) blob ([a-f0-9]+)\t/.exec(entry);
        if (entry && !match) return failure(404, 'not_found');
        let original: Buffer | undefined;
        if (match && originals) {
          original = Buffer.from(originals.get(path)!);
        } else if (match) {
          await view.copyBlob(match[2]!, file);
          original = await readFile(file);
          await rm(file);
          if (!isUtf8(original)) return failure(422, 'invalid_utf8');
        }
        if (edits[0]?.op === 'delete') {
          if (edits.length !== 1) return failure(400, 'invalid_edit');
          if (!original) return failure(404, 'not_found');
          await git(`--work-tree=${work}`, 'update-index', '--force-remove', '--', path);
          changed.set(path, 'D');
          if (move) movedMode = match![1];
          else reasons.add('ノートの削除');
          continue;
        }
        let pieces = original === undefined ? undefined : [original];
        let size = original?.length ?? 0;
        for (const edit of edits) {
          if (edit.op === 'delete' || edit.op === 'move') return failure(400, 'invalid_edit');
          const text = Buffer.from(edit.text);
          if (edit.op === 'create') {
            if (pieces) return failure(409, 'note_exists');
            pieces = [text];
            size = text.length;
          } else {
            if (!pieces) return failure(404, 'not_found');
            if (edit.op === 'merge') {
              if (edits.length !== 1) return failure(400, 'invalid_edit');
              pieces = [text];
              size = text.length;
              continue;
            }
            if (edit.op === 'append') {
              pieces.push(text);
              size += text.length;
              continue;
            }
            const { start, end } = edit;
            if (end < start || end > size) return failure(416, 'range_not_satisfiable');
            const before: Buffer[] = [];
            const after: Buffer[] = [];
            let position = 0;
            // Retain unchanged byte slices; materialize the finished note only once.
            for (const piece of pieces) {
              const next = position + piece.length;
              if ((start >= position && start < next && (piece[start - position]! & 0xc0) === 0x80)
                || (end >= position && end < next && (piece[end - position]! & 0xc0) === 0x80)) {
                return failure(416, 'range_not_satisfiable');
              }
              if (position < start) before.push(next <= start ? piece : piece.subarray(0, start - position));
              if (next > end) after.push(position >= end ? piece : piece.subarray(end - position));
              position = next;
            }
            pieces = [...before, text, ...after];
            size += text.length - (end - start);
          }
        }
        if (!pieces) continue;
        const bytes = pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, size);
        if (original?.equals(bytes)) continue;
        if (original && hasBody(original) && !hasBody(bytes)) reasons.add('本文の空欄化');
        await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
        const oid = (await git('hash-object', '-w', '--no-filters', '--', file)).trim();
        await rm(file);
        await git('update-index', '--add', '--cacheinfo', `100${match?.[1] ?? movedMode ?? '644'},${oid},${path}`);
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
      if (previous) {
        const prior = targets(previous.paths, previous.merges);
        const original = previous.original?.paths ?? [...prior];
        const current = targets(paths, merges);
        for (const path of original) prior.add(path);
        if (![...current].some(path => prior.has(path))) return failure(409, 'proposal_changed');
        if (previous.conflicted || await git('--literal-pathspecs', 'diff-tree', '-r', '--name-only', '-z',
          previous.base, commit, '--', ...prior, ...current)) reasons.add(conflict);
        if (original.some(path => !current.has(path))) reasons.add(withdrawn);
      }
      // Git lists both paths of the same moved note.
      if (paths.length - (move ? 1 : 0) >= 10) reasons.add('10 ノート以上の変更');
      // The random batch ID makes even an identical resubmission a new approval target.
      context.env.GIT_AUTHOR_DATE = context.env.GIT_COMMITTER_DATE = request.date;
      const requestId = previous?.requestId ?? edit.requestId ?? request.id;
      const message = JSON.stringify({
        source, branch, reasons: [...reasons], merges, move, id: request.id, requestId,
        conflicted: reasons.has(conflict) || undefined
      });
      const candidate = (await git('-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', commit, '-m', message)).trim();
      // Keep the first draft reachable locally without publishing it as a merge parent.
      if (previous) await git('update-ref', originalRef(candidate), previous.original?.candidate ?? previous.candidate);
      await git('update-ref', pendingRef, candidate, resolve ?? '');
      prepared = true;
      await rm(requestFile);
      if (previous?.original) await git('update-ref', '-d', originalRef(previous.candidate));
      if (stale) return failure(409, 'revision_changed');
      if (reasons.size) return approvalRequired(requestId);
      const result = await send(context, { base: commit, candidate, paths, source, requestId }, expires);
      if (result.status === 200) await finish(candidate, 'automatic');
      return result;
    }).catch(async error => {
      if (error instanceof UnclearLink && !resume) await rm(requestFile);
      throw error;
    });
    if (!prepared && result.status < 500) await rm(requestFile);
    return result;
  }

  async function send({ git, work, env }: Workspace,
    { base: commit, candidate, paths, source, requestId, merges = [] }: Candidate & { merges?: Proposal['merges'] }, expires?: number) {
    if ((await snapshot()).commit !== commit) return failure(409, 'revision_changed');
    // Compare the advertised old tip, then let a normal push enforce it on the remote.
    const hooks = (await git('rev-parse', '--path-format=absolute', '--git-path', 'hooks')).trimEnd();
    env.BRIDGE_PRE_PUSH = join(hooks, 'pre-push');
    // Push can also update local tracking refs. Keep their configured hook in place.
    await symlink(join(hooks, 'reference-transaction'), join(work, 'reference-transaction'));
    const guard = join(work, 'pre-push');
    await writeFile(guard, `#!/bin/sh
read -r local_ref local_oid remote_ref remote_oid || exit 1
[ "$remote_ref" = "$BRIDGE_PUSH_REF" ] && [ "$remote_oid" = "$BRIDGE_PUSH_BASE" ] || exit 1
if [ -x "$BRIDGE_PRE_PUSH" ]; then
  printf '%s %s %s %s\\n' "$local_ref" "$local_oid" "$remote_ref" "$remote_oid" | "$BRIDGE_PRE_PUSH" "$@"
fi
`, { mode: 0o700, flag: 'wx' });
    await access(guard, constants.X_OK);
    if (expires !== undefined && Date.now() >= expires) return failure(409, 'approval_expired');
    const sent = await git('-c', `core.hooksPath=${work}`, 'push', '--no-follow-tags', '--recurse-submodules=no',
      'origin', `${candidate}:${shared}`)
      .then(() => true, () => false);
    const confirmed = (await snapshot()).commit;
    let superseded = false;
    if (candidate !== confirmed) {
      if (!await inHistory(candidate, confirmed)) return !sent && confirmed !== commit
        ? failure(409, 'revision_changed') : failure(503, 'publication_unconfirmed');
      superseded = await changedSince(candidate, confirmed, targets(paths, merges));
    }
    return { status: 200, body: { commit: candidate, paths, source, requestId, ...(superseded ? { superseded } : {}) } };
  }

  async function changedSince(candidate: string, confirmed: string, paths: Set<string>) {
    return candidate !== confirmed && (await local('--literal-pathspecs', 'diff-tree', '-r', '--name-only', '-z',
      candidate, confirmed, '--', ...paths)).length !== 0;
  }

  function serialize<T>(run: () => Promise<T>) {
    const result = tail.then(run);
    tail = result.then(() => { }, () => { });
    return result;
  }

  function unavailable(error: unknown) {
    if (error instanceof UnclearLink) return {
      status: 409, body: {
        error: 'link_confirmation_required', question: `${error.path} の ${error.raw} はどこを参照しますか？`,
      }
    };
    return failure(503, error instanceof NoteReadError ? 'shared_state_unavailable' : 'edit_unavailable');
  }

  async function decide(candidate: string, action: Action, expires: number) {
    const state = await inspect();
    if (Date.now() >= expires) return failure(409, 'approval_expired');
    if (state.status === 'blocked') return failure(503, state.reason);
    if (action === 'retry' && (state.status === 'none' || state.status === 'published')
      && candidate === await resolveRef(publishedRef)) {
      const tip = (await snapshot()).commit;
      if (!await inHistory(candidate, tip)) return failure(409, 'revision_changed');
      const { paths, info } = await readDraft(candidate);
      const superseded = await changedSince(candidate, tip, targets(paths, info.merges));
      return {
        status: 200, body: {
          status: 'published', commit: candidate, requestId: info.requestId,
          ...(superseded ? { superseded } : {})
        }
      };
    }
    if ((state.status === 'interrupted' || (state.status === 'restricted' && state.interrupted))
      && state.candidate === candidate) {
      if (action === 'retry' && state.status === 'interrupted') {
        const request = await reconcileJournal();
        if (!request || request === 'damaged' || request.id !== candidate) return failure(409, 'proposal_changed');
        return publish(request.edit, request.source, request, expires);
      }
      if (action !== 'reject' && action !== 'cancel') return failure(409, 'proposal_changed');
      await rm(requestFile);
      return { status: 200, body: { action } };
    }
    if (state.status !== 'pending' && state.status !== 'restricted') return failure(409, 'proposal_changed');
    const expected = state.status === 'restricted' ? state.candidate : state.proposal.candidate;
    if (candidate !== expected) return failure(409, 'proposal_changed');
    if (action === 'reject' || action === 'cancel') {
      await finish(candidate, 'discarded');
      return { status: 200, body: { action } };
    }
    if (state.status === 'restricted') return failure(409, 'proposal_changed');
    const { proposal } = state;
    if (proposal.base !== state.shared.commit) return failure(409, 'revision_changed');
    if (proposal.reasons.length && action === 'retry') return approvalRequired(proposal.requestId);
    if (!proposal.reasons.length && action === 'approve') return failure(409, 'proposal_changed');
    if (action === 'approve') await local('update-ref', attemptRef, candidate);
    const result = await workspace(proposal.base, proposal.source, context => send(context, proposal, expires));
    if (result.status === 200) await finish(candidate, action === 'approve' ? 'approved' : 'automatic');
    return result;
  }

  // Startup must not contact the remote, clear a journal or finish a push.
  try {
    if ((await local('rev-parse', '--is-bare-repository')).trim() !== 'true') throw new RecoveryError('編集');
    await exec('git', ['fsck', '--no-dangling', '--no-progress'], { cwd: repo, env: gitEnv });
    const [pending, approved, attempt, published] = await Promise.all(
      [pendingRef, receiptRef, attemptRef, publishedRef].map(resolveRef)
    );
    // finish() records publication before approval and removes the pending ref last.
    if (pending && pending === approved && published !== pending) throw new RecoveryError('編集');
    if (pending) await visibleDraft(pending);
    for (const commit of new Set([approved, attempt, published])) {
      if (!commit) continue;
      const { info } = await readDraft(commit);
      if ((commit === approved || commit === attempt) && !info.reasons.length) throw new RecoveryError('編集');
      if (commit === published && commit !== pending && info.reasons.length && commit !== approved) {
        throw new RecoveryError('編集');
      }
    }
    const request = await reconcileJournal(true);
    if (request === 'damaged') throw new RecoveryError('編集');
    if (request) await local('cat-file', '-e', `${request.edit.commit}^{commit}`);
  } catch {
    throw new RecoveryError('編集');
  }

  return {
    history, batch,
    inspect: () => serialize(async () => {
      const state = await inspect();
      if (state.status === 'none') state.lastPublished = await resolveRef(publishedRef) || undefined;
      return state;
    }),
    lastApproved: () => resolveRef(receiptRef),
    edit(input: unknown, source: Source) {
      const retry = retrySchema.safeParse(input);
      if (retry.success) return serialize(() => decide(retry.data.retry, 'retry', Infinity)).catch(unavailable);
      const edit = editSchema.safeParse(input);
      if (!edit.success) return Promise.resolve(failure(400, 'invalid_edit'));
      return serialize(() => publish(edit.data, source)).catch(unavailable);
    },
    decide(candidate: string, action: Action, expires: number) {
      return serialize(() => decide(candidate, action, expires)).catch(unavailable);
    },
  };
}
