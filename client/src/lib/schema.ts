import type { CollectionSchema } from '../types';
import { classify } from './ejson';

/**
 * Field-tree model behind `schemas[collection].coreFields` in litemongo.config.json.
 *
 * A field is documented by a `FieldDef`; arrays of sub-documents nest their item
 * fields under `items`, embedded objects under `fields`. Paths into the tree are
 * written as name segments (`['covers', 'loadings', 'code']`); the config-style
 * path marks arrays with `[]` (`covers[].loadings[].code`).
 */

export interface FieldDef {
  type?: string;
  description?: string;
  enum?: string[];
  /** Meaning of each code value: `{ "ACTIVE": "Policy in force" }` (keys normally from `enum`). */
  codes?: Record<string, string>;
  displayBadgeField?: string;
  /** Fields of the array's items (type: "array"). */
  items?: FieldMap;
  /** Fields of an embedded object (type: "object"). */
  fields?: FieldMap;
}

export type FieldMap = Record<string, FieldDef>;

export const FIELD_TYPES = [
  'string',
  'ObjectId',
  'Date',
  'Decimal128',
  'Int32',
  'Long',
  'Double',
  'boolean',
  'UUID',
  'object',
  'array',
  'mixed',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isMap(v: unknown): v is FieldMap {
  return isRecord(v);
}

export function fieldMapOf(schema: CollectionSchema | undefined): FieldMap {
  return isRecord(schema?.coreFields) ? (schema.coreFields as FieldMap) : {};
}

/** Nested field map of a container field, if it documents one. */
export function childMap(def: FieldDef | undefined): FieldMap | undefined {
  if (!isRecord(def)) return undefined;
  if (isMap(def.items)) return def.items;
  if (isMap(def.fields)) return def.fields;
  return undefined;
}

/** Field map documenting the objects found at `path` (name segments, no indices). */
export function fieldMapAt(schema: CollectionSchema | undefined, path: string[]): FieldMap | undefined {
  let map: FieldMap | undefined = fieldMapOf(schema);
  for (const segment of path) {
    map = childMap(map?.[segment]);
    if (!map) return undefined;
  }
  return map;
}

export interface FlatField {
  /** Name segments from the root. */
  key: string[];
  /** Config-style path with `[]` after arrays, e.g. `covers[].loadings[].code`. */
  configPath: string;
  /** MongoDB dotted path, e.g. `covers.loadings.code`. */
  mongoPath: string;
  /** 1 for top-level fields, +1 per enclosing array/object. */
  level: number;
  def: FieldDef;
}

/** Config-style path for name segments, given which ancestors are arrays. */
function joinConfigPath(parent: string, parentIsArray: boolean, name: string): string {
  if (!parent) return name;
  return `${parent}${parentIsArray ? '[]' : ''}.${name}`;
}

/** Depth-first list of every documented field. */
export function flattenFields(map: FieldMap): FlatField[] {
  const out: FlatField[] = [];
  const walk = (fields: FieldMap, key: string[], parentPath: string, parentIsArray: boolean) => {
    for (const [name, raw] of Object.entries(fields)) {
      const def: FieldDef = isRecord(raw) ? raw : {};
      const configPath = joinConfigPath(parentPath, parentIsArray, name);
      const fieldKey = [...key, name];
      out.push({ key: fieldKey, configPath, mongoPath: fieldKey.join('.'), level: fieldKey.length, def });
      const children = childMap(def);
      if (children) walk(children, fieldKey, configPath, isRecord(def.items) || def.type === 'array');
    }
  };
  walk(map, [], '', false);
  return out;
}

// ---------------------------------------------------------------------------
// Inference from sample documents
// ---------------------------------------------------------------------------

export interface InferResult {
  fields: FieldMap;
  /** configPath -> share (0..1) of parent objects that carry the field. */
  coverage: Record<string, number>;
}

function typeName(v: unknown): string {
  const t = classify(v).type;
  if (t === 'bool') return 'boolean';
  if (t === 'number') return 'Double';
  return t;
}

/** Derive a field tree (types, nesting) and per-field coverage from canonical-EJSON documents. */
export function inferFields(docs: unknown[]): InferResult {
  const seen = new Map<string, number>();
  const parents = new Map<string, number>();

  const visit = (objects: Record<string, unknown>[], parentPath: string, parentIsArray: boolean): FieldMap => {
    const map: FieldMap = {};
    const values = new Map<string, unknown[]>();
    for (const obj of objects) {
      for (const [k, v] of Object.entries(obj)) {
        const list = values.get(k);
        if (list) list.push(v);
        else values.set(k, [v]);
      }
    }
    for (const [name, list] of values) {
      const configPath = joinConfigPath(parentPath, parentIsArray, name);
      seen.set(configPath, list.length);
      parents.set(configPath, objects.length);
      const types = new Set(list.filter((v) => v !== null).map(typeName));
      const def: FieldDef = {};
      if (types.size === 1) def.type = [...types][0] as string;
      else if (types.size > 1) def.type = 'mixed';
      if (def.type === 'array') {
        const items = list.flatMap((v) => (Array.isArray(v) ? v : [])).filter((v) => classify(v).kind === 'object');
        if (items.length > 0) def.items = visit(items as Record<string, unknown>[], configPath, true);
      } else if (def.type === 'object') {
        const objs = list.filter((v) => classify(v).kind === 'object') as Record<string, unknown>[];
        def.fields = visit(objs, configPath, false);
      }
      map[name] = def;
    }
    return map;
  };

  const roots = docs.filter((d) => classify(d).kind === 'object') as Record<string, unknown>[];
  const fields = visit(roots, '', false);
  const coverage: Record<string, number> = {};
  for (const [path, count] of seen) coverage[path] = count / (parents.get(path) || 1);
  return { fields, coverage };
}

/** Field names that usually hold codes / enums: their values are always offered. */
const CODE_NAME = /(code|type|status|state|kind|category|class|group|level|role|currency|country|lang|unit|channel|source|mode|flag)s?$/i;
const NOT_A_CODE = /^(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}T.*)$/i;
const MAX_VALUES = 60;
const CODE_VALUE = /^[A-Z0-9][A-Z0-9_.\-/]*$/;
const ID_NAME = /(id|ids|by|number|no|ref)$/i;
/** Never documented as allowed values: addresses, contacts, generic attribute payloads. */
const NOT_ENUM_NAME = /^(postalcode|zipcode|zip|phone|email|iban|value|values)$/i;

