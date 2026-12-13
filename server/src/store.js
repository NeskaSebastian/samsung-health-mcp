// Magazyn danych w Cloudflare D1 (SQLite) dla paczek z aplikacji "HC Webhook"
// (https://github.com/mcnaveen/health-connect-webhook).
//
// Paczka: { timestamp, app_version, timezone, <typ>: [...rekordy], deleted: [{type, id}] }.
// Rekord ma klucz metadata.id (rekordy surowe) albo czas (agregaty godzinowe/dzienne),
// więc ponowne wysłanie zastępuje stary wpis zamiast go dublować.

// Gęste serie (próbki co minutę) – trzymamy tylko ostatnie N dni.
const DENSE_TYPES = ["heart_rate", "heart_rate_variability", "oxygen_saturation", "respiratory_rate", "skin_temperature"];
const DENSE_RETENTION_DAYS = 120;
const ENVELOPE_KEYS = new Set(["timestamp", "app_version", "timezone", "deleted"]);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS records (
     type TEXT NOT NULL, rkey TEXT NOT NULL, date TEXT NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY (type, rkey))`,
  `CREATE INDEX IF NOT EXISTS idx_records_type_date ON records (type, date)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
];

/** Czas rekordu (ISO z offsetem): początek przedziału albo moment pomiaru. */
export function recordTime(r) {
  return r.start_time ?? r.time ?? r.session_end_time ?? null;
}

/** Data lokalna YYYY-MM-DD. HC Webhook domyślnie pisze czasy w strefie telefonu
 *  (np. 2026-12-12T08:15:00+01:00), więc pierwsze 10 znaków to data lokalna.
 *  Sen przypisujemy do dnia przebudzenia. */
export function recordDate(r) {
  const t = r.session_end_time ?? recordTime(r);
  return t ? String(t).slice(0, 10) : null;
}

function recordKey(r) {
  return r.metadata?.id ? `id:${r.metadata.id}` : `t:${recordTime(r)}|${r.end_time ?? ""}`;
}

/** Typ z listy usunięć w postaci klucza paczki (np. "weight", "heart_rate").
 *  Akceptuje też inne zapisy: "WEIGHT", "Weight", "WeightRecord", "HeartRate", "heart-rate". */
export function normalizeType(t) {
  return String(t)
    .trim()
    .replace(/Record$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

function slim(r) {
  if (!r.metadata) return r;
  const { metadata, ...rest } = r;
  return { ...rest, source: metadata.data_origin, ...(metadata.id ? { id: metadata.id } : {}) };
}

export class D1Store {
  constructor(db) {
    this.db = db;
  }

  async init() {
    await this.db.batch(SCHEMA.map((s) => this.db.prepare(s)));
  }

  async ingest(payload) {
    const counts = {};
    const stmts = [];
    const upsert = this.db.prepare(
      `INSERT INTO records (type, rkey, date, ts, data) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (type, rkey) DO UPDATE SET date = excluded.date, ts = excluded.ts, data = excluded.data`,
    );
    for (const [type, items] of Object.entries(payload)) {
      if (ENVELOPE_KEYS.has(type) || !Array.isArray(items) || !/^[a-z0-9_]{1,64}$/.test(type)) continue;
      let n = 0;
      for (const r of items) {
        if (!r || typeof r !== "object") continue;
        const t = recordTime(r);
        const ts = Date.parse(t);
        if (!t || Number.isNaN(ts)) continue;
        stmts.push(upsert.bind(type, recordKey(r), recordDate(r), ts, JSON.stringify(slim(r))));
        n++;
      }
      counts[type] = n;
    }
    const deletions = [];
    if (Array.isArray(payload.deleted)) {
      for (const d of payload.deleted) {
        if (d?.type && d?.id) deletions.push({ rawType: String(d.type), type: normalizeType(d.type), id: String(d.id) });
      }
      counts.deleted = payload.deleted.length;
    }
    const cutoff = new Date(Date.now() - DENSE_RETENTION_DAYS * 86400000).toISOString().slice(0, 10);
    stmts.push(
      this.db
        .prepare(`DELETE FROM records WHERE type IN (${DENSE_TYPES.map(() => "?").join(",")}) AND date < ?`)
        .bind(...DENSE_TYPES, cutoff),
    );
    const setMeta = this.db.prepare(`INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT (k) DO UPDATE SET v = excluded.v`);
    stmts.push(setMeta.bind("lastSync", new Date().toISOString()));
    if (payload.app_version) stmts.push(setMeta.bind("appVersion", String(payload.app_version)));
    if (payload.timezone) stmts.push(setMeta.bind("timezone", String(payload.timezone)));

    for (let i = 0; i < stmts.length; i += 400) await this.db.batch(stmts.slice(i, i + 400));

    // Usunięcia osobno, po zapisach, żeby wiedzieć, ile rekordów faktycznie usunięto.
    if (deletions.length) {
      const del = this.db.prepare(`DELETE FROM records WHERE type = ?1 AND rkey = ?2`);
      let removed = 0;
      for (let i = 0; i < deletions.length; i += 400) {
        const res = await this.db.batch(deletions.slice(i, i + 400).map((d) => del.bind(d.type, `id:${d.id}`)));
        removed += res.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
      }
      counts.deletedRemoved = removed;
      // Do logów: co przyszło (pierwsze 50), żeby dało się sprawdzić format z HC Webhook.
      counts.deletedItems = deletions.slice(0, 50).map((d) => ({ type: d.rawType, id: d.id }));
    }
    return counts;
  }

  async meta() {
    const { results } = await this.db.prepare(`SELECT k, v FROM meta`).all();
    const m = Object.fromEntries(results.map((r) => [r.k, r.v]));
    return { lastSync: m.lastSync ?? null, appVersion: m.appVersion ?? null, timezone: m.timezone ?? null };
  }

  async types() {
    const { results } = await this.db.prepare(`SELECT type, COUNT(*) AS n FROM records GROUP BY type ORDER BY type`).all();
    return Object.fromEntries(results.map((r) => [r.type, r.n]));
  }

  /** Rekordy typu z zakresu dat lokalnych [from, to] (włącznie), rosnąco po czasie. */
  async list(type, from, to) {
    const { results } = await this.db
      .prepare(`SELECT data FROM records WHERE type = ?1 AND date >= ?2 AND date <= ?3 ORDER BY ts`)
      .bind(type, from, to)
      .all();
    return results.map((r) => JSON.parse(r.data));
  }

  async latest(type) {
    const row = await this.db.prepare(`SELECT data FROM records WHERE type = ?1 ORDER BY ts DESC LIMIT 1`).bind(type).first();
    return row ? JSON.parse(row.data) : null;
  }
}
