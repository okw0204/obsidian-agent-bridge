import { isUtf8 } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { gitNotes, MAX_READ_BYTES, NoteReadError } from './git-notes.js';

export interface ReadConfig {
  repo: string;
  branch: string;
  allowedPaths: readonly string[];
  museToken: string;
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
  app.get('/api/note', async (req, res) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    if (!token || !timingSafeEqual(key, tokenHash(token))) {
      res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'unauthorized' });
      return;
    }
    const { path, offset, limit, commit } = req.query;
    let range;
    if (offset !== undefined || limit !== undefined || commit !== undefined) {
      const start = unsigned(offset), length = unsigned(limit);
      const validCommit = typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit);
      if (start === undefined || length === undefined || length === 0 || length > MAX_READ_BYTES
        || (commit === undefined ? start !== 0 : !validCommit)) {
        res.status(400).json({ error: 'invalid_range', maxBytes: MAX_READ_BYTES });
        return;
      }
      range = { offset: start, limit: length, commit: validCommit ? commit : undefined };
    }
    if (!notePath(path) || !allowed.has(path)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    try {
      const { bytes, commit, totalBytes } = await read(path, range);
      const meta = { path, commit, totalBytes };
      if (range) {
        res.json({ ...meta, offset: range.offset, encoding: 'base64', data: bytes.toString('base64') });
      } else if (!isUtf8(bytes)) {
        res.status(422).json({ error: 'invalid_utf8' });
      } else {
        res.json({ ...meta, text: bytes.toString('utf8') });
      }
    } catch (e) {
      if (!(e instanceof NoteReadError)) throw e;
      if (e.status === 413) res.status(413).json({ error: 'range_required', totalBytes: e.totalBytes, maxBytes: MAX_READ_BYTES });
      else if (e.status === 404) res.status(404).json({ error: 'not_found' });
      else if (e.status === 409) res.status(409).json({ error: 'revision_changed' });
      else if (e.status === 416) res.status(416).json({ error: 'range_not_satisfiable' });
      else res.status(503).json({ error: 'shared_state_unavailable' });
    }
  });
  app.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });
  app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: 'internal_error' });
  });
  return app;
}
