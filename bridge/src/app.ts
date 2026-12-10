import { isUtf8 } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { gitNotes, MAX_READ_BYTES, NoteReadError } from './git-notes.js';
import { mountChatGPT, type ChatGPTConfig } from './chatgpt.js';

export interface ReadConfig {
  repo: string;
  branch: string;
  allowedPaths: readonly string[];
  museToken: string;
  chatgpt?: ChatGPTConfig;
}

function notePath(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && /\.md$/i.test(value) && !/[\\:\x00-\x1f\x7f]/.test(value)
    && value.split('/').every(part => part !== '' && !part.startsWith('.'));
}

function unsigned(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

// Compare fixed-size values independent of the length of the supplied token.
const tokenHash = (token: string) => createHash('sha256').update(token).digest();

export function createApp(config: ReadConfig) {
  if (!config.repo || !config.branch || !/^[A-Za-z0-9._~+\/=-]{32,}$/.test(config.museToken)
    || !Array.isArray(config.allowedPaths) || !config.allowedPaths.every(notePath)) {
    throw new Error('読み取り設定が不正です');
  }
  const allowed = new Set(config.allowedPaths);
  const key = tokenHash(config.museToken);
  const read = gitNotes(config.repo, config.branch);
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  const readNote = async ({ path, offset, limit, commit }: Record<string, unknown>) => {
    let range;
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
    if (!notePath(path) || !allowed.has(path)) {
      return { status: 404, body: { error: 'not_found' } };
    }
    try {
      const { bytes, commit, totalBytes } = await read(path, range);
      const meta = { path, commit, totalBytes };
      if (range) {
        return { status: 200, body: { ...meta, offset: range.offset, encoding: 'base64', data: bytes.toString('base64') } };
      }
      if (!isUtf8(bytes)) return { status: 422, body: { error: 'invalid_utf8' } };
      return { status: 200, body: { ...meta, text: bytes.toString('utf8') } };
    } catch (e) {
      if (!(e instanceof NoteReadError)) throw e;
      const errors = { 413: 'range_required', 404: 'not_found', 409: 'revision_changed', 416: 'range_not_satisfiable', 503: 'shared_state_unavailable' };
      const details = e.status === 413 ? { totalBytes: e.totalBytes, maxBytes: MAX_READ_BYTES } : {};
      return { status: e.status, body: { error: errors[e.status], ...details } };
    }
  };
  app.get('/api/note', async (req, res) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    if (!token || !timingSafeEqual(key, tokenHash(token))) {
      res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'unauthorized' });
      return;
    }
    const { status, body } = await readNote(req.query);
    res.status(status).json(body);
  });
  if (config.chatgpt) mountChatGPT(app, config.chatgpt, readNote);
  app.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });
  app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: 'internal_error' });
  });
  return app;
}
