import { Fragment } from 'react';
import { classify, shellText, sortKey, type ValueKind } from '../lib/ejson';
import { codeMeaning, fieldDefAt } from '../lib/schema';
import { badgeFieldFor } from '../store/useWorkspaceStore';
import type { CollectionSchema } from '../types';

/** Shared, read-only renderers for canonical-EJSON values (tree, tables, popovers). */

export const KIND_CLASS: Record<ValueKind, string> = {
  objectId: 'text-amber-300',
  date: 'text-sky-300',
  decimal: 'text-emerald-300',
  int: 'text-emerald-300',
  long: 'text-emerald-300',
  double: 'text-emerald-300',
  string: 'text-orange-200',
  bool: 'text-violet-300',
  null: 'text-zinc-500 italic',
  uuid: 'text-amber-300',
  binary: 'text-zinc-400',
  regex: 'text-pink-300',
  timestamp: 'text-sky-300',
  other: 'text-zinc-300',
  object: 'text-zinc-500',
  array: 'text-zinc-500',
};

export function Scalar({ value, typed = true, meaning }: { value: unknown; typed?: boolean; meaning?: string | undefined }) {
  const c = classify(value);
  const text = typed ? shellText(value) : c.text;
  return (
    <span className={`${KIND_CLASS[c.kind]}${meaning ? ' underline decoration-zinc-600 decoration-dotted underline-offset-2' : ''}`} title={meaning ? `${text} — ${meaning}` : c.type}>
      {text}
    </span>
  );
}

/** A key value (e.g. COVER_COLLISION, POL-2026-0001) naming a row: quiet bold text. */
export function KeyValue({ value, title }: { value: unknown; title?: string | undefined }) {
  const text = value === undefined ? '∅' : classify(value).text;
  return (
    <span className="font-mono font-semibold whitespace-nowrap text-zinc-100" title={title}>
      {text}
    </span>
  );
}

/** Comma-separated values with a muted "+N" for the rest. */
export function KeyList({ values, title, max = 3 }: { values: unknown[]; title?: string | undefined; max?: number }) {
  const shown = values.slice(0, max);
  return (
    <span className="whitespace-nowrap text-zinc-200" title={title}>
      {shown.map((v) => (v === undefined ? '∅' : classify(v).text)).join(', ')}
      {values.length > shown.length && <span className="text-zinc-500"> +{values.length - shown.length}</span>}
    </span>
  );
}

/** Compact one-line rendering for table cells and collapsed tree nodes. */
export function Compact({ value, schema, path }: { value: unknown; schema: CollectionSchema | undefined; path: string[] }) {
  const c = classify(value);
  if (c.kind === 'array') {
    const items = value as unknown[];
    const key = badgeFieldFor(schema, path, items[0]);
    if (key && items.length > 0) {
      const values = items.map((item) => (item as Record<string, unknown> | null)?.[key]);
      return <KeyList values={values} title={withMeanings(key, values, fieldDefAt(schema, [...path, key]))} />;
    }
    if (items.length > 0 && items.every((v) => !['object', 'array'].includes(classify(v).kind))) {
      return (
        <span className="text-zinc-400">
          [{items.slice(0, 4).map((v, i) => (
            <Fragment key={i}>
              {i > 0 && ', '}
              <Scalar value={v} typed={false} meaning={codeMeaning(fieldDefAt(schema, path), v)} />
            </Fragment>
          ))}
          {items.length > 4 && `, … ${items.length - 4} more`}]
        </span>
      );
    }
    return <span className="text-zinc-500">[{items.length} items]</span>;
  }
  if (c.kind === 'object') {
    const obj = value as Record<string, unknown>;
    const key = badgeFieldFor(schema, path, obj);
    if (key && obj[key] !== undefined) return <KeyList values={[obj[key]]} title={withMeanings(key, [obj[key]], fieldDefAt(schema, [...path, key]))} />;
    const entries = Object.entries(obj);
    const shown = entries.slice(0, 3);
    return (
      <span className="text-zinc-500">
        {shown.map(([k, v], i) => {
          const kind = classify(v).kind;
          return (
            <Fragment key={k}>
              {i > 0 && ' · '}
              {k}
              {kind !== 'object' && kind !== 'array' && (
                <>
                  {' '}
                  <Scalar value={v} typed={false} />
                </>
              )}
            </Fragment>
          );
        })}
        {entries.length > shown.length && ` · +${entries.length - shown.length}`}
      </span>
    );
  }
  return <Scalar value={value} typed={false} meaning={codeMeaning(fieldDefAt(schema, path), value)} />;
}

/** Tooltip of a key list: the key field, then `CODE — meaning` for documented codes. */
function withMeanings(key: string, values: unknown[], def: ReturnType<typeof fieldDefAt>): string {
  const lines = [...new Set(values.map((v) => (codeMeaning(def, v) ? `${String(v)} — ${codeMeaning(def, v)}` : '')).filter(Boolean))];
  return lines.length ? `${key}\n${lines.join('\n')}` : key;
}

/** tanstack sortingFn over EJSON cell values (numbers numerically, the rest as text). */
export function compareEjson(x: unknown, y: unknown): number {
  const a = sortKey(x);
  const b = sortKey(y);
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}
