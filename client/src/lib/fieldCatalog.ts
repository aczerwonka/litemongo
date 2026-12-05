import { api, type ConnectionContext } from './api';
import { inferFields, sampleValues, type FieldMap } from './schema';

/**
 * Field trees inferred from sampled documents (first / last / p25 / p75 / random
 * by _id), cached per connection + db + collection for the session. Feeds
 * autocomplete for collections nobody has documented in the schema registry yet,
 * including code-like values the sample carries (`status`, `covers.code`, …).
 *
 * Values from an explicit deep scan (server-side distinct over chosen fields) are
 * kept here too and win over sampled ones.
 */

export const SAMPLE_DEFAULTS = { first: 10, last: 10, p25: 10, p75: 10, random: 10 };

export interface SampledCatalog {
  fields: FieldMap;
  /** Dotted path -> code-like values seen in the sample, most frequent first. */
  values: Record<string, string[]>;
  /** Dotted path -> share (0..1) of parent objects in the sample that carry the field. */
  coverage: Record<string, number>;
}

const EMPTY: SampledCatalog = { fields: {}, values: {}, coverage: {} };
const cache = new Map<string, Promise<SampledCatalog>>();
const resolved = new Map<string, SampledCatalog>();

const keyOf = (conn: ConnectionContext, db: string, collection: string) => `${conn.uri}\u0000${db}\u0000${collection}`;

/** Sampled catalog, fetched once; resolves to empty on errors (autocomplete must never fail loudly). */
export function sampledCatalog(conn: ConnectionContext, db: string, collection: string): Promise<SampledCatalog> {
  const key = keyOf(conn, db, collection);
  let entry = cache.get(key);
  if (!entry) {
    entry = api
      .sample(conn, { db, collection, ...SAMPLE_DEFAULTS })
      .then((res) => {
        const inferred = inferFields(res.documents);
        const coverage = Object.fromEntries(Object.entries(inferred.coverage).map(([path, share]) => [path.replace(/\[\]/g, ''), share]));
        const catalog = { fields: inferred.fields, values: sampleValues(res.documents), coverage };
        resolved.set(key, catalog);
        return catalog;
      })
      .catch(() => {
        cache.delete(key);
        return EMPTY;
      });
    cache.set(key, entry);
  }
  return entry;
}

/** Sampled field tree, fetched once. */
export function sampledFields(conn: ConnectionContext, db: string, collection: string): Promise<FieldMap> {
  return sampledCatalog(conn, db, collection).then((c) => c.fields);
}

/** Already fetched catalog (synchronous peek), if any. */
export function peekSampledCatalog(conn: ConnectionContext, db: string, collection: string): SampledCatalog | undefined {
  return resolved.get(keyOf(conn, db, collection));
}

/** Already fetched field tree (synchronous peek), if any. */
export function peekSampledFields(conn: ConnectionContext, db: string, collection: string): FieldMap | undefined {
  return resolved.get(keyOf(conn, db, collection))?.fields;
}

// ---------------------------------------------------------------------------
// Deep scan: distinct values of chosen fields (heavy, explicit, session-only)
// ---------------------------------------------------------------------------

export interface DeepScan {
  values: string[];
  /** Distinct values beyond the returned ones exist. */
  hasMore: boolean;
  /** Non-string values found (numbers, dates, …), not offered as completions. */
  skipped: number;
  /** Documents scanned at most. */
  scanCap: number;
  ms: number;
  at: number;
}

const deep = new Map<string, Record<string, DeepScan>>();
const listeners = new Set<() => void>();
let version = 0;

export function deepScans(conn: ConnectionContext, db: string, collection: string): Record<string, DeepScan> {
  return deep.get(keyOf(conn, db, collection)) ?? {};
}

export function setDeepScan(conn: ConnectionContext, db: string, collection: string, path: string, scan: DeepScan | null): void {
  const key = keyOf(conn, db, collection);
  const next = { ...(deep.get(key) ?? {}) };
  if (scan) next[path] = scan;
  else delete next[path];
  deep.set(key, next);
  version += 1;
  for (const l of listeners) l();
}

/** For useSyncExternalStore: changes whenever any deep scan changes. */
export function subscribeDeepScans(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export const deepScanVersion = () => version;

/** Values to offer for a path: deep scan first, then the sample. */
export function knownValues(conn: ConnectionContext, db: string, collection: string): Record<string, string[]> {
  const out: Record<string, string[]> = { ...(peekSampledCatalog(conn, db, collection)?.values ?? {}) };
  for (const [path, scan] of Object.entries(deepScans(conn, db, collection))) out[path] = scan.values;
  return out;
}

/** Collection names per connection + db (for `db.` completion in scripts). */
const collectionsCache = new Map<string, Promise<string[]>>();
export function collectionNames(conn: ConnectionContext, db: string): Promise<string[]> {
  const key = `${conn.uri}\u0000${db}`;
  let entry = collectionsCache.get(key);
  if (!entry) {
    entry = api
      .collections(conn, db)
      .then((r) => r.collections)
      .catch(() => {
        collectionsCache.delete(key);
        return [];
      });
    collectionsCache.set(key, entry);
    // Refresh after a minute so new collections show up.
    setTimeout(() => collectionsCache.delete(key), 60_000);
  }
  return entry;
}
