import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { api, type ConnectionContext } from '../lib/api';
import {
  deepScans,
  deepScanVersion,
  sampledCatalog,
  setDeepScan,
  subscribeDeepScans,
  type DeepScan,
  type SampledCatalog,
} from '../lib/fieldCatalog';
import { childMap, fieldMapOf, flattenFields, mergeFields, withFieldPatch, type FieldDef, type FieldMap } from '../lib/schema';
import { useSchemas, useWorkspaceStore } from '../store/useWorkspaceStore';
import type { EjsonDoc } from '../types';
import { Button, inputClass, toast } from './ui';
import { HelpTip } from './Help';

/** Documents scanned per field at most (the server caps distinct at 100k). */
const CAPS = [10_000, 50_000, 100_000] as const;
/** Distinct values kept per field. */
const VALUE_LIMIT = 500;
/** Fields scanned at the same time. */
const CONCURRENCY = 2;

/**
 * Value suggestions drawer: shows which values autocomplete knows per field
 * (from the sample: first / last / p25 / p75 / random) and runs a deep scan —
 * a server-side distinct with frequency counts — over fields the user picks.
 * Deep scans are heavy, so they only ever run on explicitly chosen fields; their
 * values replace the sampled ones for the session and can be saved as schema codes.
 */
export function ValueScanDrawer({
  conn,
  db,
  collection,
  lastFilter,
  onClose,
}: {
  conn: ConnectionContext;
  db: string;
  collection: string;
  /** Filter of the last run on this collection, if any. */
  lastFilter: EjsonDoc | undefined;
  onClose: () => void;
}) {
  const schemas = useSchemas();
  const updateSchema = useWorkspaceStore((s) => s.updateSchema);
  const documented = fieldMapOf(schemas[collection]);
  const [catalog, setCatalog] = useState<SampledCatalog | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cap, setCap] = useState<number>(CAPS[0]);
  const [useFilter, setUseFilter] = useState(false);
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  useSyncExternalStore(subscribeDeepScans, deepScanVersion);
  const scans = deepScans(conn, db, collection);

  useEffect(() => {
    let live = true;
    void sampledCatalog(conn, db, collection).then((c) => live && setCatalog(c));
    return () => {
      live = false;
    };
  }, [conn, db, collection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const merged = useMemo(() => (catalog ? mergeFields(documented, catalog.fields).fields : documented), [catalog, documented]);
  // Leaves only (scalars and arrays of scalars): sub-documents have no values of their own.
  const fields = useMemo(
    () =>
      flattenFields(merged)
        .filter((f) => f.mongoPath !== '_id' && f.def.type !== 'object' && !childMap(f.def))
        .filter((f) => !query || f.mongoPath.toLowerCase().includes(query.toLowerCase())),
    [merged, query],
  );

  const toggle = (path: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const scan = async () => {
    const paths = [...selected];
    const filter = useFilter && lastFilter ? lastFilter : {};
    setRunning(new Set(paths));
    const queue = [...paths];
    let failed = 0;
    const worker = async () => {
      for (let path = queue.shift(); path; path = queue.shift()) {
        try {
          const res = await api.distinct(conn, { db, collection, field: path, filter, sampleLimit: cap, limit: VALUE_LIMIT });
          const values = res.values.map((v) => v.value).filter((v): v is string => typeof v === 'string');
          const result: DeepScan = {
            values,
            hasMore: res.hasMore,
            skipped: res.values.length - values.length,
            scanCap: res.sampleLimit,
            ms: res.ms,
            at: Date.now(),
          };
          setDeepScan(conn, db, collection, path, result);
        } catch (err) {
          failed += 1;
          toast(`${path}: ${(err as Error).message}`, 'error');
        } finally {
          setRunning((s) => {
            const next = new Set(s);
            next.delete(path as string);
            return next;
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, paths.length) }, worker));
    if (!failed) toast(`Scanned ${paths.length} field${paths.length === 1 ? '' : 's'} — values now in autocomplete`);
    setSelected(new Set());
  };

  /** Save the deep-scanned values as documented codes (schema `enum`). */
  const saveCodes = (key: string[], values: string[]) => {
    updateSchema(collection, (s) => ({ ...s, coreFields: withCodes(fieldMapOf(s), merged, key, values) }));
    toast(`Saved ${values.length} code${values.length === 1 ? '' : 's'} to ${key.join('.')}`);
  };

  return (
    <aside
      aria-label={`Value suggestions for ${collection}`}
      className="fixed top-0 right-0 bottom-0 z-40 flex w-[520px] max-w-full flex-col border-l border-zinc-700 bg-zinc-900 shadow-2xl"
    >
      <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3">
        <h2 className="text-base font-semibold">Value suggestions</h2>
        <HelpTip id="values" />
        <span className="truncate font-mono text-sm text-zinc-400">
          {db}.{collection}
        </span>
        <Button variant="ghost" className="ml-auto" onClick={onClose} aria-label="Close">
          ✕
        </Button>
      </div>
      <p className="border-b border-zinc-800 px-4 py-2 text-xs text-zinc-500">
        Autocomplete offers code-like values from a sample (first / last 10 by _id, 10 around p25 and p75, 10 random).
        Pick fields and run a <b className="text-zinc-300">deep scan</b> (distinct over the collection) to get every value — it is
        heavy, so only for the fields you choose.
      </p>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-4 py-2 text-sm">
        <input className={`${inputClass} w-40 py-0.5`} placeholder="Filter fields…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="flex items-center gap-1 text-xs text-zinc-400" title="Documents scanned per field at most">
          Scan cap
          <select className={`${inputClass} py-0.5 text-xs`} value={cap} onChange={(e) => setCap(Number(e.target.value))}>
            {CAPS.map((c) => (
              <option key={c} value={c}>
                {c.toLocaleString()} docs
              </option>
            ))}
          </select>
        </label>
        <label
          className={`flex items-center gap-1 text-xs ${lastFilter ? 'text-zinc-400' : 'text-zinc-600'}`}
          title={lastFilter ? 'Only documents matching the filter of the last run' : 'Run a query first'}
        >
          <input type="checkbox" disabled={!lastFilter} checked={useFilter && !!lastFilter} onChange={(e) => setUseFilter(e.target.checked)} />
          last filter
        </label>
        <Button variant="primary" className="ml-auto" disabled={selected.size === 0 || running.size > 0} onClick={() => void scan()}>
          {running.size > 0 ? `Scanning ${running.size}…` : `⌕ Deep scan ${selected.size || ''}`}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!catalog && <div className="p-4 text-sm text-zinc-500">Sampling…</div>}
        <ul className="divide-y divide-zinc-800/70">
          {fields.map((f) => {
            const deep = scans[f.mongoPath];
            const sampled = catalog?.values[f.mongoPath];
            const values = deep?.values ?? sampled ?? [];
            const busy = running.has(f.mongoPath);
            return (
              <li key={f.mongoPath} className="px-4 py-1.5">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={selected.has(f.mongoPath)} disabled={busy} onChange={() => toggle(f.mongoPath)} />
                  <span className="font-mono text-zinc-200">{f.mongoPath}</span>
                  {f.def.type && <span className="text-xs text-zinc-500">{f.def.type}</span>}
                  <span className="ml-auto text-xs text-zinc-500">
                    {busy
                      ? 'scanning…'
                      : deep
                        ? `deep: ${deep.values.length}${deep.hasMore ? '+' : ''} values · ${deep.ms} ms${deep.skipped ? ` · ${deep.skipped} non-text` : ''}`
                        : sampled
                          ? `sample: ${sampled.length}`
                          : f.def.enum?.length
                            ? `${f.def.enum.length} codes`
                            : ''}
                  </span>
                </label>
                {values.length > 0 && (
                  <div className="mt-1 flex flex-wrap items-center gap-1 pl-6">
                    {values.slice(0, 12).map((v) => (
                      <span key={v} className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                        {v}
                      </span>
                    ))}
                    {values.length > 12 && <span className="text-[11px] text-zinc-500">+{values.length - 12}</span>}
                    {deep && deep.values.length > 0 && (
                      <>
                        <button
                          type="button"
                          className="ml-auto text-[11px] text-emerald-400 hover:text-emerald-300"
                          title="Document these values as the field's codes (schema enum in litemongo.config.json)"
                          onClick={() => saveCodes(f.key, deep.values)}
                        >
                          → schema codes
                        </button>
                        <button
                          type="button"
                          className="text-[11px] text-zinc-500 hover:text-zinc-300"
                          title="Forget the deep scan (back to sampled values)"
                          onClick={() => setDeepScan(conn, db, collection, f.mongoPath, null)}
                        >
                          ✕
                        </button>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="border-t border-zinc-800 px-4 py-2 text-xs text-zinc-500">
        {fields.length} field{fields.length === 1 ? '' : 's'} · {Object.keys(scans).length} deep-scanned (kept for this session)
      </div>
    </aside>
  );
}

/**
 * Documented tree with `enum` set on the field at `key`. Undocumented ancestors
 * are added with the type the sample saw (no siblings), so saving codes does not
 * pull every sampled field into the schema.
 */
function withCodes(documented: FieldMap, merged: FieldMap, key: string[], values: string[]): FieldMap {
  const root: FieldMap = structuredClone(documented);
  let doc: FieldMap = root;
  let seen: FieldMap | undefined = merged;
  key.forEach((segment, i) => {
    const seenDef: FieldDef | undefined = seen?.[segment];
    const last = i === key.length - 1;
    if (!doc[segment]) doc[segment] = seenDef?.type ? { type: seenDef.type } : last ? {} : { type: 'object' };
    if (last) return;
    const def = doc[segment] as FieldDef;
    doc = def.type === 'array' ? (def.items ??= {}) : (def.fields ??= {});
    seen = childMap(seenDef);
  });
  return withFieldPatch(root, key, { enum: values });
}
