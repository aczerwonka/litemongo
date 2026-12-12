import { useMemo, useState } from "react";
import type {
  CollectionSchema,
  EjsonDoc,
  MasterDetailNode,
  RelationLevel,
} from "../types";
import type { DistinctScan } from "./DistinctPopover";
import { DocTree } from "./DocTree";
import { Grid, rootSource, type GridRow, type TableSource } from "./Grid";
import { sectionId, sectionsFor, type Section } from "./MasterDetailView";
import { Dropdown } from "./ui";

/**
 * Nested Tabular View (table-in-table). Rows start folded; an unfolded row shows
 * one line of chips — its linked collections (⛓) first, then embedded arrays
 * (▤) and objects (◇), plus its JSON document — and a chip opens that section's
 * table. What is open is shared by every row (and kept per tab): open covers[]
 * once and every unfolded policy shows its covers. Detail rows unfold the same
 * way. Everything shown was already fetched by the batched $in engine.
 */

const MAX_DEPTH = 4;

/** Guide rule per level, drawn down the left of a row's unfolded details. */
const LEVEL_RULE: Record<number, string> = {
  2: "border-zinc-600",
  3: "border-zinc-500",
  4: "border-zinc-400",
};

const KIND_STYLE = {
  relation: {
    rule: "border-emerald-700",
    icon: "⛓",
    text: "text-emerald-300",
    chip: "text-emerald-300",
  },
  array: {
    rule: "border-zinc-600",
    icon: "▤",
    text: "text-sky-300",
    chip: "text-zinc-300",
  },
  object: {
    rule: "border-zinc-700",
    icon: "◇",
    text: "text-violet-300",
    chip: "text-zinc-400",
  },
} as const;

const KIND_ORDER: Record<Section["kind"], number> = {
  relation: 0,
  array: 1,
  object: 2,
};

/** Chip text: sections inside a linked collection carry its name ("claims2 › items[]"). */
function chipLabel(k: SectionKind, root: string): string {
  return k.kind !== "relation" && k.collection !== root
    ? `${k.collection} › ${k.label}`
    : k.label;
}

export interface NestedTableViewProps {
  collection: string;
  docs: EjsonDoc[];
  nodes: MasterDetailNode[] | null;
  schemas: Record<string, CollectionSchema>;
  levels: RelationLevel[];
  selection: Set<number>;
  onSelectionChange: (selection: Set<number>) => void;
  scanDistinct?: DistinctScan | undefined;
  hiddenSections: string[];
  onHiddenSectionsChange: (hidden: string[]) => void;
  shownSections?: string[];
  onShownSectionsChange?: (shown: string[]) => void;
  nestedUnfold?: boolean | null;
  onNestedUnfoldChange?: (open: boolean) => void;
  nestedJson?: boolean;
  onNestedJsonChange?: (on: boolean) => void;
}

interface SectionKind {
  id: string;
  kind: Section["kind"];
  label: string;
  /** Collection whose documents hold this section's rows (the linked one for ⛓ and below it). */
  collection: string;
  depth: number;
  /** Section the rows of this one live in (undefined at level 2). */
  parent: string | undefined;
  /** Rows (over the whole result) that have at least one item in it. */
  count: number;
}

/** Which detail sections are open: linked collections unless hidden, arrays / objects only when shown. */
interface Visibility {
  hidden: Set<string>;
  shown: Set<string>;
}
const isVisible = (v: Visibility, id: string, kind: Section["kind"]) =>
  kind === "relation" ? !v.hidden.has(id) : v.shown.has(id);

/** How rows unfold: open sections, the JSON document open too, "Unfold all" used; `toggle` opens / closes a section everywhere. */
interface UnfoldOpts {
  visibility: Visibility;
  json: boolean;
  all: boolean;
  toggle: (id: string, kind: Section["kind"], on: boolean) => void;
  toggleJson: () => void;
}

/** Every kind of detail section present in the result, parents before their children. */
function sectionKinds(
  rows: GridRow[],
  source: TableSource,
  schemas: Record<string, CollectionSchema>,
  levels: RelationLevel[],
): SectionKind[] {
  const found = new Map<string, SectionKind>();
  const walk = (
    row: GridRow,
    src: TableSource,
    depth: number,
    parent: string | undefined,
  ) => {
    for (const s of sectionsFor(row, src, schemas, levels, { objects: true })) {
      const id = sectionId(s);
      const entry = found.get(id) ?? {
        id,
        kind: s.kind,
        label: s.label,
        collection: s.source.collection,
        depth,
        parent,
        count: 0,
      };
      if (s.rows.length > 0) entry.count += 1;
      found.set(id, entry);
      if (depth < MAX_DEPTH)
        for (const r of s.rows) walk(r, s.source, depth + 1, id);
    }
  };
  for (const row of rows) walk(row, source, 2, undefined);
  // Tree order: every section right after its parent.
  const all = [...found.values()];
  const out: SectionKind[] = [];
  const add = (parent: string | undefined) => {
    for (const k of all) {
      if (k.parent !== parent) continue;
      out.push(k);
      add(k.id);
    }
  };
  add(undefined);
  return out;
}

