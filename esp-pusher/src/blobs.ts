// Binary storage for build outputs: R2 when the BUCKET binding exists, otherwise the Durable Object's own
// SQLite storage (free plan, no payment method needed). SQLite values are capped at 2 MB, so blobs are chunked.

const CHUNK = 1_000_000;

export interface BlobInfo { key: string; uploaded: number; size: number }

export class BlobStore {
  constructor(private sql: SqlStorage, private bucket?: R2Bucket) {
    if (!bucket) {
      sql.exec(`CREATE TABLE IF NOT EXISTS blobs (
        key TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL, uploaded INTEGER NOT NULL,
        PRIMARY KEY (key, idx))`);
    }
  }

  get backend(): "r2" | "durable-object" { return this.bucket ? "r2" : "durable-object"; }

  async put(key: string, data: ArrayBuffer | Uint8Array | string): Promise<void> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
    if (this.bucket) { await this.bucket.put(key, bytes); return; }
    const now = Date.now();
    this.sql.exec("DELETE FROM blobs WHERE key = ?", key);
    if (bytes.length === 0) { this.sql.exec("INSERT INTO blobs (key, idx, data, size, uploaded) VALUES (?, 0, ?, 0, ?)", key, new Uint8Array(0), now); return; }
    for (let i = 0, idx = 0; i < bytes.length; i += CHUNK, idx++) {
      this.sql.exec("INSERT INTO blobs (key, idx, data, size, uploaded) VALUES (?, ?, ?, ?, ?)", key, idx, bytes.slice(i, i + CHUNK), bytes.length, now);
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    if (this.bucket) {
      const obj = await this.bucket.get(key);
      return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
    }
    const rows = this.sql.exec<{ data: ArrayBuffer; size: number }>("SELECT data, size FROM blobs WHERE key = ? ORDER BY idx", key).toArray();
    if (!rows.length) return null;
    const out = new Uint8Array(rows[0].size);
    let off = 0;
    for (const r of rows) { const c = new Uint8Array(r.data); out.set(c, off); off += c.length; }
    return out;
  }

  async text(key: string): Promise<string | null> {
    const b = await this.get(key);
    return b ? new TextDecoder().decode(b) : null;
  }

  async list(prefix: string): Promise<BlobInfo[]> {
    if (this.bucket) {
      const out: BlobInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await this.bucket.list({ prefix, cursor, limit: 500 });
        for (const o of page.objects) out.push({ key: o.key, uploaded: o.uploaded.getTime(), size: o.size });
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return out;
    }
    return this.sql.exec<{ key: string; uploaded: number; size: number }>(
      "SELECT key, MAX(uploaded) AS uploaded, MAX(size) AS size FROM blobs WHERE substr(key, 1, ?) = ? GROUP BY key", prefix.length, prefix).toArray();
  }

  async delete(keys: string[]): Promise<void> {
    if (!keys.length) return;
    if (this.bucket) { for (let i = 0; i < keys.length; i += 1000) await this.bucket.delete(keys.slice(i, i + 1000)); return; }
    for (const k of keys) this.sql.exec("DELETE FROM blobs WHERE key = ?", k);
  }

  async deletePrefix(prefix: string): Promise<void> {
    await this.delete((await this.list(prefix)).map((b) => b.key));
  }
}
