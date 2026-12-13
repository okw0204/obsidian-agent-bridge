import { createHash, randomBytes } from 'node:crypto';
import express from 'express';

export interface OwnerConfig {
  origin: string;
  clientId: string;
  clientSecret: string;
  userId: string;
}

const loginLifetime = 10 * 60_000;
const sessionLifetime = 8 * 60 * 60_000;
const nonce = () => randomBytes(32).toString('base64url');

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return;
  const prefix = `${name}=`;
  let value: string | undefined;
  for (const part of header.split(';')) {
    const pair = part.trimStart();
    if (!pair.startsWith(prefix)) continue;
    if (value !== undefined) return;
    value = pair.slice(prefix.length);
  }
  return value;
}

// Both stores have fixed lifetimes, so pruning can stop at the first live entry if there is room.
function remember<T extends { expiresAt: number }>(store: Map<string, T>, limit: number, key: string, value: T) {
  const now = Date.now();
  for (const [id, entry] of store) {
    if (entry.expiresAt > now && store.size < limit) break;
    store.delete(id);
  }
  store.set(key, value);
}

export function ownerRouter(config: OwnerConfig): express.Router {
  const { origin, clientId, clientSecret, userId } = config;
  const url = URL.parse(origin);
  const ownerId = Number(userId);
  if (!url || origin !== url.origin
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    || !clientId.trim() || !clientSecret.trim() || !/^[1-9]\d*$/.test(userId) || !Number.isSafeInteger(ownerId)) {
    throw new Error('承認用のログイン設定が不正です');
  }

  const secure = url.protocol === 'https:';
  // The HTTPS cookie names prevent subdomains from planting cookies on the owner host.
  const loginCookie = secure ? '__Host-oab-owner-login' : 'oab-owner-login';
  const sessionCookie = secure ? '__Host-oab-owner-session' : 'oab-owner-session';
  const cookie = { httpOnly: true, secure, sameSite: 'lax', path: '/' } as const;
  const callback = `${origin}/owner/callback`;
  const pending = new Map<string, { state: string; verifier: string; expiresAt: number }>();
  const sessions = new Map<string, { expiresAt: number }>();
  const router = express.Router();

  router.get('/login', (req, res, next) => {
    if (req.method !== 'GET') return next();
    const browser = nonce();
    const state = nonce();
    const verifier = nonce();
    remember(pending, 256, browser, { state, verifier, expiresAt: Date.now() + loginLifetime });
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callback,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return res.cookie(loginCookie, browser, { ...cookie, maxAge: loginLifetime }).redirect(authorize.href);
  });

  router.get('/callback', async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const { state, code } = req.query;
    const browser = readCookie(req.headers.cookie, loginCookie);
    const login = browser === undefined ? undefined : pending.get(browser);
    if (browser === undefined || !login || login.expiresAt <= Date.now() || state !== login.state) {
      return res.sendStatus(403);
    }
    pending.delete(browser);
    res.clearCookie(loginCookie, cookie);
    if (typeof code !== 'string' || !code) return res.sendStatus(401);

    let profile: unknown;
    try {
      const signal = AbortSignal.timeout(10_000);
      const exchange = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: callback,
          code,
          code_verifier: login.verifier,
        }),
        redirect: 'error',
        signal,
      });
      if (!exchange.ok) return res.sendStatus(401);
      const token: unknown = await exchange.json();
      if (!token || typeof token !== 'object' || !('access_token' in token)
        || typeof token.access_token !== 'string' || !token.access_token) return res.sendStatus(401);
      const identity = await fetch('https://api.github.com/user', {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token.access_token}`,
          'User-Agent': 'obsidian-agent-bridge',
        },
        redirect: 'error',
        signal,
      });
      if (!identity.ok) return res.sendStatus(401);
      profile = await identity.json();
    } catch {
      return res.sendStatus(401);
    }
    if (!profile || typeof profile !== 'object' || !('id' in profile) || profile.id !== ownerId) {
      return res.sendStatus(403);
    }

    const previous = readCookie(req.headers.cookie, sessionCookie);
    if (previous !== undefined) sessions.delete(previous);
    const session = nonce();
    remember(sessions, 64, session, { expiresAt: Date.now() + sessionLifetime });
    return res.cookie(sessionCookie, session, { ...cookie, maxAge: sessionLifetime }).redirect(303, '/owner');
  });

  router.use((req, res, next) => {
    if (req.method === 'POST' && req.get('Origin') !== origin) return res.sendStatus(403);
    const id = readCookie(req.headers.cookie, sessionCookie);
    if (id !== undefined) {
      const session = sessions.get(id);
      if (session && session.expiresAt > Date.now()) {
        res.locals.session = id;
        return next();
      }
    }
    if (req.method === 'GET' && req.path === '/') {
      return res.status(401).type('html').send(`<!doctype html>
<html lang="ja">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>変更案の承認</title></head>
<body><main><h1>変更案の承認</h1><p><a href="/owner/login">GitHub でログイン</a></p></main></body>
</html>`);
    }
    return res.sendStatus(401);
  });
  return router;
}