export function NestedTableView({
  collection,
  docs,
  nodes,
  schemas,
  levels,
  selection,
  onSelectionChange,
  scanDistinct,
  hiddenSections,
  onHiddenSectionsChange,
  shownSections = [],
  onShownSectionsChange,
  nestedUnfold = null,
  onNestedUnfoldChange,
  nestedJson = false,
  onNestedJsonChange,
}: NestedTableViewProps) {
  const rows = useMemo<GridRow[]>(
    () => docs.map((doc, index) => ({ index, doc, node: nodes?.[index] })),
    [docs, nodes],
  );
  const source = useMemo(
    () => rootSource(collection, schemas, docs[0]),
    [collection, schemas, docs],
  );
  const kinds = useMemo(
    () => sectionKinds(rows, source, schemas, levels),
    [rows, source, schemas, levels],
  );
  const [active, setActive] = useState<number | null>(null);
  // Bumping the key re-mounts the grid with every row folded / unfolded. Folded until "Unfold all" (kept per tab).
  const [unfoldAll, setUnfoldAll] = useState(nestedUnfold ?? false);
  const [jsonLocal, setJsonLocal] = useState(nestedJson);
  const json = onNestedJsonChange ? nestedJson : jsonLocal;
  const setJson = onNestedJsonChange ?? setJsonLocal;
  const [generation, setGeneration] = useState(0);
  const visibility = useMemo<Visibility>(
    () => ({ hidden: new Set(hiddenSections), shown: new Set(shownSections) }),
    [hiddenSections, shownSections],
  );
  const byId = useMemo(() => new Map(kinds.map((k) => [k.id, k])), [kinds]);

  const setAll = (open: boolean) => {
    setUnfoldAll(open);
    onNestedUnfoldChange?.(open);
    setGeneration((g) => g + 1);
  };

  /** Open / close several sections at once: linked ones via `hidden`, arrays and objects via `shown`. */
  const setMany = (
    list: { id: string; kind: Section["kind"] }[],
    on: boolean,
  ) => {
    const linked = new Set(
      list.filter((k) => k.kind === "relation").map((k) => k.id),
    );
    const embedded = new Set(
      list.filter((k) => k.kind !== "relation").map((k) => k.id),
    );
    if (linked.size)
      onHiddenSectionsChange(
        on
          ? hiddenSections.filter((id) => !linked.has(id))
          : [...new Set([...hiddenSections, ...linked])],
      );
    if (embedded.size && onShownSectionsChange)
      onShownSectionsChange(
        on
          ? [...new Set([...shownSections, ...embedded])]
          : shownSections.filter((id) => !embedded.has(id)),
      );
  };
  const setVisible = (k: { id: string; kind: Section["kind"] }, on: boolean) =>
    setMany([k], on);

  const opts = useMemo<UnfoldOpts>(
    () => ({
      visibility,
      json,
      all: unfoldAll,
      toggle: (id, kind, on) => setVisible({ id, kind }, on),
      toggleJson: () => setJson(!json),
    }),
    // setVisible / setJson close over the props listed here.
    [
      visibility,
      json,
      unfoldAll,
      hiddenSections,
      shownSections,
      onHiddenSectionsChange,
      onShownSectionsChange,
      setJson,
    ],
  );

  /** Every section below `k` (its rows' sections, theirs, …). */
  const descendants = (k: SectionKind): SectionKind[] => {
    const out: SectionKind[] = [];
    const add = (id: string) => {
      for (const c of kinds) {
        if (c.parent !== id) continue;
        out.push(c);
        add(c.id);
      }
    };
    add(k.id);
    return out;
  };
  /** Open / close a whole group: closed when anything in it is open, else everything opens. */
  const toggleGroup = (group: SectionKind[]) => {
    const anyOn = group.some((k) => isVisible(visibility, k.id, k.kind));
    setMany(group, !anyOn);
  };

  /** Open, and so is every section it lives in. */
  const reachable = (k: SectionKind): boolean => {
    for (
      let p = k.parent ? byId.get(k.parent) : undefined;
      p;
      p = p.parent ? byId.get(p.parent) : undefined
    ) {
      if (!isVisible(visibility, p.id, p.kind)) return false;
    }
    return true;
  };
  const on = kinds.filter((k) => isVisible(visibility, k.id, k.kind));
  const tool = "rounded px-1.5 py-0.5 hover:bg-zinc-800 hover:text-zinc-100";

  return (
    <div className="flex h-full flex-col">
      <div className="relative z-[32] flex shrink-0 flex-wrap items-center gap-1.5 border-b border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-400">
        {kinds.length > 0 && (
          <Dropdown
            heading="Detail sections"
            label={
              <span>
                Details: {on.length} of {kinds.length} open
              </span>
            }
            title="Choose which linked collections, arrays and objects open under every unfolded row"
            width={440}
          >
            <SectionPicker
              kinds={kinds}
              root={collection}
              visibility={visibility}
              reachable={reachable}
              canShowObjects={!!onShownSectionsChange}
              onToggle={setVisible}
              descendants={descendants}
              onToggleGroup={toggleGroup}
              onReset={() => {
                onHiddenSectionsChange([]);
                onShownSectionsChange?.([]);
              }}
            />
          </Dropdown>
        )}
        <button type="button" className={tool} onClick={() => setAll(true)}>
          Unfold all
        </button>
        <button type="button" className={tool} onClick={() => setAll(false)}>
          Fold all
        </button>
        <span className="ml-auto text-zinc-500">
          Click a row to unfold it, a chip to open that section in every row
        </span>
      </div>
      <div className="relative min-h-0 flex-1">
        {/*
          Fixed cover over the top edge of the scroll area. While scrolling, Chrome can move the content a frame
          ahead of the sticky table header, so a sliver of rows showed above it; this strip (the header's own
          top padding colour) never scrolls, so nothing shows through there.
        */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 z-[31] h-1.5 bg-zinc-900"
        />
        <Grid
          key={generation}
          rows={rows}
          source={source}
          schemas={schemas}
          levels={levels}
          active={active}
          onActive={setActive}
          selection={selection}
          onSelectionChange={onSelectionChange}
          scanDistinct={scanDistinct}
          inlineTree
          separated
          defaultExpanded={unfoldAll}
          canExpand={() => true}
          renderExpanded={(row) => (
            <Details
              row={row}
              source={source}
              schemas={schemas}
              levels={levels}
              depth={2}
              opts={opts}
            />
          )}
          maxColumns={30}
        />
      </div>
    </div>
  );
}

/**
 * Popup tree of every detail section: each one sits under the section its rows
 * live in (so `claims2 › items[]` hangs under ⛓ claims2). Changes apply live.
 */
function SectionPicker({
  kinds,
  root,
  visibility,
  reachable,
  canShowObjects,
  onToggle,
  descendants,
  onToggleGroup,
  onReset,
}: {
  kinds: SectionKind[];
  root: string;
  visibility: Visibility;
  reachable: (k: SectionKind) => boolean;
  canShowObjects: boolean;
  onToggle: (k: SectionKind, on: boolean) => void;
  descendants: (k: SectionKind) => SectionKind[];
  onToggleGroup: (group: SectionKind[]) => void;
  onReset: () => void;
}) {
  const [filter, setFilter] = useState("");
  const needle = filter.toLowerCase();
  const list = kinds.filter(
    (k) => !needle || chipLabel(k, root).toLowerCase().includes(needle),
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          value={filter}
          placeholder="Filter…"
          aria-label="Filter sections"
          spellCheck={false}
          onChange={(e) => setFilter(e.target.value)}
          className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-600"
        />
        <button
          type="button"
          onClick={onReset}
          className="rounded px-1.5 py-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          title="Linked collections open, arrays and objects closed"
        >
          Reset
        </button>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
        {(["relation", "array", "object"] as const).map((kind) => (
          <span key={kind} className={KIND_STYLE[kind].text}>
            {KIND_STYLE[kind].icon}{" "}
            {kind === "relation"
              ? "linked collection (open by default)"
              : kind === "array"
                ? "embedded array"
                : "embedded object"}
          </span>
        ))}
      </div>
      <ul className="border-t border-zinc-800 pt-1">
        {list.map((k) => {
          const style = KIND_STYLE[k.kind];
          const checked = isVisible(visibility, k.id, k.kind);
          const disabled = k.kind === "object" && !canShowObjects;
          const ok = reachable(k);
          const below = descendants(k);
          const belowOn = below.filter((c) =>
            isVisible(visibility, c.id, c.kind),
          ).length;
          // Inside a linked collection, show the path relative to it.
          return (
            <li key={k.id} className="flex items-center gap-1">
              <label
                className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded py-0.5 pr-1 hover:bg-zinc-800 ${ok ? "" : "opacity-50"} ${k.kind === "relation" ? "mt-1" : ""}`}
                style={{ paddingLeft: 4 + (k.depth - 2) * 16 }}
                title={
                  ok
                    ? `${chipLabel(k, root)} — in ${k.count} row${k.count === 1 ? "" : "s"}`
                    : "Shown only once the section it lives in is on"
                }
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={(e) => onToggle(k, e.target.checked)}
                />
                <span className={`w-3 shrink-0 text-center ${style.text}`}>
                  {style.icon}
                </span>
                <span
                  className={`truncate font-mono ${k.kind === "relation" ? "font-semibold text-emerald-200" : "text-zinc-100"}`}
                >
                  {k.label}
                </span>
                <span className="ml-auto shrink-0 text-[11px] text-zinc-500">
                  L{k.depth} · {k.count}
                </span>
              </label>
              {below.length > 0 ? (
                <button
                  type="button"
                  onClick={() => onToggleGroup(below)}
                  title={`Everything under ${k.label} (${below.length} section${below.length === 1 ? "" : "s"}, ${belowOn} on): ${belowOn ? "close all" : "open all"}`}
                  className={`w-14 shrink-0 rounded border px-1 text-center text-[10px] ${
                    belowOn
                      ? "border-zinc-600 text-zinc-300 hover:bg-zinc-800"
                      : "border-zinc-800 text-zinc-600 hover:text-zinc-300"
                  } ${k.kind === "relation" ? "mt-1" : ""}`}
                >
                  {belowOn ? "sub: close" : "sub: open"}
                </button>
              ) : (
                <span className="w-14 shrink-0" />
              )}
            </li>
          );
        })}
        {list.length === 0 && (
          <li className="px-1 py-1 text-zinc-500">Nothing matches.</li>
        )}
      </ul>
    </div>
  );
}

/** One unfolded row: a line of section chips, then the open sections (linked first) and, if open, the JSON document. */
function Details({
  row,
  source,
  schemas,
  levels,
  depth,
  opts,
}: {
  row: GridRow;
  source: TableSource;
  schemas: Record<string, CollectionSchema>;
  levels: RelationLevel[];
  depth: number;
  opts: UnfoldOpts;
}) {
  const { visibility } = opts;
  const all = useMemo(
    () =>
      sectionsFor(row, source, schemas, levels, { objects: true })
        .filter((s) => s.kind === "relation" || s.rows.length > 0)
        .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]),
    [row, source, schemas, levels],
  );
  const docTree = (
    <div className="font-mono text-[13px] leading-6">
      <DocTree
        doc={row.doc}
        node={row.node}
        collection={source.collection}
        schemas={source.arrayPath.length ? {} : schemas}
        defaultOpen
      />
    </div>
  );
  // Nothing to choose from (or as deep as it goes): the document itself.
  if (all.length === 0 || depth > MAX_DEPTH)
    return <div className="py-2 pr-2 pl-8">{docTree}</div>;

  const open = all.filter((s) => isVisible(visibility, sectionId(s), s.kind));
  const linked = all.filter((s) => s.kind === "relation");
  const embedded = all.filter((s) => s.kind !== "relation");
  const owner = source.arrayPath.length ? "item" : "document";
  const chip = (s: Section) => {
    const id = sectionId(s);
    const isOn = isVisible(visibility, id, s.kind);
    const rel = s.kind === "relation";
    const empty = s.rows.length === 0;
    return (
      <button
        key={s.key}
        type="button"
        aria-pressed={isOn}
        disabled={empty}
        onClick={() => opts.toggle(id, s.kind, !isOn)}
        title={
          empty
            ? "Nothing linked"
            : `${isOn ? "Close" : "Open"} ${rel ? `linked collection ${s.label}` : s.label} in every unfolded row`
        }
        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-xs disabled:cursor-default disabled:opacity-40 ${
          rel
            ? isOn
              ? "border-emerald-600 bg-emerald-950 text-emerald-100"
              : "border-emerald-900 text-emerald-300 hover:border-emerald-600"
            : isOn
              ? "border-zinc-500 bg-zinc-800 text-zinc-50"
              : "border-zinc-700 text-zinc-300 hover:border-zinc-500 hover:text-zinc-100"
        }`}
      >
        {rel && <span aria-hidden>⛓</span>}
        {s.label}
        {s.kind !== "object" && (
          <span className="text-zinc-500">{s.rows.length}</span>
        )}
      </button>
    );
  };
  return (
    <div className="py-2 pr-2 pl-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {linked.length > 0 && (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span className="font-sans text-[11px] tracking-wide text-emerald-500 uppercase">
              Linked collections
            </span>
            {linked.map(chip)}
          </span>
        )}
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span className="font-sans text-[11px] tracking-wide text-zinc-500 uppercase">
            Inside this {owner}
          </span>
          {embedded.map(chip)}
          <button
            type="button"
            aria-pressed={opts.json}
            onClick={opts.toggleJson}
            title={`The whole ${owner} as a tree`}
            className={`inline-flex items-center gap-1 rounded border border-dashed px-2 py-0.5 font-mono text-xs ${
              opts.json
                ? "border-zinc-500 bg-zinc-800 text-zinc-50"
                : "border-zinc-700 text-zinc-500 hover:text-zinc-100"
            }`}
          >
            {"{ }"} {owner}
          </button>
        </span>
      </div>
      {open.map((s) => (
        <DetailBlock
          key={s.key}
          section={s}
          parent={source.collection}
          schemas={schemas}
          levels={levels}
          depth={depth}
          opts={opts}
        />
      ))}
      {opts.json && (
        <div className="mt-2 border-l-2 border-zinc-700 pl-3">{docTree}</div>
      )}
    </div>
  );
}

function DetailBlock({
  section,
  parent,
  schemas,
  levels,
  depth,
  opts,
}: {
  section: Section;
  /** Collection of the row these details belong to. */
  parent: string;
  schemas: Record<string, CollectionSchema>;
  levels: RelationLevel[];
  depth: number;
  opts: UnfoldOpts;
}) {
  const nested = depth < MAX_DEPTH;
  const [active, setActive] = useState<number | null>(null);
  const rel = section.kind === "relation";
  const link = rel
    ? levels.find((l) => l.collection === section.label)
    : undefined;
  const n = section.rows.length;
  return (
    <div
      className={`mt-2 w-fit max-w-full min-w-96 ${
        rel
          ? "rounded-r border-l-4 border-emerald-600 bg-emerald-950/30 py-1 pr-1 pl-3"
          : "border-l-2 border-zinc-600 pl-3"
      }`}
    >
      <div className="mb-0.5 flex items-baseline gap-2 text-xs">
        {rel ? (
          <>
            <span className="font-mono font-semibold text-emerald-300">
              ⛓ {section.label}
            </span>
            <span className="text-emerald-500">
              other collection · {n} document{n === 1 ? "" : "s"}
            </span>
            {link && (
              <span className="font-mono text-[11px] text-zinc-500">
                {link.collection}.{link.foreignField} ={" "}
                {link.parentCollection ?? parent}.{link.localField}
              </span>
            )}
          </>
        ) : (
          <>
            <span className="font-mono font-semibold text-zinc-200">
              {section.label}
            </span>
            <span className="text-zinc-500">
              {section.kind === "object"
                ? "object"
                : `array · ${n} item${n === 1 ? "" : "s"}`}{" "}
              inside {parent}
            </span>
          </>
        )}
      </div>
      {section.rows.length === 0 ? (
        <div className="py-1 text-xs text-zinc-500">
          {section.kind === "relation" ? "Nothing linked." : "Empty array."}
        </div>
      ) : (
        // No inner height cap: one scrollbar (the master grid's) for the whole tree.
        <div className="overflow-x-auto">
          <Grid
            rows={section.rows}
            source={section.source}
            schemas={schemas}
            levels={levels}
            active={active}
            onActive={setActive}
            inlineTree
            showBadge={section.kind !== "object"}
            // Nested grids grow with their rows (no own vertical scroll), so no sticky header: nested sticky
            // layers inside the master scroller were drawn out of place over the master header while scrolling.
            stickyHeader={false}
            maxColumns={24}
            defaultExpanded={opts.all && nested}
            {...(nested
              ? {
                  canExpand: () => true,
                  renderExpanded: (row: GridRow) => (
                    <Details
                      row={row}
                      source={section.source}
                      schemas={schemas}
                      levels={levels}
                      depth={depth + 1}
                      opts={opts}
                    />
                  ),
                }
              : {})}
          />
        </div>
      )}
    </div>
  );
}