/**
 * Code-like string values seen in sample documents, per MongoDB dotted path
 * (arrays walked through: `covers.loadings.code`), most frequent first.
 * A path qualifies when its name looks like a code (`code`, `status`, `type`, …)
 * or its values repeat (low cardinality); ids, dates and long free text are skipped.
 */
export function sampleValues(docs: unknown[], opts: { strict?: boolean } = {}): Record<string, string[]> {
  const stats = new Map<string, { total: number; counts: Map<string, number> }>();
  const record = (path: string, value: string) => {
    let entry = stats.get(path);
    if (!entry) stats.set(path, (entry = { total: 0, counts: new Map() }));
    entry.total += 1;
    entry.counts.set(value, (entry.counts.get(value) ?? 0) + 1);
  };
  const walk = (value: unknown, path: string) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, path);
      return;
    }
    if (typeof value === 'string') {
      if (path && value.length > 0 && value.length <= 60 && !NOT_A_CODE.test(value)) record(path, value);
      return;
    }
    // Canonical-EJSON wrappers ({ $oid }, { $date }, …) are not sub-documents.
    if (!isRecord(value) || Object.keys(value).some((k) => k.startsWith('$'))) return;
    for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
  };
  for (const doc of docs) walk(doc, '');

  const out: Record<string, string[]> = {};
  for (const [path, { total, counts }] of stats) {
    const name = path.slice(path.lastIndexOf('.') + 1);
    const repeats = counts.size <= Math.max(3, total * 0.5);
    if (counts.size > MAX_VALUES || !(CODE_NAME.test(name) || repeats)) continue;
    // Strict (documented allowed values): code-named fields, or values that all look like
    // codes (UPPER_CASE / digits); never ids, people or free text.
    if (opts.strict) {
      const values = [...counts.keys()];
      const codeLike = values.every((v) => CODE_VALUE.test(v));
      if (NOT_ENUM_NAME.test(name)) continue;
      if (!CODE_NAME.test(name) && (!codeLike || ID_NAME.test(name))) continue;
      if (values.some((v) => /\s{2,}|[.!?]\s/.test(v)) || counts.size > 40) continue;
    }
    out[path] = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v]) => v);
  }
  return out;
}

