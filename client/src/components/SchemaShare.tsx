import { useMemo, useState } from 'react';
import { copyText, downloadText, readText } from '../lib/clipboard';
import { mergeSchema, parseSchemaShare, schemaBundle, schemaMarkdown, schemaStats } from '../lib/schema';
import { scopeSchemas, useSchemas, useWorkspaceStore, type SchemaScope } from '../store/useWorkspaceStore';
import { useScopeName } from './SchemaManager';
import type { CollectionSchema } from '../types';
import { Button, ErrorBox, inputClass, Modal, toast } from './ui';

/**
 * Sharing a schema description (fields, roles, code dictionaries) without the
 * rest of the workspace: JSON for another LiteMongo (merged on import, nothing
 * of the receiver's is overwritten), Markdown for people (wiki, PR, chat).
 */

type Format = 'json' | 'markdown';

/** Exports the whole schema of a scope; collections can be left out one by one. */
export function ShareSchemaDialog({ scope, onClose }: { scope: SchemaScope; onClose: () => void }) {
  const scopeName = useScopeName(scope);
  /** On a connection: everything in effect there (global + own), or only its own schemas. */
  const [onlyOwn, setOnlyOwn] = useState(false);
  const effective = useSchemas(scope === 'global' ? null : scope);
  const config = useWorkspaceStore((s) => s.config);
  const schemas = useMemo(() => (onlyOwn && scope !== 'global' ? scopeSchemas(config, scope) : effective), [onlyOwn, scope, config, effective]);
  const workspaceName = useWorkspaceStore((s) => s.config.workspaceName);
  const documented = useMemo(() => Object.keys(schemas).filter((n) => schemaStats(schemas[n]).fields > 0 || schemas[n]?.description).sort(), [schemas]);
  /** Everything is exported unless left out here. */
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [format, setFormat] = useState<Format>('json');

  const selected = useMemo(() => {
    const out: Record<string, CollectionSchema> = {};
    for (const name of documented) if (!excluded.has(name)) out[name] = schemas[name] as CollectionSchema;
    return out;
  }, [documented, excluded, schemas]);
  const text = useMemo(
    () => (format === 'json' ? JSON.stringify(schemaBundle(selected), null, 2) : schemaMarkdown(selected, workspaceName ? `${workspaceName} — schema` : 'Schema')),
    [format, selected, workspaceName],
  );
  const count = Object.keys(selected).length;
  const slug = (scope === 'global' ? 'global' : scopeName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const baseName = `litemongo.schema.${slug || 'connection'}`;

  const toggle = (name: string) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <Modal
      title={`Export schema — ${scope === 'global' ? 'global' : `connection ${scopeName}`}`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={() => downloadText(`${baseName}.${format === 'json' ? 'json' : 'md'}`, text)} disabled={!count}>
            ⇩ Download
          </Button>
          <Button
            variant="primary"
            disabled={!count}
            onClick={async () => {
              if (await copyText(text)) toast(`Copied ${count} schema${count === 1 ? '' : 's'} (${format === 'json' ? 'JSON' : 'Markdown'})`);
              else toast('Clipboard blocked: select the text and copy it', 'error');
            }}
          >
            ⧉ Copy
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-zinc-400">
          Fields, types, roles, references and code dictionaries (code → meaning). JSON is imported in another LiteMongo with <b>⇩ Import</b> in the
          Schema window (or as part of litemongo.config.json); Markdown is for docs and chat.
        </p>
        {scope !== 'global' && (
          <div className="flex overflow-hidden self-start rounded border border-zinc-700 text-xs" role="radiogroup" aria-label="What to export">
            {(
              [
                [false, `As used on ${scopeName} (global + own)`],
                [true, `Only ${scopeName}'s own schemas`],
              ] as const
            ).map(([v, label]) => (
              <button
                key={String(v)}
                type="button"
                role="radio"
                aria-checked={onlyOwn === v}
                onClick={() => setOnlyOwn(v)}
                className={`px-2 py-1 ${onlyOwn === v ? 'bg-zinc-700 text-zinc-50' : 'text-zinc-400 hover:text-zinc-200'}`}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1">
          <span className="mr-1 text-xs text-zinc-500" title="Click a collection to leave it out">
            {count === documented.length ? `All ${count} collections` : `${count} of ${documented.length} collections`}
          </span>
          {documented.map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={!excluded.has(name)}
              onClick={() => toggle(name)}
              className={`rounded border px-1.5 py-0.5 font-mono text-xs ${!excluded.has(name) ? 'border-emerald-700 bg-emerald-950 text-emerald-200' : 'border-zinc-700 text-zinc-500 hover:text-zinc-200'}`}
            >
              {name}
            </button>
          ))}
          <button type="button" className="ml-1 text-xs text-zinc-500 underline hover:text-zinc-200" onClick={() => setExcluded(new Set())}>
            all
          </button>
          <button type="button" className="text-xs text-zinc-500 underline hover:text-zinc-200" onClick={() => setExcluded(new Set(documented))}>
            none
          </button>
          <div className="ml-auto flex overflow-hidden rounded border border-zinc-700 text-xs" role="radiogroup" aria-label="Format">
            {(['json', 'markdown'] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="radio"
                aria-checked={format === f}
                onClick={() => setFormat(f)}
                className={`px-2 py-0.5 ${format === f ? 'bg-zinc-700 text-zinc-50' : 'text-zinc-400 hover:text-zinc-100'}`}
              >
                {f === 'json' ? 'JSON' : 'Markdown'}
              </button>
            ))}
          </div>
        </div>
        <textarea
          readOnly
          aria-label="Shared schema"
          className={`${inputClass} h-[50vh] w-full font-mono text-xs`}
          value={count ? text : ''}
          placeholder="Pick at least one collection"
          onFocus={(e) => e.currentTarget.select()}
        />
      </div>
    </Modal>
  );
}

export function ImportSchemaDialog({ scope, onClose, onImported }: { scope: SchemaScope; onClose: () => void; onImported?: (first: string) => void }) {
  const config = useWorkspaceStore((s) => s.config);
  const schemas = scopeSchemas(config, scope);
  const scopeName = useScopeName(scope);
  const updateSchema = useWorkspaceStore((s) => s.updateSchema);
  const [text, setText] = useState('');
  const [replace, setReplace] = useState(false);

  const parsed = useMemo((): { schemas: Record<string, CollectionSchema> } | { error: Error } | null => {
    if (!text.trim()) return null;
    try {
      return { schemas: parseSchemaShare(text) };
    } catch (err) {
      return { error: err as Error };
    }
  }, [text]);
  const incoming = parsed && 'schemas' in parsed ? parsed.schemas : null;

  const apply = () => {
    if (!incoming) return;
    const names = Object.keys(incoming);
    for (const name of names) updateSchema(name, (mine) => (replace ? structuredClone(incoming[name] as CollectionSchema) : mergeSchema(mine, incoming[name] as CollectionSchema)), scope);
    toast(`Imported ${names.length} schema${names.length === 1 ? '' : 's'} into ${scope === 'global' ? 'the global schema' : `connection ${scopeName}`}`);
    if (names[0]) onImported?.(names[0]);
    onClose();
  };

  return (
    <Modal
      title={`Import schema — into ${scope === 'global' ? 'the global schema' : `connection ${scopeName} (its own schema)`}`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={apply} disabled={!incoming}>
            {replace ? 'Replace' : 'Merge'} {incoming ? Object.keys(incoming).length : ''}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm text-zinc-400">
          Paste a schema shared from LiteMongo (or a whole litemongo.config.json — only its <code>schemas</code> are taken).
        </p>
        <div className="flex items-center gap-2">
          <Button
            onClick={async () => {
              const clip = await readText();
              if (clip === null) toast('Clipboard blocked: paste with Ctrl/⌘+V into the box', 'error');
              else setText(clip);
            }}
          >
            ⧉ From clipboard
          </Button>
          <label className="cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm text-zinc-100 hover:bg-zinc-700">
            ⇧ From file…
            <input type="file" accept=".json,application/json" className="sr-only" onChange={async (e) => setText((await e.target.files?.[0]?.text()) ?? '')} />
          </label>
          <label className="ml-auto flex items-center gap-1.5 text-sm text-zinc-300" title="Merge keeps everything you wrote and only adds new fields, codes and meanings. Replace takes the shared schema as is.">
            <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
            Replace instead of merge
          </label>
        </div>
        <textarea
          aria-label="Schema to import"
          className={`${inputClass} h-48 w-full font-mono text-xs`}
          placeholder='{ "kind": "litemongo.schema", "schemas": { … } }'
          value={text}
          onChange={(e) => setText(e.target.value)}
          spellCheck={false}
        />
        {parsed && 'error' in parsed && <ErrorBox error={parsed.error} />}
        {incoming && (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-zinc-500">
              <tr>
                <th className="py-1 font-semibold">Collection</th>
                <th className="py-1 text-right font-semibold">Fields</th>
                <th className="py-1 text-right font-semibold">Codes</th>
                <th className="py-1 text-right font-semibold">Meanings</th>
                <th className="py-1 pl-3 font-semibold">Effect</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(incoming).map(([name, s]) => {
                const st = schemaStats(s);
                const exists = !!schemas[name];
                return (
                  <tr key={name} className="border-t border-zinc-800">
                    <td className="py-1 font-mono">{name}</td>
                    <td className="py-1 text-right">{st.fields}</td>
                    <td className="py-1 text-right">{st.codes}</td>
                    <td className="py-1 text-right">{st.meanings}</td>
                    <td className={`py-1 pl-3 text-xs ${exists ? (replace ? 'text-amber-300' : 'text-sky-300') : 'text-emerald-400'}`}>
                      {exists ? (replace ? 'replaces yours' : 'merged into yours') : 'new'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Modal>
  );
}
