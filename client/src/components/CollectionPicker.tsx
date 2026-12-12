import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, defaultDbFromUri } from '../lib/api';
import { contextFor, type ConnectionProfile } from '../store/useConnectionStore';
import { useSessionStore } from '../store/useSessionStore';
import { useTabStore, type QueryTab } from '../store/useTabStore';
import { inputClass, useServerInfo } from './ui';

const SYSTEM_DBS = ['admin', 'config', 'local'];
const MAX_SHOWN = 10;

/**
 * New-tab collection chooser: type part of a name, ↑ ↓ to pick, Enter opens it
 * in this tab. Uses the same cached database / collection lists as the sidebar.
 */
export function CollectionPicker({ tab, profile }: { tab: QueryTab; profile: ConnectionProfile }) {
  const updateTab = useTabStore((s) => s.updateTab);
  const browseDb = useSessionStore((s) => s.browseDb[profile.id]);
  const setBrowseDb = useSessionStore((s) => s.setBrowseDb);
  const forceReadOnly = useServerInfo().data?.forceReadOnly ?? false;
  const conn = contextFor(profile, forceReadOnly);
  const uriDb = defaultDbFromUri(profile.uri);

  const dbs = useQuery({ queryKey: ['databases', profile.id, profile.uri], queryFn: () => api.databases(conn), staleTime: 60_000 });
  const dbNames = dbs.data?.databases ?? (uriDb ? [uriDb] : []);
  const db = tab.db ?? browseDb ?? uriDb ?? dbNames.find((n) => !SYSTEM_DBS.includes(n)) ?? null;
  const cols = useQuery({
    queryKey: ['collections', profile.id, profile.uri, db],
    queryFn: () => api.collections(conn, db as string),
    enabled: !!db,
    staleTime: 60_000,
  });

  const [text, setText] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);

  const needle = text.trim().toLowerCase();
  const all = cols.data?.collections ?? [];
  const matches = useMemo(() => {
    const hits = all.filter((c) => c.toLowerCase().includes(needle));
    // Names starting with the text first, then the rest alphabetically.
    return hits.sort((a, b) => Number(!a.toLowerCase().startsWith(needle)) - Number(!b.toLowerCase().startsWith(needle)) || a.localeCompare(b));
  }, [all, needle]);
  const shown = matches.slice(0, MAX_SHOWN);
  useEffect(() => setCursor(0), [needle]);

  const open = (name: string) => {
    if (!db || !name.trim()) return;
    updateTab(tab.id, { db, collection: name.trim(), lastRun: null });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') setCursor((c) => Math.min(c + 1, Math.max(shown.length - 1, 0)));
    else if (e.key === 'ArrowUp') setCursor((c) => Math.max(c - 1, 0));
    // A name nobody has yet still opens: find() on a missing collection is just empty.
    else if (e.key === 'Enter') open(shown[cursor] ?? text);
    else return;
    e.preventDefault();
  };

  return (
    <div className="flex w-[28rem] max-w-full flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <select
          aria-label="Database"
          className={`${inputClass} w-40 py-1 font-mono text-xs`}
          value={db ?? ''}
          onChange={(e) => {
            const next = e.target.value || null;
            setBrowseDb(profile.id, next);
            updateTab(tab.id, { db: next });
          }}
        >
          {!db && <option value="">Database…</option>}
          {dbNames.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
          {db && !dbNames.includes(db) && <option value={db}>{db}</option>}
        </select>
        <input
          ref={inputRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Collection name…"
          aria-label="Collection to open"
          spellCheck={false}
          className={`${inputClass} min-w-0 flex-1 py-1 font-mono`}
        />
      </div>
      <ul className="flex flex-col rounded border border-zinc-800" role="listbox" aria-label="Collections">
        {cols.isLoading && <li className="px-2 py-1 text-xs text-zinc-500">Loading…</li>}
        {shown.map((name, i) => (
          <li key={name} role="option" aria-selected={i === cursor}>
            <button
              type="button"
              onMouseEnter={() => setCursor(i)}
              onClick={() => open(name)}
              className={`w-full truncate px-2 py-1 text-left font-mono text-sm ${i === cursor ? 'bg-zinc-800 text-zinc-50' : 'text-zinc-300'}`}
            >
              {name}
            </button>
          </li>
        ))}
        {matches.length > shown.length && <li className="px-2 py-1 text-xs text-zinc-500">+{matches.length - shown.length} more — type to narrow</li>}
        {cols.data && shown.length === 0 && needle && (
          <li className="px-2 py-1 text-xs text-zinc-500">
            No collection matches — Enter opens <span className="font-mono text-zinc-300">{text.trim()}</span> anyway
          </li>
        )}
      </ul>
    </div>
  );
}
