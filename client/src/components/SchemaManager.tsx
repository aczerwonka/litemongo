import { Fragment, useMemo, useState } from 'react';
import { useCollectionNames } from '../hooks/useCollectionInfo';
import { api, defaultDbFromUri } from '../lib/api';
import { SAMPLE_DEFAULTS } from '../lib/fieldCatalog';
import {
  childMap,
  FIELD_TYPES,
  fieldMapOf,
  flattenFields,
  inferFields,
  isUnderPath,
  mergeFields,
  withField,
  withFieldPatch,
  withoutField,
  withCodes,
  withSampledEnums,
  type FieldDef,
  type FieldMap,
  type FlatField,
} from '../lib/schema';
import { contextFor, useProfile } from '../store/useConnectionStore';
import { useActiveTab } from '../store/useTabStore';
import { useUiStore } from '../store/useUiStore';
import { ENV_STYLES, useConnectionStore } from '../store/useConnectionStore';
import {
  autoScope,
  connectionKey,
  connectionsWith,
  scopeSchemas,
  useActiveConnectionId,
  useSchemas,
  useWorkspaceStore,
  type SchemaScope,
} from '../store/useWorkspaceStore';
import type { CollectionSchema } from '../types';
import { Button, inputClass, Modal, toast, useServerInfo } from './ui';
import { HelpTip } from './Help';
import { ImportSchemaDialog, ShareSchemaDialog } from './SchemaShare';

/**
 * Schema Manager: documents which fields to expect on which object, level by
 * level (document → embedded arrays / objects → their items), plus each field's
 * role: identifier (renumbered on paste), domain code (never remapped), reference
 * to another collection, allowed values.
 *
 * MongoDB 8 documents none of this itself; "Sample data" seeds the tree from real
 * documents so only the meaning has to be filled in by hand. Everything is stored
 * in `schemas` of litemongo.config.json and drives column order, autocomplete,
 * link suggestions, the ID remapper and the MCP endpoint.
 */

/** Default schema sample: first / last N by _id, N around p25 / p75, N random documents. */
const SAMPLE = { ...SAMPLE_DEFAULTS };

const cellInput =
  'w-full rounded border border-transparent bg-transparent px-1 py-0.5 text-[13px] text-zinc-200 outline-none hover:border-zinc-700 focus:border-emerald-500 focus:bg-zinc-950';

export function SchemaManager() {
  const open = useUiStore((s) => s.schemaOpen);
  if (!open) return null;
  return <SchemaDialog />;
}