/**
 * Fill empty `enum` (allowed values) of fields from code-like values seen in sample
 * documents. Documented allowed values are never touched. Returns the tree and
 * how many fields got values.
 */
export function withSampledEnums(root: FieldMap, docs: unknown[]): { fields: FieldMap; filled: number } {
  const values = sampleValues(docs, { strict: true });
  let fields = root;
  let filled = 0;
  for (const f of flattenFields(root)) {
    const seen = values[f.mongoPath];
    if (!seen?.length || f.def.enum?.length || childMap(f.def) || f.def.type === 'object') continue;
    fields = withFieldPatch(fields, f.key, { enum: [...seen].sort((a, b) => a.localeCompare(b)) });
    filled += 1;
  }
  return { fields, filled };
}

/**
 * Merge inferred fields into a documented tree: new fields are added, missing
 * types filled in; everything the user already documented is kept as is.
 * Returns the merged tree and how many fields were added.
 */
export function mergeFields(existing: FieldMap, inferred: FieldMap): { fields: FieldMap; added: number } {
  let added = 0;
  const merge = (current: FieldMap, incoming: FieldMap): FieldMap => {
    const out: FieldMap = { ...current };
    for (const [name, inc] of Object.entries(incoming)) {
      const cur = out[name];
      if (!isRecord(cur)) {
        out[name] = inc;
        added += 1 + flattenFields(childMap(inc) ?? {}).length;
        continue;
      }
      const next: FieldDef = { ...cur };
      if (!next.type && inc.type) next.type = inc.type;
      if (inc.items) next.items = merge(isMap(cur.items) ? cur.items : {}, inc.items);
      if (inc.fields) next.fields = merge(isMap(cur.fields) ? cur.fields : {}, inc.fields);
      out[name] = next;
    }
    return out;
  };
  return { fields: merge(existing, inferred), added };
}

// ---------------------------------------------------------------------------
// Immutable edits
// ---------------------------------------------------------------------------

/** Container map for children of the field at `parentKey` (created on demand). */
function containerAt(root: FieldMap, parentKey: string[]): FieldMap {
  let map = root;
  for (const segment of parentKey) {
    const def = (map[segment] ??= { type: 'object' });
    if (def.type === 'array' || isRecord(def.items)) map = def.items ??= {};
    else {
      def.type ??= 'object';
      map = def.fields ??= {};
    }
  }
  return map;
}

export function withField(root: FieldMap, parentKey: string[], name: string, def: FieldDef): FieldMap {
  const next = structuredClone(root);
  containerAt(next, parentKey)[name] = def;
  return next;
}

export function withFieldPatch(root: FieldMap, key: string[], patch: Partial<FieldDef>): FieldMap {
  const next = structuredClone(root);
  const name = key[key.length - 1] as string;
  const map = containerAt(next, key.slice(0, -1));
  const def: FieldDef = { ...(map[name] ?? {}) };
  for (const [k, v] of Object.entries(patch) as [keyof FieldDef, unknown][]) {
    const empty = v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
    if (empty) delete def[k];
    else (def as Record<string, unknown>)[k] = v;
  }
  // Switching container kind keeps the documented children.
  if (patch.type === 'array' && def.fields) {
    def.items = def.fields;
    delete def.fields;
  } else if (patch.type === 'object' && def.items) {
    def.fields = def.items;
    delete def.items;
  }
  map[name] = def;
  return next;
}

export function withoutField(root: FieldMap, key: string[]): FieldMap {
  const next = structuredClone(root);
  delete containerAt(next, key.slice(0, -1))[key[key.length - 1] as string];
  return next;
}

