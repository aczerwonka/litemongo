import { useMutation, useQuery } from '@tanstack/react-query';
import { createContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type ConnectionContext } from '../lib/api';
import { parseQueryText, shellText } from '../lib/ejson';
import type { EjsonDoc } from '../types';
import { JsonEditor } from './JsonEditor';
import { Button, ErrorBox, Modal, toast } from './ui';
import { HelpTip } from './Help';

/**
 * Row-level edit / delete for the root grid of a query tab. Provided by the
 * query workspace; null where documents are not editable (recipes, scripts).
 */
export interface DocActions {
  edit: (index: number) => void;
  remove: (index: number) => void;
  /** Why writes are blocked (read-only), or null. */
  blocked: string | null;
  /** Right-click on a document row: open the row menu at the pointer. */
  openMenu: (index: number, x: number, y: number) => void;
}

/** Right-click menu of one document row. */
export function RowMenu({
  x,
  y,
  blocked,
  selectedCount,
  onEdit,
  onDelete,
  onDeleteSelected,
  onClose,
}: {
  x: number;
  y: number;
  blocked: string | null;
  /** Selected rows, when the clicked row is one of them and there are several. */
  selectedCount: number;
  onEdit: () => void;
  onDelete: () => void;
  onDeleteSelected: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.min(y, window.innerHeight - r.height - 8) });
  }, [x, y]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onClose);
    document.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onClose);
      document.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);
  const item = (label: string, action: () => void, danger = false) => (
    <button
      type="button"
      role="menuitem"
      disabled={!!blocked}
      title={blocked ?? undefined}
      onClick={() => {
        onClose();
        action();
      }}
      className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left disabled:cursor-not-allowed disabled:opacity-40 ${
        danger ? 'text-red-300 hover:bg-red-900/60' : 'hover:bg-zinc-700'
      }`}
    >
      {label}
    </button>
  );
  return (
    <div
      ref={ref}
      role="menu"
      className="fixed z-50 min-w-48 rounded-md border border-zinc-700 bg-zinc-900 p-1 text-sm text-zinc-200 shadow-xl"
      style={pos}
      onContextMenu={(e) => e.preventDefault()}
    >
      {item('✎ Edit document', onEdit)}
      {item('🗑 Delete document', onDelete, true)}
      {selectedCount > 1 && item(`🗑 Delete ${selectedCount} selected`, onDeleteSelected, true)}
      {blocked && <div className="max-w-64 px-2 py-1 text-xs text-zinc-500">{blocked}</div>}
    </div>
  );
}
export const DocActionsContext = createContext<DocActions | null>(null);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Canonical EJSON -> text that is easier to edit but parses back to the same
 * BSON types: Int32 as a plain integer, non-integral Double as a plain number,
 * dates as ISO strings. Everything else (ObjectId, Long, Decimal128, a Double
 * like 5.0…) keeps its `$type` wrapper.
 */
export function toEditable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(toEditable);
  if (!isObj(v)) return v;
  const keys = Object.keys(v);
  if (keys.length === 1) {
    if (typeof v.$numberInt === 'string') return Number(v.$numberInt);
    if (typeof v.$numberDouble === 'string') {
      const n = Number(v.$numberDouble);
      // Plain 5.5 parses back as Double; plain 5 would come back as Int32, so 5.0 stays wrapped.
      if (Number.isFinite(n) && !Number.isInteger(n) && String(n) === v.$numberDouble) return n;
      return v;
    }
    if (isObj(v.$date) && typeof v.$date.$numberLong === 'string') {
      const ms = Number(v.$date.$numberLong);
      if (ms >= 0 && ms < 253402300800000) return { $date: new Date(ms).toISOString() };
      return v;
    }
  }
  return Object.fromEntries(keys.map((k) => [k, toEditable(v[k])]));
}

/** Edit one document as Extended JSON; saves with replaceOne by _id. */
export function DocumentEditor({
  conn,
  db,
  collection,
  id,
  onClose,
  onSaved,
}: {
  conn: ConnectionContext;
  db: string;
  collection: string;
  id: unknown;
  onClose: () => void;
  onSaved: () => void;
}) {
  // Always edit the full stored document, never the projected row from the grid.
  const loaded = useQuery({
    queryKey: ['doc-edit', conn.uri, db, collection, JSON.stringify(id)],
    queryFn: () => api.getDocument(conn, { db, collection, id }),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const [text, setText] = useState<string | null>(null);
  const original = loaded.data ? JSON.stringify(toEditable(loaded.data.document), null, 2) : '';
  const value = text ?? original;
  const dirty = text !== null && text !== original;

  const save = useMutation({
    mutationFn: async () => {
      const document = parseQueryText(value, 'Document') as EjsonDoc;
      return api.updateDocument(conn, { db, collection, id, document });
    },
    onSuccess: (res) => {
      toast(res.modified > 0 ? `Saved ${collection} ${shellText(id)}` : 'No changes to save');
      onSaved();
      onClose();
    },
  });

  const close = () => {
    if (dirty && !window.confirm('Discard unsaved changes?')) return;
    onClose();
  };

  return (
    <Modal
      size="full"
      title={
        <span className="font-mono text-sm">
          ✎ {db}.{collection} <span className="text-zinc-400">{shellText(id)}</span> <HelpTip id="edit-delete" />
        </span>
      }
      onClose={close}
      footer={
        <>
          <span className="mr-auto self-center text-xs text-zinc-500">
            Extended JSON: {'{"$oid": …}'}, {'{"$date": "…"}'}, {'{"$numberLong": "…"}'}; ObjectId("…") / ISODate("…") also accepted. _id cannot change. Ctrl/Cmd+Enter saves.
          </span>
          <Button variant="ghost" onClick={() => setText(null)} disabled={!dirty || save.isPending}>
            Revert
          </Button>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={() => save.mutate()} disabled={!loaded.data || !dirty || save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="flex h-full flex-col gap-2">
        {loaded.isPending && <div className="text-sm text-zinc-500">Loading document…</div>}
        <ErrorBox error={loaded.error} />
        <ErrorBox error={save.error} />
        {loaded.data && (
          <div className="grid min-h-0 flex-1">
              <JsonEditor
                path={`edit/${db}/${collection}/${JSON.stringify(id)}.json`}
                label="Document"
                value={value}
                onChange={setText}
                completion={{ collection, kind: 'document', conn, db }}
                onRun={() => {
                  if (dirty && !save.isPending) save.mutate();
                }}
              />
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Confirm and delete the selected documents by _id. */
export function DeleteDocuments({
  conn,
  db,
  collection,
  ids,
  envLabel,
  onClose,
  onDeleted,
}: {
  conn: ConnectionContext;
  db: string;
  collection: string;
  ids: unknown[];
  envLabel: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const remove = useMutation({
    mutationFn: () => api.deleteDocuments(conn, { db, collection, ids }),
    onSuccess: (res) => {
      toast(`Deleted ${res.deleted} document${res.deleted === 1 ? '' : 's'} from ${collection}`);
      onDeleted();
      onClose();
    },
  });
  const n = ids.length;
  return (
    <Modal
      title={`Delete ${n} document${n === 1 ? '' : 's'}?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" autoFocus onClick={() => remove.mutate()} disabled={remove.isPending}>
            {remove.isPending ? 'Deleting…' : `🗑 Delete ${n}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p>
          Permanently delete {n} document{n === 1 ? '' : 's'} from{' '}
          <span className="font-mono text-zinc-100">
            {db}.{collection}
          </span>{' '}
          on <span className="font-semibold">{envLabel}</span>. This cannot be undone (copy them as EJSON first if you may need them).
        </p>
        <ul className="max-h-48 overflow-auto rounded bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-400">
          {ids.slice(0, 50).map((id) => (
            <li key={JSON.stringify(id)}>_id: {shellText(id)}</li>
          ))}
          {n > 50 && <li>… and {n - 50} more</li>}
        </ul>
        <p className="text-xs text-zinc-500">Linked documents in other collections are not touched.</p>
        <ErrorBox error={remove.error} />
      </div>
    </Modal>
  );
}