function SchemaDialog() {
  const close = useUiStore((s) => s.closeSchema);
  const initial = useUiStore((s) => s.schemaFor);
  const tab = useActiveTab();
  const profile = useProfile(tab.connectionId);
  const db = tab.db ?? (profile ? defaultDbFromUri(profile.uri) : null);
  const activeConn = useActiveConnectionId();
  const config = useWorkspaceStore((s) => s.config);
  const [scope, setScope] = useState<SchemaScope>(() => autoScope(config, initial ?? tab.collection ?? '', activeConn));
  const scopeConn = scope === 'global' ? null : scope;
  const schemas = useSchemas(scopeConn);
  const own = scopeSchemas(config, scope);
  const dbCollections = useCollectionNames(profile, db);
  const names = useMemo(() => [...new Set([...Object.keys(schemas), ...dbCollections])].sort(), [schemas, dbCollections]);
  const [selected, setSelected] = useState<string | null>(initial ?? tab.collection ?? names[0] ?? null);
  const [newName, setNewName] = useState('');
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const updateSchema = useWorkspaceStore((s) => s.updateSchema);

  return (
    <Modal title={<span className="inline-flex items-center gap-2">Schema <HelpTip id="schema" /></span>} onClose={close} size="full">
      <div className="flex h-full min-h-0 gap-4">
        <nav className="flex w-52 shrink-0 flex-col gap-2 border-r border-zinc-800 pr-3" aria-label="Collections">
          <ScopePicker scope={scope} activeConn={activeConn} onChange={setScope} />
          <ul className="min-h-0 flex-1 overflow-auto">
            {names.map((name) => {
              const count = flattenFields(fieldMapOf(schemas[name])).length;
              const others = connectionsWith(config, name);
              const ownHere = !scopeConn || !!own[name];
              return (
                <li key={name}>
                  <button
                    type="button"
                    onClick={() => setSelected(name)}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left font-mono text-sm ${name === selected ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200'}`}
                  >
                    <span className={`truncate ${ownHere ? '' : 'opacity-60'}`}>{name}</span>
                    {scope === 'global'
                      ? others.length > 0 && (
                          <span className="font-sans text-[10px] text-sky-400" title={`Own schema on: ${others.map((o) => o.name).join(', ')}`}>
                            ⛁{others.length}
                          </span>
                        )
                      : ownHere && (
                          <span className="font-sans text-[10px] text-sky-400" title="This connection has its own schema of this collection">
                            ●
                          </span>
                        )}
                    <span className={`ml-auto text-xs ${count ? 'text-emerald-400' : 'text-zinc-600'}`}>{count || '—'}</span>
                  </button>
                </li>
              );
            })}
            {names.length === 0 && <li className="px-2 text-sm text-zinc-500">No collections yet.</li>}
          </ul>
          <form
            className="flex gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const name = newName.trim();
              if (!name) return;
              if (!schemas[name] || (scopeConn && !own[name])) updateSchema(name, (s) => s, scope);
              setSelected(name);
              setNewName('');
            }}
          >
            <input
              className={`${inputClass} min-w-0 flex-1 font-mono`}
              placeholder="collection name"
              aria-label="New collection schema"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <Button type="submit" disabled={!newName.trim()}>
              +
            </Button>
          </form>
          <div className="grid grid-cols-2 gap-1">
            <Button onClick={() => setExporting(true)} title="Copy or download the whole schema of this scope (all collections) as JSON or Markdown">
              ⇪ Export…
            </Button>
            <Button onClick={() => setImporting(true)} title="Add schemas someone shared with you (JSON or litemongo.config.json)">
              ⇩ Import…
            </Button>
          </div>
          {exporting && <ShareSchemaDialog scope={scope} onClose={() => setExporting(false)} />}
          {importing && <ImportSchemaDialog scope={scope} onClose={() => setImporting(false)} onImported={setSelected} />}
        </nav>
        <div className="min-h-0 min-w-0 flex-1">
          {selected ? (
            <CollectionEditor key={`${scope}:${selected}`} scope={scope} collection={selected} db={db} canScan={!!profile && !!db && dbCollections.includes(selected)} />
          ) : (
            <p className="text-sm text-zinc-500">Pick a collection on the left to document its fields.</p>
          )}
        </div>
      </div>
    </Modal>
  );
}

