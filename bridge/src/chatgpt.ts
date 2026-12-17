import { createHash, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import express from 'express';
import Provider, { errors } from 'oidc-provider';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { oauthStore } from './oauth-store.js';
import { editSchema, retrySchema } from './note-edits.js';

export interface ChatGPTConfig {
  origin: string;
  database: string;
  connectionKey: string;
  redirectUri: string;
}

const scope = 'notes:read';
const writeScope = 'notes:write';
const accountId = 'bridge-connector-owner';
const hash = (value: string) => createHash('sha256').update(value).digest();

type NoteOperation = (input: Record<string, unknown>) => Promise<{ status: number; body: object }>;

export function mountChatGPT(app: express.Express, config: ChatGPTConfig,
  notes: Record<'readNote' | 'listNotes' | 'searchNotes' | 'listLinks' | 'readAttachment' | 'readProposal', NoteOperation>,
  edit?: NoteOperation) {
  const scopes = edit ? [scope, writeScope] : [scope];
  const origin = new URL(config.origin);
  const redirect = new URL(config.redirectUri);
  const loopback = (url: URL) => url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (origin.origin !== config.origin || (origin.protocol !== 'https:' && !loopback(origin))
    || (redirect.protocol !== 'https:' && !loopback(redirect)) || redirect.hash || redirect.username || redirect.password
    || !isAbsolute(config.database) || !/^[a-f0-9]{64}$/.test(config.connectionKey)) {
    throw new Error('ChatGPT 接続設定が不正です');
  }
  const key = hash(config.connectionKey);
  const state = oauthStore(config.database);
  const resource = `${origin.origin}/mcp`;
  const metadata = `${origin.origin}/.well-known/oauth-protected-resource/mcp`;
  const provider = new Provider(origin.origin, {
    adapter: state.adapter,
    jwks: state.jwks,
    cookies: { keys: [state.cookie] },
    clients: [],
    clientAuthMethods: ['none'],
    responseTypes: ['code'],
    scopes: [],
    pkce: { required: () => true },
    extraClientMetadata: {
      properties: ['redirect_uris'],
      validator(_ctx, _key, uris) {
        if (!Array.isArray(uris) || uris.length !== 1 || uris[0] !== config.redirectUri) {
          throw new errors.InvalidClientMetadata('Only the configured redirect URI is permitted');
        }
      },
    },
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    features: {
      devInteractions: { enabled: false },
      registration: { enabled: true },
      revocation: { enabled: true },
      userinfo: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, target) {
          if (target !== resource) throw new errors.InvalidTarget();
          return { audience: resource, scope: scopes.join(' ') };
        },
      },
    },
    ttl: { AccessToken: 3600, AuthorizationCode: 300, Interaction: 600, Session: 86400,
      Grant: 30 * 86400, RefreshToken: 30 * 86400 },
    interactions: { url: (_ctx, details) => `/connect/${details.uid}` },
    findAccount: (_ctx, id) => id === accountId ? { accountId, claims: () => ({ sub: accountId }) } : undefined,
  });
  provider.proxy = true;
  provider.use(async (ctx, next) => {
    await next();
    if (ctx.path.startsWith('/.well-known/') && ctx.body && typeof ctx.body === 'object') {
      Object.assign(ctx.body, { scopes_supported: scopes });
    }
  });

  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => {
    res.json({ resource, authorization_servers: [origin.origin], scopes_supported: scopes, bearer_methods_supported: ['header'] });
  });
  const interaction: express.RequestHandler = async (req, res) => {
    // Browsers also check form-action on the final OAuth redirect.
    res.set('Content-Security-Policy', `default-src 'none'; form-action 'self' ${redirect.origin}; frame-ancestors 'none'`);
    // no-referrer makes browsers send Origin: null on the consent form POST.
    res.set('Referrer-Policy', 'same-origin');
    if (req.method === 'POST' && req.get('Origin') !== origin.origin) { res.sendStatus(403); return; }
    const details = await provider.interactionDetails(req, res).catch(() => undefined);
    const clientId = details?.params.client_id;
    if (!details || details.uid !== req.params.uid || typeof clientId !== 'string' || state.isRevoked(clientId)
      || details.params.redirect_uri !== config.redirectUri) { res.sendStatus(403); return; }
    const canWrite = edit && typeof details.params.scope === 'string' && details.params.scope.split(' ').includes(writeScope);
    if (req.method === 'GET') {
      res.type('html').send(`<!doctype html><html lang="ja"><meta charset="utf-8"><title>ChatGPT 接続</title><h1>ChatGPT にノートと添付ファイルの読み取りを許可${canWrite ? '（ノートの通常編集も許可）' : ''}</h1><p>接続 ID: ${clientId.replace(/[^A-Za-z0-9_-]/g, '')}</p><form method="post"><label>接続用キー <input name="key" type="password" required></label><button>許可する</button></form></html>`);
      return;
    }
    const supplied = req.body?.key;
    if (typeof supplied !== 'string' || !timingSafeEqual(key, hash(supplied))) { res.sendStatus(401); return; }
    const grant = new provider.Grant({ accountId, clientId });
    grant.addResourceScope(resource, canWrite ? scopes.join(' ') : scope);
    await provider.interactionFinished(req, res, {
      login: { accountId }, consent: { grantId: await grant.save() },
    }, { mergeWithLastSubmission: false });
  };
  app.get('/connect/:uid', interaction);
  app.post('/connect/:uid', express.urlencoded({ extended: false, limit: '2kb' }), interaction);

  app.all('/mcp', async (req, res) => {
    if (req.get('Origin') && req.get('Origin') !== origin.origin) { res.sendStatus(403); return; }
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const token = bearer ? await provider.AccessToken.find(bearer).catch(() => undefined) : undefined;
    if (!token || token.accountId !== accountId || !token.clientId || state.isRevoked(token.clientId)
      || ![token.aud].flat().includes(resource) || !token.scope?.split(' ').includes(scope)) {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${metadata}", scope="${scopes.join(' ')}"`).sendStatus(401);
      return;
    }
    const server = new McpServer({ name: 'obsidian-agent-bridge', version: '0.1.0' });
    const register = (name: string, title: string, description: string, inputSchema: z.ZodObject, run: NoteOperation) => {
      server.registerTool(name, { title, description, inputSchema, annotations: { readOnlyHint: true } }, async input => {
        const { status, body } = await run(input);
        return { isError: status !== 200, content: [{ type: 'text', text: JSON.stringify(body) }] };
      });
    };
    register('read_note', 'ノートを読む', '許可された Markdown を読む。分割時は offset=0 と limit から始め、以降は同じ commit を指定する。data は Base64。',
      z.strictObject({ path: z.string(), offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().optional(), commit: z.string().optional() }), notes.readNote);
    register('list_notes', 'ノートの一覧', '読めるノートのパスを一覧にする。返されたパスを read_note に渡せる。',
      z.strictObject({}), notes.listNotes);
    register('search_notes', 'ノートを検索', '大文字小文字を区別せず、パスまたは本文を文字列で検索する。結果は read_note に渡せるパスの一覧。',
      z.strictObject({ q: z.string() }), notes.searchNotes);
    register('list_note_links', '関連ノートの一覧', '指定ノートからたどれるノートのパスを返す。返されたパスを read_note に渡せる。',
      z.strictObject({ path: z.string() }), notes.listLinks);
    server.registerTool('read_attachment', {
      title: '添付ファイルを読む',
      description: '許可された画像、または PDF の指定ページを画像として取得する。path は Vault ルートからのパス。PDF では 1 始まりの page が必要。',
      inputSchema: z.strictObject({ path: z.string(), page: z.number().optional() }),
      annotations: { readOnlyHint: true },
    }, async input => {
      const { status, body } = await notes.readAttachment(input);
      if (status === 200 && 'data' in body && typeof body.data === 'string'
        && 'mimeType' in body && typeof body.mimeType === 'string') {
        const { data, mimeType, ...meta } = body;
        return { isError: false, content: [
          { type: 'text', text: JSON.stringify({ ...meta, mimeType }) },
          { type: 'image', data, mimeType },
        ] };
      }
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
    });
    register('read_proposal', '未公開の変更案を読む', '引数なしで承認待ちの一覧を取得。candidate と path を指定して変更後を読む。分割時は offset と limit を指定。共有状態は read_note で読む。',
      z.strictObject({ path: z.string().optional(), candidate: z.string().optional(),
        offset: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() }), notes.readProposal);
    if (edit && token.scope.split(' ').includes(writeScope)) {
      const write = async (input: Record<string, unknown>) => {
        const { status, body } = await edit(input);
        return { isError: status !== 200, content: [{ type: 'text' as const, text: JSON.stringify(body) }] };
      };
      server.registerTool('edit_notes', {
        title: 'ノートを編集する',
        description: '最新の共有 commit を指定する。置換は UTF-8 バイト位置 [start,end)。merge は path を text 全文に置き換え、from を削除する。move は単独で path から to へ移動・改名し、関連リンクも更新する。link_confirmation_required なら question を本人に尋ねる。approval_required は未公開。revision_changed なら read_proposal で未公開案を確認。base が古ければ read_note と比較し、resolve に candidate を指定して最新版に対するバッチ全体を作り直す。競合の解消には本人承認が必要。',
        inputSchema: editSchema,
      }, write);
      server.registerTool('retry_proposal', {
        title: '未完了の変更案を再送する',
        description: '本人が再送を指示したときだけ、read_proposal の candidate を retry に指定する。承認が必要な案は本人用ページで確認する。',
        inputSchema: retrySchema,
      }, write);
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  app.use(provider.callback());
}