/** True when `path` is `prefix` itself or lies underneath it (`covers` covers `covers[].code`). */
export function isUnderPath(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[].`);
}

/** Schema-documented fields first (in schema order), then whatever else the data carries. */
export function orderFields(observed: string[], documented: FieldMap | undefined): string[] {
  const seen = new Set(observed);
  const known = Object.keys(documented ?? {}).filter((k) => seen.has(k));
  const knownSet = new Set(known);
  const rest = observed.filter((k) => !knownSet.has(k));
  const all = [...known, ...rest];
  return all.includes('_id') ? ['_id', ...all.filter((k) => k !== '_id')] : all;
}

// ---------------------------------------------------------------------------
// Code dictionaries (meaning of each code value)
// ---------------------------------------------------------------------------

/** Field definition at `path` (name segments, no indices), if documented. */
export function fieldDefAt(schema: CollectionSchema | undefined, path: string[]): FieldDef | undefined {
  if (path.length === 0) return undefined;
  const map = fieldMapAt(schema, path.slice(0, -1));
  const def = map?.[path[path.length - 1] as string];
  return isRecord(def) ? def : undefined;
}

/** Documented meaning of `value` for a field, if any. */
export function codeMeaning(def: FieldDef | undefined, value: unknown): string | undefined {
  if (!def || !isRecord(def.codes) || (typeof value !== 'string' && typeof value !== 'number')) return undefined;
  const meaning = def.codes[String(value)];
  return typeof meaning === 'string' && meaning ? meaning : undefined;
}

/** `CODE — meaning` lines for a field's codes (documented codes first, then any described-only ones). */
export function codeLines(def: { enum?: string[] | undefined; codes?: Record<string, string> | undefined } | undefined): string[] {
  if (!def) return [];
  const codes = isRecord(def.codes) ? def.codes : {};
  const keys = [...new Set([...(def.enum ?? []), ...Object.keys(codes)])];
  return keys.map((k) => (codes[k] ? `${k} — ${codes[k]}` : k));
}

/** Enum + dictionary update: codes no longer allowed lose their meaning. */
export function withCodes(def: FieldDef, values: string[], meanings: Record<string, string> = def.codes ?? {}): Partial<FieldDef> {
  const codes: Record<string, string> = {};
  for (const v of values) {
    const m = meanings[v]?.trim();
    if (m) codes[v] = m;
  }
  return { enum: values, codes: Object.keys(codes).length ? codes : undefined };
}

// ---------------------------------------------------------------------------
// Sharing: schema bundle (JSON), Markdown docs, merge on import
// ---------------------------------------------------------------------------

/** Marker of a shared schema bundle (a slice of litemongo.config.json). */
export const SCHEMA_BUNDLE_KIND = 'litemongo.schema';

export interface SchemaBundle {
  kind: typeof SCHEMA_BUNDLE_KIND;
  version: 1;
  exportedAt?: string;
  schemas: Record<string, CollectionSchema>;
}

export function schemaBundle(schemas: Record<string, CollectionSchema>): SchemaBundle {
  return { kind: SCHEMA_BUNDLE_KIND, version: 1, exportedAt: new Date().toISOString(), schemas };
}

/**
 * Schemas from pasted text: a schema bundle, a whole litemongo.config.json
 * (its `schemas`), or a bare `{ collection: schema }` map.
 */
export function parseSchemaShare(text: string): Record<string, CollectionSchema> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Not valid JSON: ${(err as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error('Expected a JSON object');
  const looksLikeSchema = (v: unknown) =>
    isRecord(v) && ['coreFields', 'idPaths', 'protectedCodePaths', 'foreignKeys', 'description', 'displayBadgeField'].some((k) => k in v);
  const schemas = isRecord(parsed.schemas)
    ? parsed.schemas
    : Object.values(parsed).length > 0 && Object.values(parsed).every(looksLikeSchema)
      ? parsed
      : null;
  if (!schemas) throw new Error('No schemas found: paste a shared schema, a litemongo.config.json or { "collection": { "coreFields": … } }');
  for (const [name, s] of Object.entries(schemas)) {
    if (!isRecord(s)) throw new Error(`schemas.${name} must be an object`);
    if (s.coreFields !== undefined && !isRecord(s.coreFields)) throw new Error(`schemas.${name}.coreFields must be an object`);
    for (const list of ['idPaths', 'protectedCodePaths'] as const) {
      const v = s[list];
      if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))) throw new Error(`schemas.${name}.${list} must be an array of strings`);
    }
  }
  return schemas as Record<string, CollectionSchema>;
}

function mergeDefs(mine: FieldMap, theirs: FieldMap): FieldMap {
  const out: FieldMap = { ...mine };
  for (const [name, raw] of Object.entries(theirs)) {
    if (!isRecord(raw)) continue;
    const inc = raw as FieldDef;
    if (!isRecord(out[name])) {
      out[name] = structuredClone(inc);
      continue;
    }
    const cur = out[name] as FieldDef;
    const next: FieldDef = { ...cur };
    if (!next.type && inc.type) next.type = inc.type;
    if (!next.description && inc.description) next.description = inc.description;
    if (!next.displayBadgeField && inc.displayBadgeField) next.displayBadgeField = inc.displayBadgeField;
    if (inc.enum?.length) next.enum = [...new Set([...(cur.enum ?? []), ...inc.enum])];
    if (isRecord(inc.codes)) {
      const codes: Record<string, string> = { ...(isRecord(cur.codes) ? (cur.codes as Record<string, string>) : {}) };
      for (const [k, v] of Object.entries(inc.codes)) if (!codes[k] && typeof v === 'string' && v) codes[k] = v;
      if (Object.keys(codes).length) next.codes = codes;
    }
    if (isMap(inc.items)) next.items = mergeDefs(isMap(cur.items) ? cur.items : {}, inc.items);
    if (isMap(inc.fields)) next.fields = mergeDefs(isMap(cur.fields) ? cur.fields : {}, inc.fields);
    out[name] = next;
  }
  return out;
}

/**
 * Merge a shared schema into mine: new fields, codes and meanings are added,
 * gaps filled; whatever I already wrote (descriptions, meanings, roles) wins.
 */
export function mergeSchema(mine: CollectionSchema | undefined, theirs: CollectionSchema): CollectionSchema {
  if (!mine) return structuredClone(theirs);
  const union = (a?: string[], b?: string[]) => (a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);
  const out: CollectionSchema = { ...mine };
  if (!out.description && theirs.description) out.description = theirs.description;
  if (!out.displayBadgeField && theirs.displayBadgeField) out.displayBadgeField = theirs.displayBadgeField;
  const idPaths = union(mine.idPaths, theirs.idPaths);
  if (idPaths) out.idPaths = idPaths;
  const protectedCodePaths = union(mine.protectedCodePaths, theirs.protectedCodePaths);
  if (protectedCodePaths) out.protectedCodePaths = protectedCodePaths;
  if (theirs.foreignKeys) out.foreignKeys = { ...theirs.foreignKeys, ...mine.foreignKeys };
  if (isRecord(theirs.coreFields)) out.coreFields = mergeDefs(fieldMapOf(mine), theirs.coreFields as FieldMap);
  return out;
}

/** Field / code counts of a schema (for import previews and lists). */
export function schemaStats(schema: CollectionSchema | undefined): { fields: number; codes: number; meanings: number } {
  const flat = flattenFields(fieldMapOf(schema));
  return {
    fields: flat.length,
    codes: flat.reduce((n, f) => n + (f.def.enum?.length ?? 0), 0),
    meanings: flat.reduce((n, f) => n + Object.keys(isRecord(f.def.codes) ? f.def.codes : {}).length, 0),
  };
}

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Human-readable docs of schemas: fields, roles, references and code dictionaries. */
export function schemaMarkdown(schemas: Record<string, CollectionSchema>, title?: string): string {
  const out: string[] = [];
  if (title) out.push(`# ${title}`, '');
  for (const [name, schema] of Object.entries(schemas)) {
    out.push(`## ${name}`, '');
    if (schema.description) out.push(schema.description, '');
    if (schema.displayBadgeField) out.push(`Key field: \`${schema.displayBadgeField}\``, '');
    const flat = flattenFields(fieldMapOf(schema));
    if (flat.length) {
      out.push('| Field | Type | Role | Description |', '| --- | --- | --- | --- |');
      for (const f of flat) {
        const role = [
          schema.idPaths?.includes(f.configPath) ? 'ID' : '',
          schema.protectedCodePaths?.includes(f.configPath) ? 'Code' : '',
          schema.foreignKeys?.[f.configPath] ? `→ ${schema.foreignKeys[f.configPath]}` : '',
        ].filter(Boolean).join(', ');
        const type = f.def.type === 'array' && childMap(f.def) ? 'array of objects' : (f.def.type ?? '');
        out.push(`| \`${f.configPath}\` | ${type} | ${mdCell(role)} | ${mdCell(f.def.description ?? '')} |`);
      }
      out.push('');
    }
    for (const f of flat) {
      const lines = codeLines(f.def);
      if (!lines.length) continue;
      const codes = isRecord(f.def.codes) ? f.def.codes : {};
      out.push(`### \`${name}.${f.configPath}\` codes`, '', '| Code | Meaning |', '| --- | --- |');
      for (const k of [...new Set([...(f.def.enum ?? []), ...Object.keys(codes)])]) out.push(`| \`${k}\` | ${mdCell(codes[k] ?? '')} |`);
      out.push('');
    }
  }
  return out.join('\n').trimEnd() + '\n';
}
