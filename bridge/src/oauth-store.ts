import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, openSync, constants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Adapter, AdapterPayload } from 'oidc-provider';
import { RecoveryError } from './recovery.js';

export const validClientId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);

function openDatabase(file: string, initialize: boolean) {
  const flags = initialize ? constants.O_CREAT | constants.O_EXCL : 0;
  const fd = openSync(file, flags | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw new Error('OAuth データベースの権限が不正です');
    }
  } finally { closeSync(fd); }
  return new DatabaseSync(file, { timeout: 5000 });
}

export function initChatGPT(file: string) {
  let db;
  try {
    db = openDatabase(file, true);
    db.exec(`
      BEGIN;
      CREATE TABLE secrets (id INTEGER PRIMARY KEY, jwk TEXT NOT NULL, cookie TEXT NOT NULL);
      CREATE TABLE revoked (client TEXT PRIMARY KEY);
      CREATE TABLE records (
        model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER, PRIMARY KEY (model, id)
      );
    `);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    db.prepare('INSERT INTO secrets VALUES (1, ?, ?)').run(
      JSON.stringify({ ...privateKey.export({ format: 'jwk' }), kid: randomBytes(16).toString('hex'), use: 'sig', alg: 'RS256' }),
      randomBytes(32).toString('hex'),
    );
    db.exec('COMMIT');
  } catch {
    throw new RecoveryError('OAuth');
  } finally {
    db?.close();
  }
}

export function oauthStore(file: string) {
  let db;
  try {
    db = openDatabase(file, false);
    return loadStore(db);
  } catch {
    db?.close();
    throw new RecoveryError('OAuth');
  }
}

function loadStore(db: DatabaseSync) {
  const secrets = db.prepare('SELECT jwk, cookie FROM secrets WHERE id=1').get();
  if (!secrets || !/^[a-f0-9]{64}$/.test(String(secrets.cookie))
    || db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
    throw new RecoveryError('OAuth');
  }
  const jwk = JSON.parse(String(secrets.jwk));
  if (jwk.kty !== 'RSA' || jwk.use !== 'sig' || jwk.alg !== 'RS256' || !jwk.kid) throw new RecoveryError('OAuth');
  createPrivateKey({ key: jwk, format: 'jwk' });
  for (const { client } of db.prepare('SELECT client FROM revoked').iterate()) {
    if (!validClientId(client)) throw new RecoveryError('OAuth');
  }
  const registered = db.prepare("SELECT 1 FROM records WHERE model='Client' AND id=? AND expires IS NULL");
  // Dynamic client registrations use OAuth metadata; other models store their own kind and jti.
  for (const { model, id, payload, expires } of db.prepare('SELECT model, id, payload, expires FROM records').iterate()) {
    if (!model || !id || typeof payload !== 'string' || (expires !== null && !Number.isSafeInteger(expires))) {
      throw new RecoveryError('OAuth');
    }
    const record = JSON.parse(payload);
    if (model === 'Client') {
      if (!validClientId(id) || record.client_id !== id || record.token_endpoint_auth_method !== 'none'
        || !Array.isArray(record.redirect_uris) || record.redirect_uris.length !== 1
        || typeof record.redirect_uris[0] !== 'string') throw new RecoveryError('OAuth');
      continue;
    }
    if (record.kind !== model || record.jti !== id) throw new RecoveryError('OAuth');
    if (model === 'AccessToken' || model === 'RefreshToken' || model === 'AuthorizationCode') {
      if (!validClientId(record.clientId) || !registered.get(record.clientId)) throw new RecoveryError('OAuth');
    }
  }
  const revoked = db.prepare('SELECT 1 FROM revoked WHERE client=?');
  const isRevoked = (client: string) => !!revoked.get(client);
  const lookup = (row: Record<string, unknown> | undefined): AdapterPayload | undefined => {
    if (!row) return undefined;
    const payload: AdapterPayload = JSON.parse(String(row.payload));
    return typeof payload.clientId === 'string' && isRevoked(payload.clientId) ? undefined : payload;
  };
  class SqliteAdapter implements Adapter {
    constructor(private readonly model: string) { }
    async upsert(id: string, payload: AdapterPayload, ttl?: number) {
      db.prepare('DELETE FROM records WHERE expires <= ?').run(Date.now());
      db.prepare('INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?)').run(
        this.model, id, JSON.stringify(payload), ttl === undefined ? null : Date.now() + ttl * 1000,
      );
    }
    async find(id: string) {
      if (this.model === 'Client' && isRevoked(id)) return undefined;
      return lookup(db.prepare('SELECT payload FROM records WHERE model=? AND id=? AND (expires IS NULL OR expires>?)').get(this.model, id, Date.now()));
    }
    async findByUid(uid: string) {
      return lookup(db.prepare("SELECT payload FROM records WHERE model=? AND json_extract(payload,'$.uid')=? AND (expires IS NULL OR expires>?)").get(this.model, uid, Date.now()));
    }
    async findByUserCode() { return undefined; }
    async consume(id: string) {
      db.prepare("UPDATE records SET payload=json_set(payload,'$.consumed',?) WHERE model=? AND id=?").run(Math.floor(Date.now() / 1000), this.model, id);
    }
    async destroy(id: string) { db.prepare('DELETE FROM records WHERE model=? AND id=?').run(this.model, id); }
    async revokeByGrantId(id: string) {
      db.prepare("DELETE FROM records WHERE model=? AND json_extract(payload,'$.grantId')=?").run(this.model, id);
    }
  }
  return {
    adapter: SqliteAdapter, jwks: { keys: [jwk] }, cookie: String(secrets.cookie), isRevoked,
    revoke(client: string) { db.prepare('INSERT OR IGNORE INTO revoked VALUES (?)').run(client); }, close: () => db.close()
  };
}
