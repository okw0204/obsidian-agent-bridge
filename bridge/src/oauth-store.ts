import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, openSync, constants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Adapter, AdapterPayload } from 'oidc-provider';

export function oauthStore(file: string) {
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw new Error('OAuth データベースの権限が不正です');
    }
  } finally { closeSync(fd); }
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS secrets (id INTEGER PRIMARY KEY, jwk TEXT NOT NULL, cookie TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS revoked (client TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS records (
      model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER, PRIMARY KEY (model, id)
    );
  `);
  let secrets = db.prepare('SELECT jwk, cookie FROM secrets WHERE id=1').get();
  if (!secrets) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    db.prepare('INSERT OR IGNORE INTO secrets VALUES (1, ?, ?)').run(
      JSON.stringify({ ...privateKey.export({ format: 'jwk' }), kid: randomBytes(16).toString('hex'), use: 'sig', alg: 'RS256' }),
      randomBytes(32).toString('hex'),
    );
    secrets = db.prepare('SELECT jwk, cookie FROM secrets WHERE id=1').get()!;
  }
  const revoked = db.prepare('SELECT 1 FROM revoked WHERE client=?');
  const isRevoked = (client: string) => !!revoked.get(client);
  const lookup = (row: Record<string, unknown> | undefined): AdapterPayload | undefined => {
    if (!row) return undefined;
    const payload: AdapterPayload = JSON.parse(String(row.payload));
    return typeof payload.clientId === 'string' && isRevoked(payload.clientId) ? undefined : payload;
  };
  class SqliteAdapter implements Adapter {
    constructor(private readonly model: string) {}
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
  return { adapter: SqliteAdapter, jwks: { keys: [JSON.parse(String(secrets.jwk))] }, cookie: String(secrets.cookie), isRevoked,
    revoke(client: string) { db.prepare('INSERT OR IGNORE INTO revoked VALUES (?)').run(client); }, close: () => db.close() };
}