function CollectionEditor({ collection, db, canScan, scope }: { collection: string; db: string | null; canScan: boolean; scope: SchemaScope }) {
  const scopeConn = scope === 'global' ? null : scope;
  const config = useWorkspaceStore((s) => s.config);
  const own = scopeSchemas(config, scope)[collection];
  const schema = own ?? EMPTY_SCHEMA;
  const allSchemas = useSchemas(scopeConn);
  const others = connectionsWith(config, collection);
  const connName = useScopeName(scope);
  const updateSchema = useWorkspaceStore((s) => s.updateSchema);
  const removeSchema = useWorkspaceStore((s) => s.removeSchema);
  const update = (fn: (s: CollectionSchema) => CollectionSchema) => updateSchema(collection, fn, scope);
  const tab = useActiveTab();
  const profile = useProfile(tab.connectionId);
  const forceReadOnly = useServerInfo().data?.forceReadOnly ?? false;
  const [coverage, setCoverage] = useState<Record<string, number> | null>(null);
  const [scanned, setScanned] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [sample, setSample] = useState(SAMPLE);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [codesOpen, setCodesOpen] = useState<Set<string>>(new Set());
  const toggleCodes = (path: string) =>
    setCodesOpen((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  const fields = fieldMapOf(schema);
  const flat = useMemo(() => flattenFields(fields), [fields]);
  const visible = flat.filter((f) => ![...collapsed].some((c) => f.configPath !== c && isUnderPath(f.configPath, c)));
  const topLevel = flat.filter((f) => f.level === 1 && !childMap(f.def));

  const isContainer = (f: FlatField) => f.def.type === 'array' || f.def.type === 'object' || !!childMap(f.def);
  /** Expanded containers whose last visible row is `visible[i]`, innermost first: their "add field" rows go right after it. */
  const closingAfter = (i: number): FlatField[] => {
    const row = visible[i] as FlatField;
    const next = visible[i + 1];
    const open = flat.filter(
      (c) => isContainer(c) && !collapsed.has(c.configPath) && isUnderPath(row.configPath, c.configPath) && !(next && isUnderPath(next.configPath, c.configPath)),
    );
    return open.sort((a, b) => b.level - a.level);
  };

  /** Reference targets offered for "References": every documented identifier in other collections. */
  const referenceTargets = useMemo(() => {
    const out: string[] = [];
    for (const [name, s] of Object.entries(allSchemas)) {
      if (name === collection) continue;
      for (const path of s.idPaths ?? ['_id']) out.push(`${name}.${path}`);
    }
    return out;
  }, [allSchemas, collection]);

  const setFields = (next: FieldMap) => update((s) => ({ ...s, coreFields: next }));
  const patch = (key: string[], p: Partial<FieldDef>) => setFields(withFieldPatch(fields, key, p));

  const toggleList = (list: 'idPaths' | 'protectedCodePaths', path: string) =>
    update((s) => {
      const current = s[list] ?? [];
      const next = current.includes(path) ? current.filter((p) => p !== path) : [...current, path];
      return { ...s, [list]: next };
    });

  const setReference = (path: string, target: string) =>
    update((s) => {
      const foreignKeys = { ...s.foreignKeys };
      if (target.trim()) foreignKeys[path] = target.trim();
      else delete foreignKeys[path];
      return { ...s, foreignKeys };
    });

  const remove = (f: FlatField) =>
    update((s) => ({
      ...s,
      coreFields: withoutField(fields, f.key),
      idPaths: s.idPaths?.filter((p) => !isUnderPath(p, f.configPath)),
      protectedCodePaths: s.protectedCodePaths?.filter((p) => !isUnderPath(p, f.configPath)),
      foreignKeys: Object.fromEntries(Object.entries(s.foreignKeys ?? {}).filter(([p]) => !isUnderPath(p, f.configPath))),
    }));

  const scan = async () => {
    if (!profile || !db) return;
    setScanning(true);
    try {
      const res = await api.sample(contextFor(profile, forceReadOnly), { db, collection, ...sample });
      const inferred = inferFields(res.documents);
      const merged = mergeFields(fields, inferred.fields);
      const coded = withSampledEnums(merged.fields, res.documents);
      update((s) => ({ ...s, coreFields: coded.fields, idPaths: s.idPaths ?? ['_id'] }));
      setCoverage(inferred.coverage);
      setScanned(res.documents.length);
      toast(
        res.documents.length === 0
          ? `${collection} is empty — nothing to scan`
          : `Sampled ${res.documents.length} document${res.documents.length === 1 ? '' : 's'} (first ${res.counts.first}, last ${res.counts.last}, p25 ${res.counts.p25}, p75 ${res.counts.p75}, random ${res.counts.random}): ${merged.added} new field${merged.added === 1 ? '' : 's'}, allowed values filled for ${coded.filled}`,
      );
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setScanning(false);
    }
  };

  if (scopeConn && !own) {
    const global = config.schemas?.[collection];
    return (
      <div className="flex flex-col gap-3">
        <h3 className="font-mono text-base font-semibold text-zinc-50">{collection}</h3>
        <div className="rounded border border-sky-800 bg-zinc-950 p-4 text-sm text-zinc-300">
          <p>
            Connection <b className="text-sky-300">{connName}</b> uses the <b>global</b> schema of <span className="font-mono">{collection}</span>
            {global ? ` (${flattenFields(fieldMapOf(global)).length} fields)` : ' (nothing documented yet)'}.
          </p>
          <p className="mt-1 text-zinc-500">
            Give this connection its own schema when its data differs — other fields, codes or meanings. It starts as a copy of the global schema and from then
            on is used instead of it whenever a tab of this connection is open. Other connections keep the global one.
          </p>
          <Button className="mt-3" variant="primary" onClick={() => update((s) => s)}>
            ＋ Own schema for {connName}
            {global ? ' (copy of global)' : ''}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-mono text-base font-semibold text-zinc-50">{collection}</h3>
        <label className="flex items-center gap-1 text-sm text-zinc-400">
          Key field
          <select
            className={`${inputClass} font-mono`}
            title="Field that names documents of this collection: shown first in bold, used in lists, titles and the tree"
            value={schema.displayBadgeField ?? ''}
            onChange={(e) =>
              update((s) => {
                const next = { ...s };
                if (e.target.value) next.displayBadgeField = e.target.value;
                else delete next.displayBadgeField;
                return next;
              })
            }
          >
            <option value="">none</option>
            {[...new Set([...(schema.displayBadgeField ? [schema.displayBadgeField] : []), ...topLevel.map((f) => f.configPath)])].map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <div className="ml-auto flex items-center gap-2">
          <fieldset className="flex items-center gap-1 text-xs text-zinc-400" title="Sample: the first and last documents by _id, documents around the 25th / 75th percentile of _id order, plus random ones ($sample)">
            <legend className="sr-only">Sample size</legend>
            {(
              [
                ['first', 'First'],
                ['last', 'Last'],
                ['p25', 'P25'],
                ['p75', 'P75'],
                ['random', 'Random'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="flex items-center gap-1">
                {label}
                <input
                  type="number"
                  min={0}
                  max={500}
                  className={`${inputClass} w-14 px-1 py-0.5 text-xs`}
                  value={sample[key]}
                  onChange={(e) => setSample((s) => ({ ...s, [key]: Math.min(Math.max(Number(e.target.value) || 0, 0), 500) }))}
                />
              </label>
            ))}
          </fieldset>
          <Button
            onClick={scan}
            disabled={!canScan || scanning || sample.first + sample.last + sample.p25 + sample.p75 + sample.random === 0}
            title={
              canScan
                ? `Sample the first ${sample.first} and last ${sample.last} documents by _id, ${sample.p25} around p25, ${sample.p75} around p75 and ${sample.random} random ones, and add the fields they carry`
                : 'Connect to a database that has this collection to scan it'
            }
          >
            {scanning ? 'Sampling…' : '⟳ Sample data'}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              const question =
                scope === 'global'
                  ? `Remove the global schema of "${collection}" from the workspace config?`
                  : `Remove the own schema of "${collection}" on ${connName}? That connection uses the global schema again.`;
              if (window.confirm(question)) removeSchema(collection, scope);
            }}
          >
            🗑 {scope === 'global' ? 'Remove' : 'Back to global'}
          </Button>
        </div>
      </div>
      {scopeConn ? (
        <p className="rounded border border-sky-800 px-3 py-1.5 text-xs text-zinc-300">
          <b className="text-sky-300">Own schema of {connName}</b> — used instead of the global schema on this connection. Edits here do not change the global
          schema.
        </p>
      ) : (
        others.length > 0 && (
          <p className="rounded border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400">
            Global schema — <b className="text-sky-300">{others.map((o) => o.name).join(', ')}</b> {others.length === 1 ? 'has its' : 'have their'} own schema of
            this collection; edits here do not reach {others.length === 1 ? 'it' : 'them'}.
          </p>
        )
      )}
      <input
        key={`desc:${schema.description ?? ''}`}
        className={`${inputClass} w-full`}
        placeholder="What this collection holds…"
        aria-label="Collection description"
        defaultValue={schema.description ?? ''}
        onBlur={(e) => {
          const description = e.target.value.trim();
          if (description !== (schema.description ?? '')) update((s) => ({ ...s, description }));
        }}
      />

      <div className="min-h-0 flex-1 overflow-auto rounded border border-zinc-800">
        <table className="w-full border-collapse text-[13px]">
          <thead className="sticky top-0 z-10 bg-zinc-900 text-left text-xs text-zinc-400">
            <tr>
              <th className="px-2 py-1.5 font-semibold">Field</th>
              <th className="w-28 px-2 py-1.5 font-semibold">Type</th>
              <th className="w-36 px-2 py-1.5 font-semibold" title="ID: gets a fresh value when pasted with remapping. Code: shared domain code, never remapped.">
                Role
              </th>
              <th className="w-48 px-2 py-1.5 font-semibold" title="collection.path this field points at (soft foreign key)">
                References
              </th>
              <th className="w-56 px-2 py-1.5 font-semibold" title="Comma-separated list of allowed values">
                Allowed values
              </th>
              <th className="px-2 py-1.5 font-semibold">Description</th>
              {coverage && (
                <th className="w-16 px-2 py-1.5 text-right font-semibold" title={`Share of the ${scanned} scanned documents (or parent items) carrying the field`}>
                  Seen
                </th>
              )}
              <th className="w-8" />
            </tr>
          </thead>
          <tbody>
            {visible.map((f, i) => {
              const container = isContainer(f);
              const isCollapsed = collapsed.has(f.configPath);
              const isId = schema.idPaths?.includes(f.configPath) ?? false;
              const isCode = schema.protectedCodePaths?.includes(f.configPath) ?? false;
              const reference = schema.foreignKeys?.[f.configPath] ?? '';
              const seen = coverage?.[f.configPath];
              const name = f.key[f.key.length - 1] as string;
              return (
                <Fragment key={f.configPath}>
                  <tr className={`border-t border-zinc-900 ${container ? 'bg-zinc-900/40' : ''} hover:bg-zinc-900`}>
                    <td className="px-2 py-0.5 font-mono whitespace-nowrap" style={{ paddingLeft: 8 + (f.level - 1) * 20 }}>
                      {container ? (
                        <button
                          type="button"
                          aria-expanded={!isCollapsed}
                          aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${f.configPath}`}
                          className="mr-1 w-3 text-zinc-500 hover:text-zinc-100"
                          onClick={() =>
                            setCollapsed((prev) => {
                              const next = new Set(prev);
                              if (next.has(f.configPath)) next.delete(f.configPath);
                              else next.add(f.configPath);
                              return next;
                            })
                          }
                        >
                          {isCollapsed ? '▸' : '▾'}
                        </button>
                      ) : (
                        <span className="mr-1 inline-block w-3" />
                      )}
                      <span className={container ? 'font-semibold text-sky-300' : 'text-zinc-100'} title={f.configPath}>
                        {name}
                        {f.def.type === 'array' && '[]'}
                      </span>
                      {container && <span className="ml-2 font-sans text-[11px] text-zinc-500">level {f.level + 1}</span>}
                    </td>
                    <td className="px-1 py-0.5">
                      <select
                        aria-label={`Type of ${f.configPath}`}
                        className={`${cellInput} font-mono`}
                        value={f.def.type ?? ''}
                        onChange={(e) => patch(f.key, { type: e.target.value })}
                      >
                        <option value="">—</option>
                        {[...new Set([...FIELD_TYPES, ...(f.def.type ? [f.def.type] : [])])].map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-0.5 whitespace-nowrap">
                      {!container && (
                        <>
                          <RoleToggle label="ID" on={isId} tone="amber" title="Identifier: renumbered when pasting with ID remapping" onClick={() => toggleList('idPaths', f.configPath)} />
                          <RoleToggle label="Code" on={isCode} tone="indigo" title="Domain code: shared reference value, never remapped" onClick={() => toggleList('protectedCodePaths', f.configPath)} />
                        </>
                      )}
                      {f.def.type === 'array' && childMap(f.def) && (
                        <select
                          aria-label={`Badge field of ${f.configPath}`}
                          title="Field shown as the [badge] for items of this array"
                          className="rounded border border-indigo-800 bg-indigo-950 px-1 font-mono text-[11px] text-indigo-200"
                          value={f.def.displayBadgeField ?? ''}
                          onChange={(e) => patch(f.key, { displayBadgeField: e.target.value })}
                        >
                          <option value="">badge: auto</option>
                          {Object.keys(childMap(f.def) ?? {}).map((k) => (
                            <option key={k} value={k}>
                              badge: {k}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td className="px-1 py-0.5">
                      {!container && (
                        <>
                          <input
                            key={`ref:${reference}`}
                            aria-label={`Reference of ${f.configPath}`}
                            className={`${cellInput} font-mono ${reference ? 'text-sky-300' : ''}`}
                            placeholder="—"
                            list="schema-reference-targets"
                            defaultValue={reference}
                            spellCheck={false}
                            onBlur={(e) => e.target.value.trim() !== reference && setReference(f.configPath, e.target.value)}
                          />
                        </>
                      )}
                    </td>
                    <td className="px-1 py-0.5">
                      {!container && (
                        <div className="flex items-center gap-1">
                          <input
                            key={`enum:${(f.def.enum ?? []).join(',')}`}
                            aria-label={`Allowed values of ${f.configPath}`}
                            className={`${cellInput} min-w-0 flex-1 font-mono`}
                            placeholder="any"
                            defaultValue={(f.def.enum ?? []).join(', ')}
                            spellCheck={false}
                            onBlur={(e) => {
                              const values = [...new Set(e.target.value.split(',').map((v) => v.trim()).filter(Boolean))];
                              if (values.join(',') !== (f.def.enum ?? []).join(',')) patch(f.key, withCodes(f.def, values));
                            }}
                          />
                          <button
                            type="button"
                            aria-expanded={codesOpen.has(f.configPath)}
                            aria-label={`Code meanings of ${f.configPath}`}
                            title="Code dictionary: what each value means (shown in tooltips, autocomplete, shared docs and MCP)"
                            onClick={() => toggleCodes(f.configPath)}
                            className={`shrink-0 rounded border px-1 text-[11px] ${
                              codesOpen.has(f.configPath)
                                ? 'border-indigo-600 bg-indigo-900 text-indigo-100'
                                : meaningsCount(f.def)
                                  ? 'border-indigo-800 bg-indigo-950 text-indigo-200'
                                  : 'border-zinc-800 text-zinc-600 hover:text-zinc-300'
                            }`}
                          >
                            📖{f.def.enum?.length ? ` ${meaningsCount(f.def)}/${f.def.enum.length}` : ''}
                          </button>
                        </div>
                      )}
                    </td>
                    <td className="px-1 py-0.5">
                      <input
                        key={`desc:${f.def.description ?? ''}`}
                        aria-label={`Description of ${f.configPath}`}
                        className={cellInput}
                        placeholder="—"
                        defaultValue={f.def.description ?? ''}
                        onBlur={(e) => e.target.value.trim() !== (f.def.description ?? '') && patch(f.key, { description: e.target.value.trim() })}
                      />
                    </td>
                    {coverage && (
                      <td className={`px-2 py-0.5 text-right font-mono text-xs ${seen === undefined ? 'text-zinc-600' : seen >= 0.999 ? 'text-emerald-400' : 'text-amber-300'}`}>
                        {seen === undefined ? 'never' : `${Math.round(seen * 100)}%`}
                      </td>
                    )}
                    <td className="px-1 py-0.5 text-right">
                      <button
                        type="button"
                        aria-label={`Remove ${f.configPath}`}
                        className="px-1 text-zinc-600 hover:text-red-400"
                        onClick={() => remove(f)}
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                  {codesOpen.has(f.configPath) && !container && (
                    <CodeDictionaryRow
                      def={f.def}
                      path={f.configPath}
                      level={f.level}
                      onChange={(values, meanings) => patch(f.key, withCodes(f.def, values, meanings))}
                    />
                  )}
                  {closingAfter(i).map((c) => (
                    <AddFieldRow
                      key={`add:${c.configPath}`}
                      level={c.level + 1}
                      label={`field in ${c.configPath}${c.def.type === 'array' ? '[]' : ''}`}
                      onAdd={(n) => setFields(withField(fields, c.key, n, {}))}
                    />
                  ))}
                </Fragment>
              );
            })}
            <AddFieldRow level={1} label={`field on ${collection}`} onAdd={(n) => setFields(withField(fields, [], n, {}))} />
          </tbody>
        </table>
        <datalist id="schema-reference-targets">
          {referenceTargets.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        {flat.length === 0 && (
          <p className="p-4 text-sm text-zinc-500">
            Nothing documented yet. {canScan ? 'Use “Scan data” to read the fields from real documents, or add them by hand.' : 'Add fields by hand, or connect to a database to scan them.'}
          </p>
        )}
      </div>
    </div>
  );
}

const EMPTY_SCHEMA: CollectionSchema = {};

/** Display name of a scope: "Global", or the connection's name. */
export function useScopeName(scope: SchemaScope): string {
  const profileName = useConnectionStore((s) => (scope === 'global' ? undefined : s.profiles.find((p) => p.id === scope)?.name));
  const entryName = useWorkspaceStore((s) => (scope === 'global' ? undefined : s.config.connectionSchemas?.[scope]?.name));
  return scope === 'global' ? 'Global' : (profileName ?? entryName ?? scope);
}

/** Global schema, or the own schemas of one connection. */
function ScopePicker({ scope, activeConn, onChange }: { scope: SchemaScope; activeConn: string | null; onChange: (s: SchemaScope) => void }) {
  const config = useWorkspaceStore((s) => s.config);
  const profiles = useConnectionStore((s) => s.profiles);
  const count = (id: string) => Object.keys(scopeSchemas(config, id)).length;
  // Entries of connections this browser does not have (config made elsewhere).
  const known = new Set(profiles.map((p) => connectionKey(config, p.id, p.name)).filter(Boolean));
  const foreign = Object.entries(config.connectionSchemas ?? {}).filter(([k]) => !known.has(k));
  const isConn = scope !== 'global';
  return (
    <div className="flex flex-col gap-1.5" title="Global schema (every connection), or one connection's own schemas, used instead of the global ones on that connection">
      <div role="radiogroup" aria-label="Schema scope" className="grid grid-cols-2 gap-1">
        <button
          type="button"
          role="radio"
          aria-checked={!isConn}
          onClick={() => onChange('global')}
          className={`rounded border px-2 py-1 text-xs font-semibold ${!isConn ? 'border-zinc-400 bg-zinc-800 text-zinc-50' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`}
        >
          🌐 Global
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={isConn}
          disabled={!activeConn && profiles.length === 0 && foreign.length === 0}
          onClick={() => !isConn && onChange(activeConn ?? profiles[0]?.id ?? foreign[0]?.[0] ?? 'global')}
          className={`whitespace-nowrap rounded border px-1 py-1 text-xs font-semibold disabled:opacity-40 ${isConn ? 'border-sky-500 bg-zinc-800 text-zinc-50' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`}
        >
          ⛁ Connection
        </button>
      </div>
      {isConn && (
        <select className={`${inputClass} w-full text-xs`} aria-label="Connection" value={scope} onChange={(e) => onChange(e.target.value)}>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {ENV_STYLES[p.env].label}
              {count(p.id) ? ` (${count(p.id)})` : ''}
              {p.id === activeConn ? '  • current' : ''}
            </option>
          ))}
          {foreign.map(([k, e]) => (
            <option key={k} value={k}>
              {e?.name ?? k} (not on this machine, {Object.keys(e?.schemas ?? {}).length})
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function meaningsCount(def: FieldDef): number {
  return (def.enum ?? []).filter((c) => def.codes?.[c]).length;
}

/** Inline editor of a field's code dictionary: each allowed value and what it means. */
function CodeDictionaryRow({
  def,
  path,
  level,
  onChange,
}: {
  def: FieldDef;
  path: string;
  level: number;
  onChange: (values: string[], meanings: Record<string, string>) => void;
}) {
  const values = def.enum ?? [];
  const meanings = def.codes ?? {};
  const [newCode, setNewCode] = useState('');
  const [newMeaning, setNewMeaning] = useState('');
  const add = () => {
    const code = newCode.trim();
    if (!code) return;
    onChange(values.includes(code) ? values : [...values, code], { ...meanings, [code]: newMeaning.trim() || meanings[code] || '' });
    setNewCode('');
    setNewMeaning('');
  };
  return (
    <tr className="bg-indigo-950/20">
      <td colSpan={8} className="py-1.5 pr-2" style={{ paddingLeft: 8 + (level - 1) * 20 + 16 }}>
        <div className="mb-1 text-[11px] text-indigo-300">
          Codes of <span className="font-mono">{path}</span> — what each value means
        </div>
        <table className="w-full max-w-3xl text-[13px]" aria-label={`Code dictionary of ${path}`}>
          <tbody>
            {values.map((code) => (
              <tr key={code} className="border-t border-zinc-900">
                <td className="w-56 px-1 py-0.5 font-mono text-indigo-200">{code}</td>
                <td className="px-1 py-0.5">
                  <input
                    key={`m:${code}:${meanings[code] ?? ''}`}
                    aria-label={`Meaning of ${code}`}
                    className={cellInput}
                    placeholder="meaning…"
                    defaultValue={meanings[code] ?? ''}
                    onBlur={(e) => e.target.value.trim() !== (meanings[code] ?? '') && onChange(values, { ...meanings, [code]: e.target.value.trim() })}
                  />
                </td>
                <td className="w-8 text-right">
                  <button
                    type="button"
                    aria-label={`Remove code ${code}`}
                    className="px-1 text-zinc-600 hover:text-red-400"
                    onClick={() => onChange(values.filter((v) => v !== code), meanings)}
                  >
                    ✕
                  </button>
                </td>
              </tr>
            ))}
            <tr className="border-t border-zinc-900">
              <td className="px-1 py-0.5">
                <input
                  className={`${cellInput} font-mono`}
                  placeholder="+ code"
                  aria-label={`New code of ${path}`}
                  value={newCode}
                  onChange={(e) => setNewCode(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && add()}
                  spellCheck={false}
                />
              </td>
              <td className="px-1 py-0.5">
                <input
                  className={cellInput}
                  placeholder="meaning"
                  aria-label={`Meaning of the new code of ${path}`}
                  value={newMeaning}
                  onChange={(e) => setNewMeaning(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && add()}
                />
              </td>
              <td className="text-right">
                <button type="button" aria-label="Add code" className="px-1 text-zinc-500 hover:text-emerald-300" onClick={add} disabled={!newCode.trim()}>
                  ＋
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </td>
    </tr>
  );
}

function AddFieldRow({ level, label, onAdd }: { level: number; label: string; onAdd: (name: string) => void }) {
  const [name, setName] = useState('');
  return (
    <tr className="border-t border-zinc-900">
      <td colSpan={8} className="py-0.5" style={{ paddingLeft: 8 + (level - 1) * 20 + 16 }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const n = name.trim();
            if (!n) return;
            onAdd(n);
            setName('');
          }}
        >
          <input
            className={`${cellInput} w-64 font-mono text-zinc-400`}
            placeholder={`+ ${label}`}
            aria-label={`Add ${label}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
          />
        </form>
      </td>
    </tr>
  );
}

function RoleToggle({ label, on, tone, title, onClick }: { label: string; on: boolean; tone: 'amber' | 'indigo'; title: string; onClick: () => void }) {
  const active = tone === 'amber' ? 'border-amber-600 bg-amber-950 text-amber-300' : 'border-indigo-700 bg-indigo-950 text-indigo-200';
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      onClick={onClick}
      className={`mr-1 rounded border px-1 text-[11px] ${on ? active : 'border-zinc-800 text-zinc-600 hover:text-zinc-300'}`}
    >
      {label}
    </button>
  );
}
