import { isUtf8 } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { gitNotes, markdownPath, MAX_LINK_SOURCE_BYTES, MAX_READ_BYTES, NoteReadError, safePath, type ByteRange, type NotePaths, type NoteSnapshot } from './git-notes.js';
import { mountChatGPT, type ChatGPTConfig } from './chatgpt.js';
import { relatedPaths } from './note-links.js';
import { noteEdits } from './note-edits.js';
import type { isolatedMove } from './isolated-move.js';
import { mountOwner } from './owner.js';
import type { OwnerConfig } from './owner-login.js';
import { attachmentType, readAttachmentImage } from './attachments.js';

export interface ReadConfig {
  repo: string;
  branch: string;
  allowedPaths: NotePaths;
  runMove?: typeof isolatedMove;
  allowedAttachments?: readonly string[];
  museToken: string;
  museWriteToken?: string;
  chatgpt?: ChatGPTConfig;
  chatgptWrite?: boolean;
  owner?: OwnerConfig;
}

function unsigned(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

// Compare fixed-size values independent of the length of the supplied token.
const tokenHash = (token: string) => createHash('sha256').update(token).digest();

export async function createApp(config: ReadConfig) {
  const attachmentPaths = config.allowedAttachments === undefined ? [] : config.allowedAttachments;
  const bearerPattern = /^[A-Za-z0-9._~+\/=-]{32,}$/;
  if (!config.repo || !config.branch || !bearerPattern.test(config.museToken)
    || (config.museWriteToken !== undefined && (!bearerPattern.test(config.museWriteToken)
      || config.museWriteToken === config.museToken || config.museWriteToken === config.chatgpt?.connectionKey))
    || (config.allowedPaths !== 'all-markdown' && (!Array.isArray(config.allowedPaths) || !config.allowedPaths.every(markdownPath)))
    || !Array.isArray(attachmentPaths) || !attachmentPaths.every(path => safePath(path) && attachmentType(path))) {
    throw new Error('読み取り設定が不正です');
  }
  const explicit = config.allowedPaths === 'all-markdown' ? undefined : new Set(config.allowedPaths);
  const allowedPaths = explicit ? [...explicit] : 'all-markdown';
  const attachments = new Set(attachmentPaths);
  const allowedNote = (path: unknown): path is string => explicit
    ? typeof path === 'string' && explicit.has(path) : markdownPath(path);
  const key = tokenHash(config.museToken);
  const writeKey = config.museWriteToken === undefined ? undefined : tokenHash(config.museWriteToken);
  const snapshot = gitNotes(config.repo, config.branch);
  const edits = await noteEdits(config.repo, config.branch, { has: allowedNote, paths: allowedPaths }, snapshot, config.runMove, [...attachments]);
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  const withSnapshot = async (run: (view: NoteSnapshot) => Promise<{ status: number; body: object }>, pinned?: string) => {
    try {
      return await run(await snapshot(pinned));
    } catch (e) {
      if (!(e instanceof NoteReadError)) throw e;
      const errors = { 413: 'range_required', 404: 'not_found', 409: 'revision_changed', 416: 'range_not_satisfiable', 503: 'shared_state_unavailable' };
      const details = e.status === 413 ? { totalBytes: e.totalBytes, maxBytes: MAX_READ_BYTES } : {};
      return { status: e.status, body: { error: errors[e.status], ...details } };
    }
  };
  const readNote = async ({ path, offset, limit, commit }: Record<string, unknown>, pinned?: string) => {
    let range: ByteRange | undefined;
    if (offset !== undefined || limit !== undefined || commit !== undefined) {
      const start = typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : unsigned(offset);
      const length = typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 ? limit : unsigned(limit);
      const validCommit = typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit);
      if (start === undefined || length === undefined || length === 0 || length > MAX_READ_BYTES
        || (commit === undefined ? start !== 0 : !validCommit)) {
        return { status: 400, body: { error: 'invalid_range', maxBytes: MAX_READ_BYTES } };
      }
      range = { offset: start, limit: length, commit: validCommit ? commit : undefined };
    }
    if (!allowedNote(path)) {
      return { status: 404, body: { error: 'not_found' } };
    }
    return withSnapshot(async ({ commit, read }) => {
      const { bytes, totalBytes } = await read(path, range);
      const meta = { path, commit, totalBytes };
      if (range) {
        return { status: 200, body: { ...meta, offset: range.offset, encoding: 'base64', data: bytes.toString('base64') } };
      }
      if (!isUtf8(bytes)) return { status: 422, body: { error: 'invalid_utf8' } };
      return { status: 200, body: { ...meta, text: bytes.toString('utf8') } };
    }, pinned);
  };
  const readProposal = async ({ path, candidate, offset, limit }: Record<string, unknown>) => {
    const state = await edits.inspect().catch(() => undefined);
    if (!state) return { status: 503, body: { error: 'proposal_unavailable' } };
    if (state.status === 'restricted') return { status: 200, body: { status: 'restricted' } };
    if (path === undefined && candidate === undefined) {
      return { status: 200, body: state.status === 'pending' ? { status: 'pending', ...state.proposal } : state };
    }
    if (state.status !== 'pending') return { status: 409, body: { error: 'proposal_changed' } };
    const proposal = state.proposal.candidate === candidate ? state.proposal : state.proposal.original;
    if (!proposal || proposal.candidate !== candidate) return { status: 409, body: { error: 'proposal_changed' } };
    if (!allowedNote(path) || !proposal.paths.includes(path)) return { status: 404, body: { error: 'not_found' } };
    const range = offset === undefined && limit === undefined ? {} : { offset, limit, commit: candidate };
    const result = await readNote({ path, ...range }, candidate);
    if (result.status !== 200 && result.status !== 404) return result;
    const content = result.status === 404 ? { deleted: true } : result.body;
    return { status: 200, body: { status: 'pending', candidate, path, ...content } };
  };
  const discover = (query?: string) => withSnapshot(async ({ commit, entries, search }) => {
    const paths = [...(await entries(allowedPaths)).keys()].sort();
    if (query === undefined) return { status: 200, body: { commit, paths } };
    const needle = query.toLowerCase();
    const byPath = (path: string) => path.toLowerCase().includes(needle);
    const matches = await search(paths.filter(path => !byPath(path)), query);
    return { status: 200, body: { commit, paths: paths.filter(path => byPath(path) || matches.has(path)) } };
  });
  const listNotes = () => discover();
  const searchNotes = async ({ q }: Record<string, unknown>) => {
    if (typeof q !== 'string' || !q.isWellFormed() || !q.trim() || /[\x00-\x1f\x7f]/.test(q) || q.length > 256) {
      return { status: 400, body: { error: 'invalid_query' } };
    }
    return discover(q.trim());
  };
  const listLinks = async ({ path }: Record<string, unknown>) => {
    if (!allowedNote(path)) return { status: 404, body: { error: 'not_found' } };
    return withSnapshot(async ({ commit, entries, readForLinks }) => {
      const visible = await entries(allowedPaths);
      const oid = visible.get(path);
      if (!oid) throw new NoteReadError(404);
      const { bytes, totalBytes } = await readForLinks(oid);
      if (!bytes) return { status: 413, body: { error: 'link_source_too_large', totalBytes, maxBytes: MAX_LINK_SOURCE_BYTES } };
      if (!isUtf8(bytes)) return { status: 422, body: { error: 'invalid_utf8' } };
      return { status: 200, body: { commit, paths: relatedPaths(path, bytes.toString('utf8'), visible) } };
    });
  };
  const readAttachment = async ({ path, page }: Record<string, unknown>) => {
    if (typeof path !== 'string' || !attachments.has(path)) {
      return { status: 404, body: { error: 'not_found' } };
    }
    return withSnapshot(async view => {
      const oid = (await view.entries([path])).get(path);
      const type = attachmentType(path);
      if (!oid || !type) throw new NoteReadError(404);
      const pageNumber = typeof page === 'number' ? page : unsigned(page);
      if (type === 'application/pdf'
        ? pageNumber === undefined || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 2_147_483_647
        : page !== undefined) {
        return { status: 400, body: { error: 'invalid_page' } };
      }
      const image = await readAttachmentImage(view, oid, type, pageNumber);
      if ('error' in image) return { status: image.status, body: { error: image.error } };
      return { status: 200, body: { path, commit: view.commit, page: pageNumber, ...image } };
    });
  };
  const museAuth: express.RequestHandler = (req, res, next) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const hash = token ? tokenHash(token) : undefined;
    const canWrite = !!(hash && writeKey && timingSafeEqual(writeKey, hash));
    if (!hash || (!timingSafeEqual(key, hash) && !canWrite)) {
      res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'unauthorized' });
      return;
    }
    res.locals.canWrite = canWrite;
    next();
  };
  for (const [route, run] of [
    ['/api/note', readNote], ['/api/notes', listNotes],
    ['/api/notes/search', searchNotes], ['/api/note/links', listLinks],
    ['/api/attachment', readAttachment], ['/api/proposal', readProposal],
  ] as const) {
    app.get(route, museAuth, async (req, res) => {
      const { status, body } = await run(req.query);
      res.status(status).json(body);
    });
  }
  app.post('/api/notes/edit', museAuth, (_req, res, next) => {
    if (!res.locals.canWrite) { res.status(403).json({ error: 'write_forbidden' }); return; }
    next();
  }, express.json({ limit: '1mb' }), async (req, res) => {
    const { status, body } = await edits.edit(req.body, 'muse');
    res.status(status).json(body);
  });
  if (config.owner) {
    if ([config.museToken, config.museWriteToken, config.chatgpt?.connectionKey].includes(config.owner.clientSecret)) {
      throw new Error('本人用ログインには別の秘密値が必要です');
    }
    mountOwner(app, config.owner, edits, snapshot);
  }
  if (config.chatgpt) mountChatGPT(app, config.chatgpt, { readNote, listNotes, searchNotes, listLinks, readAttachment, readProposal },
    config.chatgptWrite ? input => edits.edit(input, 'chatgpt') : undefined);
  app.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err) {
      if (err.type === 'entity.too.large') { res.status(413).json({ error: 'edit_too_large' }); return; }
      if (err.type === 'entity.parse.failed') { res.status(400).json({ error: 'invalid_edit' }); return; }
    }
    res.status(500).json({ error: 'internal_error' });
  });
  return app;
}
