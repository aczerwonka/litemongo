/**
 * "Unfold by path" for the tree view: a short path, optionally with a simple
 * condition, says what to unfold in every document.
 *
 *   premium                          unfold the premium object
 *   contractors                      unfold the contractors list
 *   contractors.role = POLICYHOLDER  …and its items whose role is POLICYHOLDER
 *   contractors[role=POLICYHOLDER]   the same, written as a filter
 *   covers[code=COVER_*].deductible  filters can sit mid-path; * is a wildcard
 *   covers[*]  covers[0]             every item / the item at a position
 *   covers = COVER_FIRE              items with any field equal to COVER_FIRE
 *   claims2.status != CLOSED         linked collections work like lists (⛓ optional)
 *
 * Several rules can be given at once, separated by ";". Names and values are
 * case-insensitive; a missing plural "s" is forgiven (contractor → contractors).
 *
 * Row ids follow RoboTree: document `r0`, field `<id>.<key>`, list item
 * `<id>.[<i>]`, linked collection `<docId>/⛓<name>`, linked document `<relId>/<j>`.
 * Kept free of app imports so it can be unit-tested with plain node.
 */

export type ItemFilter =
  | { kind: 'all' }
  | { kind: 'index'; index: number }
  /** `field=value` (field empty: any direct field of the item, or the item itself). */
  | { kind: 'eq'; field: string[]; value: string; negate: boolean };

export interface PathSegment {
  name: string;
  filter?: ItemFilter;
  /** Written with ⛓: only a linked collection (otherwise the document's own field wins). */
  linked?: boolean;
}

export interface UnfoldRule {
  text: string;
  segments: PathSegment[];
  /** Trailing `= value` / `!= value`. */
  condition?: { value: string; negate: boolean };
}

/** The bits of a linked-document node the resolver needs (MasterDetailNode fits). */
export interface UnfoldNode {
  doc: unknown;
  children: Record<string, UnfoldNode[]>;
}

// ------------------------------------------------------------------ parsing

/** Index of the first `!=` / `=` outside [ ] (-1 if none), and its length. */
function findOperator(text: string): { at: number; len: number } | null {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '[') depth++;
    else if (c === ']') depth--;
    else if (depth === 0 && c === '!' && text[i + 1] === '=') return { at: i, len: 2 };
    else if (depth === 0 && c === '=') return { at: i, len: 1 };
  }
  return null;
}

/** Split on `.` outside [ ]. */
function splitPath(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (c === '[') depth++;
    if (c === ']') depth--;
    if (c === '.' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');

function parseFilter(inner: string): ItemFilter | string {
  const body = inner.trim();
  if (body === '*' || body === '') return { kind: 'all' };
  if (/^\d+$/.test(body)) return { kind: 'index', index: Number(body) };
  const op = findOperator(body);
  if (!op) return { kind: 'eq', field: [], value: unquote(body), negate: false };
  const field = body.slice(0, op.at).trim();
  const value = unquote(body.slice(op.at + op.len));
  if (!value) return `Missing value after "${field} ${op.len === 2 ? '!=' : '='}"`;
  return { kind: 'eq', field: field ? field.split('.').map((f) => f.trim()) : [], value, negate: op.len === 2 };
}

/** Parse one rule; `error` says what is wrong in plain words. */
export function parseUnfoldRule(text: string): { rule?: UnfoldRule; error?: string } {
  const src = text.trim();
  if (!src) return { error: 'Type a path, e.g. contractors.role = POLICYHOLDER' };
  const op = findOperator(src);
  const pathText = op ? src.slice(0, op.at).trim() : src;
  let condition: UnfoldRule['condition'];
  if (op) {
    const value = unquote(src.slice(op.at + op.len));
    if (!value) return { error: 'Missing value after "="' };
    condition = { value, negate: op.len === 2 };
  }
  if (!pathText) return { error: 'Missing path before "="' };
  const segments: PathSegment[] = [];
  for (const part of splitPath(pathText)) {
    const m = /^(⛓)?\s*([^[\]]+?)\s*(?:\[(.*)\])?$/.exec(part);
    if (!m || !m[2]) return { error: `Can't read "${part}" — use name or name[field=value]` };
    const seg: PathSegment = { name: m[2].trim(), ...(m[1] ? { linked: true } : {}) };
    if (m[3] !== undefined) {
      const f = parseFilter(m[3]);
      if (typeof f === 'string') return { error: f };
      seg.filter = f;
    }
    segments.push(seg);
  }
  return { rule: { text: src, segments, ...(condition ? { condition } : {}) } };
}

/** Rules separated by ";" (empty parts ignored). */
export function parseUnfoldRules(text: string): { rules: UnfoldRule[]; error?: string } {
  const rules: UnfoldRule[] = [];
  for (const part of text.split(';')) {
    if (!part.trim()) continue;
    const r = parseUnfoldRule(part);
    if (r.error) return { rules, error: r.error };
    if (r.rule) rules.push(r.rule);
  }
  if (rules.length === 0) return { rules, error: 'Type a path, e.g. contractors.role = POLICYHOLDER' };
  return { rules };
}

// ------------------------------------------------------------------ values

/** Plain sub-document (not an EJSON wrapper such as { $oid } or { $date }). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return !(keys.length > 0 && keys.every((k) => k.startsWith('$')));
}

/** Text of a scalar (EJSON wrappers unwrapped), for comparisons. */
export function scalarText(v: unknown): string | undefined {
  if (v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object' && !Array.isArray(v)) {
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 1 && entries[0] && entries[0][0].startsWith('$')) {
      const inner = entries[0][1];
      return typeof inner === 'object' && inner !== null ? scalarText(inner) : String(inner);
    }
  }
  return undefined;
}

function matcher(value: string): (text: string | undefined) => boolean {
  const want = value.toLowerCase();
  if (!want.includes('*')) return (t) => t !== undefined && t.toLowerCase() === want;
  const re = new RegExp(`^${want.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return (t) => t !== undefined && re.test(t.toLowerCase());
}

function valueAtPath(v: unknown, path: string[]): unknown {
  let cur = v;
  for (const k of path) {
    if (!isPlainObject(cur)) return undefined;
    const key = findKey(cur, k);
    if (key === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Does a value (scalar, list of scalars, or an item's direct fields) match? */
function matchesValue(v: unknown, test: (t: string | undefined) => boolean, shallow: boolean): boolean {
  if (Array.isArray(v)) return v.some((x) => matchesValue(x, test, true));
  if (isPlainObject(v)) return shallow ? false : Object.values(v).some((x) => !isPlainObject(x) && matchesValue(x, test, true));
  return test(scalarText(v));
}

function itemMatches(item: unknown, f: ItemFilter, index: number): boolean {
  if (f.kind === 'all') return true;
  if (f.kind === 'index') return index === f.index;
  const test = matcher(f.value);
  const hit = f.field.length ? matchesValue(valueAtPath(item, f.field), test, true) : matchesValue(item, test, false);
  return f.negate ? !hit : hit;
}

/** Key of `obj` named like `name`: exact, any case, or with / without a trailing "s". */
function findKey(obj: Record<string, unknown>, name: string): string | undefined {
  if (name in obj) return name;
  const keys = Object.keys(obj);
  const lower = name.toLowerCase();
  return (
    keys.find((k) => k.toLowerCase() === lower) ??
    keys.find((k) => k.toLowerCase() === `${lower}s`) ??
    keys.find((k) => `${k.toLowerCase()}s` === lower)
  );
}

// ------------------------------------------------------------------ resolving

interface Place {
  id: string;
  value: unknown;
  /** Set when this place is a document that may have linked collections. */
  node?: UnfoldNode | undefined;
}

/**
 * Row ids to unfold in one root document so every match of `rule` shows.
 * `hits` counts the matches (0: nothing in this document).
 */
export function resolveUnfold(rule: UnfoldRule, rootId: string, doc: unknown, node?: UnfoldNode): { ids: string[]; hits: number } {
  const ids = new Set<string>();
  let hits = 0;
  const { segments, condition } = rule;
  const test = condition ? matcher(condition.value) : null;

  /** End of the path at `place` (reached through `trail`). */
  const finish = (place: Place, trail: string[]) => {
    if (!test || !condition) {
      hits++;
      for (const id of trail) ids.add(id);
      return;
    }
    // A list at the end: keep the items that match (any direct field, or the scalar itself).
    if (Array.isArray(place.value)) {
      place.value.forEach((item, i) => {
        const hit = matchesValue(item, test, false);
        if (hit !== condition.negate) {
          hits++;
          for (const id of trail) ids.add(id);
          ids.add(`${place.id}.[${i}]`);
        }
      });
      return;
    }
    const hit = matchesValue(place.value, test, true);
    if (hit !== condition.negate) {
      hits++;
      // The matching field itself is a scalar: unfolding stops at the item / document holding it.
      for (const id of trail.slice(0, -1)) ids.add(id);
    }
  };

  /** Items of a list (or linked documents), filtered, each walked on from segment `k`. */
  const items = (list: Place[], filter: ItemFilter | undefined, last: boolean, k: number, trail: string[]) => {
    if (!filter && last) {
      // `contractors` alone just opens the list; `contractors = X` also opens the items matching X.
      if (!test || !condition) {
        hits++;
        for (const id of trail) ids.add(id);
        return;
      }
      for (const p of list) {
        if (matchesValue(p.value, test, false) === condition.negate) continue;
        hits++;
        for (const id of trail) ids.add(id);
        ids.add(p.id);
      }
      return;
    }
    list.forEach((p, i) => {
      if (filter && !itemMatches(p.value, filter, i)) return;
      walk(p, k, [...trail, p.id]);
    });
  };

  const walk = (place: Place, k: number, trail: string[]) => {
    const seg = segments[k];
    if (!seg) {
      finish(place, trail);
      return;
    }
    const last = k === segments.length - 1;
    // Linked collection of a document: with ⛓, or when the document has no field of that name.
    const ownField = isPlainObject(place.value) ? findKey(place.value, seg.name) : undefined;
    if (place.node && (seg.linked || ownField === undefined)) {
      const rel = findKey(place.node.children as Record<string, unknown>, seg.name);
      if (rel !== undefined) {
        const relId = `${place.id}/⛓${rel}`;
        const list = (place.node.children[rel] ?? []).map((n, j) => ({ id: `${relId}/${j}`, value: n.doc, node: n }));
        items(list, seg.filter, last, k + 1, [...trail, relId]);
        return;
      }
    }
    if (seg.linked || !isPlainObject(place.value)) return;
    const key = ownField;
    if (key === undefined) return;
    const fieldId = `${place.id}.${key}`;
    const value = place.value[key];
    if (Array.isArray(value)) {
      const list = value.map((v, i) => ({ id: `${fieldId}.[${i}]`, value: v }));
      items(list, seg.filter, last, k + 1, [...trail, fieldId]);
      return;
    }
    if (seg.filter) {
      // A filter on a single sub-document: treat it as a one-item list.
      if (!itemMatches(value, seg.filter, 0)) return;
    }
    walk({ id: fieldId, value }, k + 1, [...trail, fieldId]);
  };

  walk({ id: rootId, value: doc, node }, 0, [rootId]);
  return { ids: [...ids], hits };
}

// ------------------------------------------------------------------ suggestions

/**
 * Paths worth suggesting for a result: sub-documents, lists, their fields, linked
 * collections, plus `list.field = VALUE` for fields with few distinct values
 * (roles, codes, types). Most useful first.
 */
export function unfoldSuggestions(docs: unknown[], nodes: (UnfoldNode | undefined)[] | null, limit = 300): string[] {
  const paths = new Map<string, number>();
  const values = new Map<string, Map<string, number>>();
  const add = (p: string) => paths.set(p, (paths.get(p) ?? 0) + 1);
  const addValue = (p: string, v: unknown) => {
    const t = scalarText(v);
    if (t === undefined || t.length > 40 || typeof v === 'boolean') return;
    const m = values.get(p) ?? new Map<string, number>();
    m.set(t, (m.get(t) ?? 0) + 1);
    values.set(p, m);
  };
  const visit = (v: unknown, prefix: string, depth: number, inList: boolean) => {
    if (depth > 3 || !isPlainObject(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (k === '_id') continue;
      const p = prefix ? `${prefix}.${k}` : k;
      if (Array.isArray(x)) {
        if (!x.some(isPlainObject)) continue;
        add(p);
        for (const item of x.slice(0, 30)) visit(item, p, depth + 1, true);
      } else if (isPlainObject(x)) {
        add(p);
        visit(x, p, depth + 1, inList);
      } else if (inList && !/id$/i.test(k)) {
        add(p);
        addValue(p, x);
      }
    }
  };
  const walkNode = (n: UnfoldNode, prefix: string, depth: number) => {
    visit(n.doc, prefix, depth, depth > 0);
    if (depth > 1) return;
    for (const [c, list] of Object.entries(n.children)) {
      const clash = isPlainObject(n.doc) && findKey(n.doc, c) !== undefined;
      const p = `${prefix ? `${prefix}.` : ''}${clash ? '⛓' : ''}${c}`;
      add(p);
      for (const child of list.slice(0, 20)) walkNode(child, p, depth + 1);
    }
  };
  docs.slice(0, 50).forEach((doc, i) => {
    const n = nodes?.[i];
    if (n) walkNode(n, '', 0);
    else visit(doc, '', 0, false);
  });
  const out: string[] = [];
  const sorted = [...paths.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [p] of sorted) {
    out.push(p);
    const vals = values.get(p);
    // Few distinct values: codes / roles / types worth offering as conditions.
    if (vals && vals.size >= 2 && vals.size <= 12) {
      for (const [v] of [...vals.entries()].sort((a, b) => b[1] - a[1])) out.push(`${p} = ${v}`);
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}
