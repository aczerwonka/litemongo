import {
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { classify } from "../lib/ejson";
import { badgeFieldFor } from "../store/useWorkspaceStore";
import type {
  CollectionSchema,
  EjsonDoc,
  MasterDetailNode,
  RelationLevel,
} from "../types";
import { DocActionsContext } from "./DocumentActions";
import { relationBadge } from "./Grid";
import { Dropdown } from "./ui";
import { HelpTip } from "./Help";
import {
  parseUnfoldRules,
  resolveUnfold,
  scalarText,
  unfoldSuggestions,
  type UnfoldRule,
} from "../lib/unfoldPath";
import { KeyValue, Compact, KeyList, Scalar } from "./values";

/** A couple of short text values that tell documents apart at a glance (e.g. HOME_SHIELD · ACTIVE). */
function docSummary(doc: EjsonDoc, keyField: string | undefined): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(doc)) {
    if (k === "_id" || k === keyField) continue;
    // Skip look-alikes of a value already picked (HOME_SHIELD_V1 after HOME_SHIELD).
    if (
      typeof v === "string" &&
      v.length > 0 &&
      v.length <= 24 &&
      !/\s/.test(v) &&
      !out.some((o) => v.startsWith(o))
    )
      out.push(v);
    if (out.length === 2) break;
  }
  return out;
}

/**
 * Robo 3T–style tree: one row per document / field in Key · Value · Type
 * columns. Linked documents hang under their parent as "⛓ collection" groups,
 * so every relation level sits one step further to the right; sibling links of
 * the same parent are sibling groups at the same indentation.
 *
 * Synchronized unfold: every row knows its path from its root document
 * (field → list item → link → linked document …), so what is unfolded in one
 * document can be replayed on all the others — once ("Apply to all", =) or
 * live while "Sync unfold" is on. List items are matched by the same values
 * of chosen key fields (the badge field, e.g. `code`, and / or custom ones such
 * as `role`), by position, or all of them.
 *
 * Keys: ↑/↓ move, → unfolds (or steps in), ← folds (or steps out), Space selects
 * a root document, * unfolds every document and link under the current row,
 * = applies the current document's unfolds to every document.
 */

export interface RoboTreeProps {
  collection: string;
  docs: EjsonDoc[];
  nodes: MasterDetailNode[] | null;
  schemas: Record<string, CollectionSchema>;
  levels: RelationLevel[];
  selection: Set<number>;
  onSelectionChange: (selection: Set<number>) => void;
}

type RowKind = "doc" | "field" | "relation";

/** One step of a row's path below its root document. */
type Step =
  | { t: "field"; k: string }
  /** List item: its position, value and badge field (e.g. code) identify it across documents. */
  | { t: "item"; i: number; item: unknown; badgeField: string | undefined }
  | { t: "rel"; c: string }
  | { t: "reldoc"; j: number; item: unknown; badgeField: string | undefined };

/**
 * How list items (and linked documents) are matched when unfolds are replayed:
 * by the same values of the chosen key fields, by position, or all of them.
 */
export interface ItemMatch {
  mode: "values" | "index" | "all";
  /** Same value of the badge field (`code` unless configured otherwise). */
  code: boolean;
  /** Same value of these fields, e.g. "role" (comma-separated). */
  custom: boolean;
  customFields: string;
}

const DEFAULT_MATCH: ItemMatch = {
  mode: "values",
  code: true,
  custom: false,
  customFields: "",
};

function customFieldList(m: ItemMatch): string[] {
  return m.custom
    ? m.customFields
        .split(",")
        .map((f) => f.trim())
        .filter(Boolean)
    : [];
}

function matchLabel(m: ItemMatch): string {
  if (m.mode === "index") return "same position";
  if (m.mode === "all") return "all items";
  const keys = [...(m.code ? ["code"] : []), ...customFieldList(m)];
  return keys.length ? `same ${keys.join(", ")}` : "same position";
}

/** Value of a dotted path inside a sub-document. */
function valueAt(v: unknown, path: string): unknown {
  let cur = v;
  for (const k of path.split(".")) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/**
 * Does `candidate` (at position `i`) correspond to the source item? With
 * "same values" only the chosen key fields the source item actually has are
 * compared; if it has none of them, `fallback` decides (position for list
 * items, everything for linked documents).
 */
function sameItem(
  m: ItemMatch,
  source: { i: number; item: unknown; badgeField: string | undefined },
  candidate: unknown,
  i: number,
  fallback: "index" | "all",
): boolean {
  if (m.mode === "all") return true;
  if (m.mode === "index") return i === source.i;
  const keys = new Set<string>(customFieldList(m));
  if (m.code) keys.add(source.badgeField ?? "code");
  const present = [...keys].filter(
    (k) => valueAt(source.item, k) !== undefined,
  );
  if (present.length === 0) return fallback === "all" || i === source.i;
  return present.every(
    (k) =>
      badgeText(valueAt(candidate, k)) === badgeText(valueAt(source.item, k)),
  );
}

interface TreeRow {
  id: string;
  parentId: string | null;
  depth: number;
  kind: RowKind;
  /** Relation level of the document this row belongs to (1 = queried collection). */
  level: number;
  expandable: boolean;
  key: ReactNode;
  value: ReactNode;
  type: string;
  /** Root document this row lives in, and the path to the row from there. */
  root: number;
  steps: Step[];
  /** Index of the root document (doc rows at level 1 only), for selection. */
  rootIndex?: number;
  /** Ids of documents and links below this row (for "*" unfold). */
  structural?: string[];
}

/** Accent per relation level: left rule + key colour. */
const LEVEL_STYLE = [
  { rule: "", key: "text-zinc-100" },
  { rule: "", key: "text-zinc-100" },
  {
    rule: "shadow-[inset_3px_0_0_var(--color-emerald-600)]",
    key: "text-emerald-300",
  },
  { rule: "shadow-[inset_3px_0_0_var(--color-sky-600)]", key: "text-sky-300" },
  {
    rule: "shadow-[inset_3px_0_0_var(--color-violet-600)]",
    key: "text-violet-300",
  },
];

function fieldCount(n: number): string {
  return `{ ${n} field${n === 1 ? "" : "s"} }`;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  classify(v).kind === "object";
const badgeText = (v: unknown) => JSON.stringify(v ?? null);

interface BuildCtx {
  expanded: Set<string>;
  schemas: Record<string, CollectionSchema>;
  levels: RelationLevel[];
  out: TreeRow[];
  root: number;
}

function pushValue(
  ctx: BuildCtx,
  id: string,
  parentId: string,
  depth: number,
  level: number,
  name: ReactNode,
  value: unknown,
  schema: CollectionSchema | undefined,
  path: string[],
  steps: Step[],
) {
  const c = classify(value);
  const base = {
    id,
    parentId,
    depth,
    kind: "field" as const,
    level,
    root: ctx.root,
    steps,
    key: name,
  };
  if (c.kind !== "object" && c.kind !== "array") {
    const empty = c.kind === "null" || (c.kind === "string" && value === "");
    ctx.out.push({
      ...base,
      ...(empty ? { key: <span className="text-zinc-600">{name}</span> } : {}),
      expandable: false,
      value: <Scalar value={value} />,
      type: c.type,
    });
    return;
  }
  const open = ctx.expanded.has(id);
  if (c.kind === "array") {
    const items = value as unknown[];
    ctx.out.push({
      ...base,
      expandable: items.length > 0,
      value: open ? (
        <span className="text-zinc-500">{`[ ${items.length} element${items.length === 1 ? "" : "s"} ]`}</span>
      ) : (
        <Compact value={value} schema={schema} path={path} />
      ),
      type: "Array",
    });
    if (!open) return;
    const badge = badgeFieldFor(schema, path, items[0]);
    items.forEach((v, i) => {
      const step: Step = { t: "item", i, item: v, badgeField: badge };
      let label: ReactNode = `[${i}]`;
      if (badge && isPlainObject(v) && v[badge] !== undefined) {
        label = (
          <span className="inline-flex items-center gap-1.5">
            <span className="text-zinc-600">[{i}]</span>{" "}
            <KeyValue value={v[badge]} title={badge} />
          </span>
        );
      }
      // Array elements share their parent's schema path (covers[] -> covers).
      pushValue(
        ctx,
        `${id}.[${i}]`,
        id,
        depth + 1,
        level,
        label,
        v,
        schema,
        path,
        [...steps, step],
      );
    });
    return;
  }
  const entries = Object.entries(value as object);
  ctx.out.push({
    ...base,
    expandable: entries.length > 0,
    value: open ? (
      <span className="text-zinc-500">{fieldCount(entries.length)}</span>
    ) : (
      <Compact value={value} schema={schema} path={path} />
    ),
    type: "Object",
  });
  if (!open) return;
  for (const [k, v] of entries) {
    pushValue(
      ctx,
      `${id}.${k}`,
      id,
      depth + 1,
      level,
      k,
      v,
      schema,
      [...path, k],
      [...steps, { t: "field", k }],
    );
  }
}

function pushDoc(
  ctx: BuildCtx,
  id: string,
  parentId: string | null,
  depth: number,
  level: number,
  ordinal: number,
  doc: EjsonDoc,
  node: MasterDetailNode | undefined,
  collection: string,
  badgeField: string | undefined,
  steps: Step[],
  rootIndex?: number,
) {
  const schema = ctx.schemas[collection];
  const open = ctx.expanded.has(id);
  const children = Object.entries(node?.children ?? {});
  const fields = Object.entries(doc);
  const badge = badgeField ? doc[badgeField] : undefined;
  const structural: string[] = [];
  const collect = (docId: string, n: MasterDetailNode | undefined) => {
    for (const [c, list] of Object.entries(n?.children ?? {})) {
      const relId = `${docId}/⛓${c}`;
      structural.push(relId);
      list.forEach((child, j) => {
        structural.push(`${relId}/${j}`);
        collect(`${relId}/${j}`, child);
      });
    }
  };
  collect(id, node);
  ctx.out.push({
    id,
    parentId,
    depth,
    kind: "doc",
    level,
    expandable: true,
    root: ctx.root,
    steps,
    key: (
      <span className="inline-flex items-center gap-1.5">
        <span className="text-xs text-zinc-600">{ordinal}</span>
        {badge !== undefined ? (
          <span className="font-semibold text-zinc-50" title={badgeField}>
            {classify(badge).text}
          </span>
        ) : (
          doc._id !== undefined && <Scalar value={doc._id} />
        )}
      </span>
    ),
    value: (
      <span className="inline-flex items-center gap-1.5 font-sans text-xs text-zinc-500">
        {docSummary(doc, badgeField).map((t, i) => (
          <span key={i} className="font-mono text-zinc-400">
            {t} ·
          </span>
        ))}
        <span>{fieldCount(fields.length)}</span>
        {children.map(([c, list]) => (
          <span key={c}>
            · <span className="text-emerald-400">⛓ {c}</span>{" "}
            <span className={list.length ? "text-zinc-300" : "text-zinc-600"}>
              {list.length}
            </span>
          </span>
        ))}
      </span>
    ),
    type: level === 1 ? "Document" : `Document · ${collection}`,
    ...(rootIndex !== undefined ? { rootIndex } : {}),
    structural,
  });
  if (!open) return;
  for (const [k, v] of fields)
    pushValue(
      ctx,
      `${id}.${k}`,
      id,
      depth + 1,
      level,
      k,
      v,
      schema,
      [k],
      [...steps, { t: "field", k }],
    );
  for (const [childCollection, list] of children) {
    const relId = `${id}/⛓${childCollection}`;
    const relSteps: Step[] = [...steps, { t: "rel", c: childCollection }];
    const relOpen = ctx.expanded.has(relId);
    const childBadge = relationBadge(
      childCollection,
      ctx.schemas,
      ctx.levels,
      list[0]?.doc,
    );
    const link = ctx.levels.find((l) => l.collection === childCollection);
    ctx.out.push({
      id: relId,
      parentId: id,
      depth: depth + 1,
      kind: "relation",
      level: level + 1,
      expandable: list.length > 0,
      root: ctx.root,
      steps: relSteps,
      key: (
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <span className="text-emerald-400">⛓</span> {childCollection}
        </span>
      ),
      value: (
        <span className="inline-flex items-center gap-1.5 text-zinc-400">
          <span className="font-sans text-xs text-zinc-500">
            {list.length} document{list.length === 1 ? "" : "s"}
            {!relOpen && childBadge && list.length > 0 && " ·"}
          </span>
          {!relOpen && childBadge && (
            <KeyList
              values={list.map((n) => n.doc[childBadge])}
              title={childBadge}
              max={4}
            />
          )}
        </span>
      ),
      type: link
        ? `Link · ${link.foreignField} = ${link.parentCollection ?? collection}.${link.localField}`
        : "Link",
    });
    if (!relOpen) continue;
    list.forEach((child, j) =>
      pushDoc(
        ctx,
        `${relId}/${j}`,
        relId,
        depth + 2,
        level + 1,
        j + 1,
        child.doc,
        child,
        childCollection,
        childBadge,
        [
          ...relSteps,
          { t: "reldoc", j, item: child.doc, badgeField: childBadge },
        ],
      ),
    );
  }
}

/**
 * Rows of root document `root` matching `steps`: `hits` are the matching rows
 * themselves, `path` also holds every row on the way (which must be unfolded
 * for a hit to show).
 */
function resolveSteps(
  root: number,
  doc: EjsonDoc,
  node: MasterDetailNode | undefined,
  steps: Step[],
  match: ItemMatch,
): { path: string[]; hits: string[] } {
  const path: string[] = [];
  const hits: string[] = [];
  const walk = (
    id: string,
    value: unknown,
    n: MasterDetailNode | undefined,
    rest: Step[],
  ) => {
    path.push(id);
    const [step, ...tail] = rest;
    if (!step) {
      hits.push(id);
      return;
    }
    switch (step.t) {
      case "field":
        if (isPlainObject(value) && step.k in value)
          walk(`${id}.${step.k}`, value[step.k], undefined, tail);
        return;
      case "item": {
        if (!Array.isArray(value)) return;
        value.forEach((item, i) => {
          if (sameItem(match, step, item, i, "index"))
            walk(`${id}.[${i}]`, item, undefined, tail);
        });
        return;
      }
      case "rel": {
        const list = n?.children[step.c];
        if (!list) return;
        const relId = `${id}/⛓${step.c}`;
        const [next, ...after] = tail;
        if (!next) {
          walk(relId, undefined, undefined, []);
          return;
        }
        path.push(relId);
        if (next.t !== "reldoc") return;
        // Linked documents differ per parent: without matching key values, all of them.
        list.forEach((child, j) => {
          if (sameItem(match, { ...next, i: next.j }, child.doc, j, "all"))
            walk(`${relId}/${j}`, child.doc, child, after);
        });
        return;
      }
      case "reldoc":
        return;
    }
  };
  walk(`r${root}`, doc, node, steps);
  return { path, hits };
}

export function RoboTree({
  collection,
  docs,
  nodes,
  schemas,
  levels,
  selection,
  onSelectionChange,
}: RoboTreeProps) {
  const docActions = useContext(DocActionsContext);
  const badgeField = useMemo(
    () => relationBadge(collection, schemas, [], docs[0]),
    [collection, schemas, docs],
  );
  const initial = () =>
    new Set(docs.length <= 5 ? docs.map((_, i) => `r${i}`) : []);
  /** Short name of a root document: its key field value, else #n. */
  const docName = (i: number) => {
    const d = docs[i];
    const v = d && badgeField ? scalarText(d[badgeField]) : undefined;
    return v && v.length <= 32 ? v : `#${i + 1}`;
  };
  const [expanded, setExpanded] = useState<Set<string>>(initial);
  const [cursor, setCursor] = useState<string | null>(
    docs.length ? "r0" : null,
  );
  const [keyWidth, setKeyWidth] = useState(440);
  const [sync, setSync] = useState(false);
  const [match, setMatch] = useState<ItemMatch>(DEFAULT_MATCH);
  const [notice, setNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Unfold by path: rules applied to every document (and again after each run).
  const [rules, setRules] = useState<UnfoldRule[]>([]);
  const [pathText, setPathText] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const pathSuggestions = useMemo(
    () => unfoldSuggestions(docs, nodes),
    [docs, nodes],
  );

  /** Ids to unfold for `list` in every document, and how many documents / matches were hit. */
  const resolveRules = (list: UnfoldRule[]) => {
    const ids = new Set<string>();
    let docsHit = 0;
    let hits = 0;
    docs.forEach((doc, i) => {
      let docHits = 0;
      for (const rule of list) {
        const r = resolveUnfold(rule, `r${i}`, doc, nodes?.[i]);
        docHits += r.hits;
        for (const id of r.ids) ids.add(id);
      }
      if (docHits > 0) docsHit++;
      hits += docHits;
    });
    return { ids, docsHit, hits };
  };

  useEffect(() => {
    setExpanded(new Set([...initial(), ...resolveRules(rules).ids]));
    setCursor(docs.length ? "r0" : null);
  }, [docs, nodes]);

  const addRules = (text: string): boolean => {
    const parsed = parseUnfoldRules(text);
    if (parsed.error) {
      setPathError(parsed.error);
      return false;
    }
    const res = resolveRules(parsed.rules);
    if (res.hits === 0) {
      setPathError(
        `Nothing matches ${parsed.rules.map((r) => `"${r.text}"`).join(", ")} in the ${docs.length} documents`,
      );
      return false;
    }
    setExpanded((prev) => new Set([...prev, ...res.ids]));
    setRules((prev) => [
      ...prev.filter((r) => !parsed.rules.some((n) => n.text === r.text)),
      ...parsed.rules,
    ]);
    setPathText("");
    setPathError(null);
    setNotice(
      `Unfolded ${res.hits} match${res.hits === 1 ? "" : "es"} in ${res.docsHit} of ${docs.length} documents`,
    );
    return true;
  };

  /** Back to what the settings say: everything folded, kept paths unfolded. */
  const resetView = () => {
    const res = resolveRules(rules);
    setExpanded(new Set([...initial(), ...res.ids]));
    setNotice(rules.length ? `View reset · ${rules.length} kept path${rules.length === 1 ? "" : "s"} applied in ${res.docsHit} of ${docs.length} documents` : "View reset · everything folded");
  };

  /** Drop a rule and fold what it opened (documents themselves stay as they are). */
  const removeRule = (rule: UnfoldRule) => {
    const { ids } = resolveRules([rule]);
    setRules((prev) => prev.filter((r) => r !== rule));
    setExpanded(
      (prev) =>
        new Set([...prev].filter((id) => !ids.has(id) || /^r\d+$/.test(id))),
    );
  };

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(t);
  }, [notice]);

  const rows = useMemo(() => {
    const ctx: BuildCtx = { expanded, schemas, levels, out: [], root: 0 };
    docs.forEach((doc, i) => {
      ctx.root = i;
      pushDoc(
        ctx,
        `r${i}`,
        null,
        0,
        1,
        i + 1,
        doc,
        nodes?.[i],
        collection,
        badgeField,
        [],
        i,
      );
    });
    return ctx.out;
  }, [docs, nodes, expanded, schemas, levels, collection, badgeField]);

  const byId = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);
  const cursorRow = cursor === null ? undefined : rows[byId.get(cursor) ?? -1];

  useEffect(() => {
    if (cursor === null) return;
    containerRef.current
      ?.querySelector(`[data-tree-row="${CSS.escape(cursor)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  /** The rows matching `row`'s path in every document. */
  const everywhere = (row: TreeRow) => {
    const path: string[] = [];
    const hits: string[] = [];
    docs.forEach((doc, i) => {
      const r = resolveSteps(i, doc, nodes?.[i], row.steps, match);
      path.push(...r.path);
      hits.push(...r.hits);
    });
    return { path, hits };
  };

  const toggle = (row: TreeRow, open?: boolean) => {
    const opening = open ?? !expanded.has(row.id);
    const targets = sync ? everywhere(row) : { path: [row.id], hits: [row.id] };
    setExpanded((prev) => {
      const next = new Set(prev);
      // Unfolding opens the way to every match; folding closes the matches only.
      if (opening) for (const id of targets.path) next.add(id);
      else for (const id of [row.id, ...targets.hits]) next.delete(id);
      return next;
    });
  };

  /** Replay the unfolds of document `root` on every document ("apply view to all"). */
  const applyToAll = (root: number) => {
    const source = rows.filter(
      (r) => r.root === root && r.expandable && expanded.has(r.id),
    );
    if (source.length === 0) {
      setNotice(`Unfold something in ${docName(root)} first`);
      return;
    }
    const next = new Set<string>();
    for (const r of source) {
      next.add(r.id);
      for (const id of everywhere(r).path) next.add(id);
    }
    setExpanded(next);
    setNotice(
      `All ${docs.length} documents now unfolded like ${docName(root)} · list items: ${matchLabel(match)}`,
    );
  };

  const unfoldStructure = (row: TreeRow) =>
    setExpanded(
      (prev) => new Set([...prev, row.id, ...(row.structural ?? [])]),
    );

  const unfoldAllLinks = () =>
    setExpanded(
      new Set(
        rows
          .filter((r) => r.kind === "doc" && r.level === 1)
          .flatMap((r) => [r.id, ...(r.structural ?? [])]),
      ),
    );

  const toggleSelect = (index: number) => {
    const next = new Set(selection);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    onSelectionChange(next);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      ["INPUT", "SELECT"].includes((e.target as HTMLElement).tagName)
    )
      return;
    const pos = cursor === null ? -1 : (byId.get(cursor) ?? -1);
    const row = rows[pos];
    const go = (p: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, p))];
      if (next) setCursor(next.id);
    };
    switch (e.key) {
      case "ArrowDown":
      case "j":
        go(pos + 1);
        break;
      case "ArrowUp":
      case "k":
        go(pos - 1);
        break;
      case "PageDown":
        go(pos + 15);
        break;
      case "PageUp":
        go(pos - 15);
        break;
      case "Home":
        go(0);
        break;
      case "End":
        go(rows.length - 1);
        break;
      case "ArrowRight":
        if (!row?.expandable) return;
        if (!expanded.has(row.id)) toggle(row, true);
        else go(pos + 1);
        break;
      case "ArrowLeft":
        if (!row) return;
        if (row.expandable && expanded.has(row.id)) toggle(row, false);
        else if (row.parentId) setCursor(row.parentId);
        break;
      case "Enter":
        if (!row?.expandable) return;
        toggle(row);
        break;
      case " ":
        if (row?.rootIndex === undefined) return;
        toggleSelect(row.rootIndex);
        break;
      case "*":
        if (!row || row.kind === "field") return;
        unfoldStructure(row);
        break;
      case "=":
        if (!row) return;
        applyToAll(row.root);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = keyWidth;
    const move = (ev: PointerEvent) =>
      setKeyWidth(Math.max(160, Math.min(1200, startW + ev.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const hasLinks = !!nodes?.some((n) => Object.keys(n.children).length > 0);
  const keyCandidates = useMemo(
    () => listKeyFields(docs, nodes),
    [docs, nodes],
  );
  const grid = {
    gridTemplateColumns: `${keyWidth}px minmax(16rem, 1fr) 14rem`,
  };
  const toolBtn = "rounded px-1.5 py-0.5 hover:bg-zinc-800 hover:text-zinc-100";

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-400">
        <button
          type="button"
          className={toolBtn}
          onClick={unfoldAllLinks}
          title={
            hasLinks
              ? "Unfold every document and its linked documents"
              : "Unfold every document"
          }
        >
          Unfold all
        </button>
        <button
          type="button"
          className={toolBtn}
          onClick={() => setExpanded(new Set())}
        >
          Fold all
        </button>
        <UnfoldByPath
          collection={collection}
          rules={rules}
          suggestions={pathSuggestions}
          text={pathText}
          setText={(t) => {
            setPathText(t);
            setPathError(null);
          }}
          error={pathError}
          onSubmit={addRules}
          onRemove={removeRule}
          selectedPath={cursorRow && cursorRow.steps.length ? pathOfSteps(cursorRow.steps, match) : null}
        />
        <button
          type="button"
          onClick={resetView}
          title={rules.length ? "Fold everything, then unfold only what the kept paths say" : "Fold everything (add paths with ⌖ Unfold by path to keep things unfolded)"}
          className={toolBtn}
        >
          ↺ Reset view
        </button>
        <div
          className={`ml-2 flex flex-wrap items-center gap-2 rounded border px-2 py-0.5 ${sync ? "border-emerald-700 bg-emerald-950/40" : "border-zinc-700"}`}
          aria-label="Unfold in every document"
        >
          <label
            className="flex cursor-pointer items-center gap-1.5 hover:text-zinc-100"
            title="While on, unfolding or folding a field does the same in every document"
          >
            <input
              type="checkbox"
              checked={sync}
              onChange={(e) => setSync(e.target.checked)}
            />
            <span className={sync ? "text-emerald-200" : ""}>
              Unfold the same in every document
            </span>
          </label>
          <span className="text-zinc-600">·</span>
          <span
            className="flex items-center gap-1"
            title="Which item of a list (covers, contractors…) is the same one in another document"
          >
            match list items by
            <ItemMatchPicker
              value={match}
              onChange={setMatch}
              fields={keyCandidates}
            />
          </span>
          <span className="text-zinc-600">·</span>
          <button
            type="button"
            disabled={!cursorRow}
            onClick={() => cursorRow && applyToAll(cursorRow.root)}
            title={`Fold every document, then unfold in all of them exactly what is unfolded now in ${docName(cursorRow?.root ?? 0)} (the document of the selected row). Shortcut: =`}
            className="rounded px-1 py-0.5 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            ⇶ Copy unfolding of <b className="font-mono font-semibold text-zinc-200">{docName(cursorRow?.root ?? 0)}</b> to all
          </button>
          <HelpTip id="tree-unfold" />
        </div>
        {notice && (
          <span role="status" className="text-emerald-400">
            {notice}
          </span>
        )}
      </div>
      <div
        ref={containerRef}
        data-grid
        tabIndex={0}
        role="tree"
        aria-label={`${collection} documents`}
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-auto font-mono text-[13px] outline-none focus-visible:ring-1 focus-visible:ring-emerald-600/70 focus-visible:ring-inset"
      >
        <div className="min-w-max">
          <div
            className="sticky top-0 z-10 grid border-b border-zinc-800 bg-zinc-900 text-left font-sans text-xs font-semibold text-zinc-300"
            style={grid}
          >
            <div className="relative px-2 py-1.5">
              Key
              <div
                role="separator"
                aria-orientation="vertical"
                title="Drag to resize"
                onPointerDown={startResize}
                className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-emerald-700"
              />
            </div>
            <div className="border-l border-zinc-800 px-2 py-1.5">Value</div>
            <div className="border-l border-zinc-800 px-2 py-1.5">Type</div>
          </div>
          {rows.map((row) => {
            const isCursor = row.id === cursor;
            const style = LEVEL_STYLE[row.level] ?? LEVEL_STYLE[1];
            const isOpen = expanded.has(row.id);
            const selected =
              row.rootIndex !== undefined && selection.has(row.rootIndex);
            return (
              <div
                key={row.id}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={row.expandable ? isOpen : undefined}
                aria-selected={isCursor}
                data-tree-row={row.id}
                onContextMenu={
                  docActions && row.rootIndex !== undefined
                    ? (e) => {
                        e.preventDefault();
                        setCursor(row.id);
                        docActions.openMenu(
                          row.rootIndex as number,
                          e.clientX,
                          e.clientY,
                        );
                      }
                    : undefined
                }
                onClick={() => {
                  setCursor(row.id);
                  if (row.expandable) toggle(row);
                }}
                className={`group/row grid cursor-pointer border-b border-zinc-900 leading-6 ${style?.rule ?? ""} ${
                  isCursor
                    ? "bg-zinc-800"
                    : selected
                      ? "bg-emerald-950/40"
                      : row.kind === "relation"
                        ? "bg-zinc-900/60 hover:bg-zinc-900"
                        : row.level > 1 && row.kind === "doc"
                          ? "bg-zinc-950 hover:bg-zinc-900"
                          : "hover:bg-zinc-900"
                }`}
                style={grid}
              >
                <div
                  className="flex min-w-0 items-center gap-1 truncate pr-2"
                  style={{ paddingLeft: 8 + row.depth * 18 }}
                >
                  <span className="w-3 shrink-0 text-center text-zinc-500">
                    {row.expandable ? (isOpen ? "▾" : "▸") : ""}
                  </span>
                  {row.rootIndex !== undefined && (
                    <input
                      type="checkbox"
                      aria-label="Select document"
                      checked={selected}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleSelect(row.rootIndex as number)}
                    />
                  )}
                  <span
                    className={`truncate ${row.kind === "field" ? "text-zinc-300" : (style?.key ?? "")}`}
                  >
                    {row.key}
                  </span>
                  {row.rootIndex !== undefined && isOpen && (
                    <button
                      type="button"
                      title="Unfold every document like this one (=)"
                      onClick={(e) => {
                        e.stopPropagation();
                        setCursor(row.id);
                        applyToAll(row.root);
                      }}
                      className="ml-1 shrink-0 rounded border border-zinc-700 px-1 font-sans text-[11px] text-zinc-400 opacity-0 group-hover/row:opacity-100 hover:border-emerald-600 hover:text-emerald-200 focus:opacity-100"
                    >
                      ⇶ apply to all
                    </button>
                  )}
                </div>
                <div className="min-w-0 truncate border-l border-zinc-900 px-2">
                  {row.value}
                </div>
                <div className="truncate border-l border-zinc-900 px-2 font-sans text-xs leading-6 text-zinc-500">
                  {row.type}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const PATH_EXAMPLES: [string, string][] = [
  ["premium", "a sub-document"],
  ["contractors.role = POLICYHOLDER", "list items where role is …"],
  ["contractors.role != INSURED", "all items except …"],
  ["covers[code=COVER_*].deductible", "go deeper; * = any text"],
  ["covers[*]", "every item of a list"],
  ["⛓contractors", "the linked collection (not the field)"],
];

/**
 * ⌖ Unfold by path: a popup with the path input and examples; rules that are
 * kept show as small chips next to the button.
 */
function UnfoldByPath({
  collection,
  rules,
  suggestions,
  text,
  setText,
  error,
  onSubmit,
  onRemove,
  selectedPath,
}: {
  collection: string;
  rules: UnfoldRule[];
  suggestions: string[];
  text: string;
  setText: (t: string) => void;
  error: string | null;
  onSubmit: (text: string) => boolean;
  onRemove: (rule: UnfoldRule) => void;
  selectedPath: string | null;
}) {
  const listId = `unfold-paths-${collection}`;
  return (
    <span className="flex items-center gap-1">
      <Dropdown
        caret={false}
        width={460}
        heading={<span className="inline-flex items-center gap-1.5">Unfold in every document <HelpTip id="tree-unfold" /></span>}
        title="Unfold by path in every document, e.g. contractors.role = POLICYHOLDER"
        className={`rounded border px-2 py-0.5 ${rules.length ? "border-sky-700 bg-sky-950/40 text-sky-200" : "border-zinc-700 hover:text-zinc-100"}`}
        label={<>⌖ Unfold by path</>}
      >
        {(close) => (
          <form
            aria-label="Unfold by path"
            className="flex flex-col gap-2 p-2 text-xs text-zinc-400"
            onSubmit={(e) => {
              e.preventDefault();
              if (onSubmit(text)) close();
            }}
          >
            <div className="flex gap-1.5">
              <input
                autoFocus
                list={listId}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="contractors.role = POLICYHOLDER"
                aria-label="Path to unfold"
                spellCheck={false}
                className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 font-mono text-xs text-zinc-100 outline-none focus:border-sky-600"
              />
              <datalist id={listId}>
                {suggestions.map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
              <button type="submit" className="rounded border border-sky-700 px-2.5 text-sky-200 hover:bg-sky-950">
                Unfold
              </button>
            </div>
            {error && (
              <div role="alert" className="text-red-400">
                {error}
              </div>
            )}
            {selectedPath && (
              <button
                type="button"
                onClick={() => setText(selectedPath)}
                title="Write the path of the row selected in the tree"
                className="truncate text-left hover:text-zinc-100"
              >
                ↖ Selected row: <code className="text-zinc-300">{selectedPath}</code>
              </button>
            )}
            <div>
              <div className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">Examples — click to use</div>
              <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                {PATH_EXAMPLES.map(([ex, what]) => (
                  <Fragment key={ex}>
                    <button type="button" onClick={() => setText(ex)} className="text-left font-mono text-zinc-200 hover:text-sky-300">
                      {ex}
                    </button>
                    <span className="text-zinc-500">{what}</span>
                  </Fragment>
                ))}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500">Several at once: separate with ;</div>
            </div>
          </form>
        )}
      </Dropdown>
      {rules.map((r) => (
        <span
          key={r.text}
          title={`Kept unfolded in every document, also after each run: ${r.text}`}
          className="inline-flex max-w-56 items-center overflow-hidden rounded border border-sky-800 bg-sky-950/40 font-mono text-[11px] text-sky-100"
        >
          <span className="truncate px-1.5 py-0.5">{r.text}</span>
          <button
            type="button"
            aria-label={`Remove ${r.text}`}
            title="Remove and fold what it unfolded"
            className="border-l border-sky-800 px-1 hover:bg-sky-900"
            onClick={() => onRemove(r)}
          >
            ✕
          </button>
        </span>
      ))}
    </span>
  );
}

/** A list item / linked document as a filter: `[role=POLICYHOLDER]` (match fields, key field, common keys) or `[2]`. */
function itemFilterText(
  item: unknown,
  index: number,
  keyField: string | undefined,
  m: ItemMatch,
): string {
  const prefer = [
    ...customFieldList(m),
    ...(keyField ? [keyField] : []),
    "code",
    "role",
    "type",
    "name",
  ];
  for (const f of prefer) {
    const t = isPlainObject(item) ? scalarText(valueAt(item, f)) : undefined;
    if (t !== undefined && t !== "")
      return `[${f}=${/[\s\]=;]/.test(t) ? JSON.stringify(t) : t}]`;
  }
  return `[${index}]`;
}

/** Unfold-by-path text of a tree row: `contractors[role=POLICYHOLDER]`, `claims2[claimNumber=CLM-1].items`. */
function pathOfSteps(steps: Step[], m: ItemMatch): string {
  const parts: string[] = [];
  for (const st of steps) {
    if (st.t === "field") parts.push(st.k);
    else if (st.t === "rel") parts.push(`⛓${st.c}`);
    else if (parts.length)
      parts[parts.length - 1] += itemFilterText(
        st.item,
        st.t === "item" ? st.i : st.j,
        st.badgeField,
        m,
      );
  }
  return parts.join(".");
}

/**
 * Scalar fields of list items (covers[].code, contractors[].role, …) across the
 * documents and their linked documents, most common first: candidate keys for
 * matching list items. Id-like fields are left out (they differ per document).
 */
function listKeyFields(
  docs: EjsonDoc[],
  nodes: MasterDetailNode[] | null,
): string[] {
  const count = new Map<string, number>();
  const visit = (v: unknown, depth: number) => {
    if (depth > 3) return;
    if (Array.isArray(v)) {
      for (const item of v.slice(0, 50)) {
        if (!isPlainObject(item)) continue;
        for (const [k, x] of Object.entries(item)) {
          const kind = classify(x).kind;
          if (
            k !== "_id" &&
            !/id$/i.test(k) &&
            (kind === "string" || kind === "int" || kind === "bool")
          )
            count.set(k, (count.get(k) ?? 0) + 1);
          visit(x, depth + 1);
        }
      }
    } else if (isPlainObject(v)) {
      for (const x of Object.values(v)) visit(x, depth + 1);
    }
  };
  const walk = (n: MasterDetailNode) => {
    visit(n.doc, 0);
    for (const list of Object.values(n.children))
      list.slice(0, 20).forEach(walk);
  };
  docs.slice(0, 50).forEach((doc, i) => {
    const node = nodes?.[i];
    if (node) walk(node);
    else visit(doc, 0);
  });
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([k]) => k);
}

/** "match list items by" dropdown: same values of key fields (code, role, …), same position, or all items. */
function ItemMatchPicker({
  value,
  onChange,
  fields,
}: {
  value: ItemMatch;
  onChange: (m: ItemMatch) => void;
  fields: string[];
}) {
  const set = (patch: Partial<ItemMatch>) => onChange({ ...value, ...patch });
  const values = value.mode === "values";
  const custom = customFieldList(value);
  const toggleField = (f: string) => {
    const next = custom.includes(f)
      ? custom.filter((c) => c !== f)
      : [...custom, f];
    set({
      mode: "values",
      customFields: next.join(", "),
      custom: next.length > 0,
    });
  };
  const radio = (mode: ItemMatch["mode"], label: string, hint: string) => (
    <label className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 hover:bg-zinc-800">
      <input
        type="radio"
        name="item-match"
        className="mt-0.5"
        checked={value.mode === mode}
        onChange={() => set({ mode })}
      />
      <span>
        <span className="text-zinc-100">{label}</span>
        <span className="block text-[11px] text-zinc-500">{hint}</span>
      </span>
    </label>
  );
  return (
    <Dropdown
      heading="Match list items by"
      label={
        <span className="font-mono text-zinc-100">{matchLabel(value)}</span>
      }
      title="How list items (e.g. covers, contractors) are matched in the other documents"
      width={360}
    >
      <div className="flex flex-col gap-0.5" aria-label="Match list items by">
        {radio(
          "values",
          "Same values",
          "The item whose key fields have the same values, e.g. the contractor with the same role",
        )}
        <div
          className={`ml-6 flex flex-col gap-1.5 border-l border-zinc-700 py-1 pl-3 ${values ? "" : "opacity-50"}`}
        >
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={!values}
              checked={value.code}
              onChange={(e) => set({ code: e.target.checked })}
            />
            <span>
              <span className="font-mono text-zinc-100">code</span>
              <span className="text-zinc-500"> (each list's key field)</span>
            </span>
          </label>
          {fields.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-zinc-500">
                and / or these fields of the list items:
              </span>
              <div className="flex flex-wrap gap-1">
                {fields.map((f) => {
                  const on = values && value.custom && custom.includes(f);
                  return (
                    <button
                      key={f}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleField(f)}
                      className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${on ? "border-emerald-600 bg-emerald-950 text-emerald-100" : "border-zinc-700 text-zinc-300 hover:border-zinc-500"}`}
                    >
                      {f}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <input
            aria-label="Key fields"
            disabled={!values}
            value={value.customFields}
            placeholder="other fields: role, type.code"
            spellCheck={false}
            onChange={(e) =>
              set({
                customFields: e.target.value,
                custom: e.target.value.trim() !== "",
              })
            }
            className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-600 disabled:opacity-50"
          />
          <span className="text-[11px] text-zinc-500">
            Only the fields an item has are compared; none of them → same
            position.
          </span>
        </div>
        {radio(
          "index",
          "Same position",
          "The item at the same index ([0], [1], …)",
        )}
        {radio("all", "All items", "Every item of the list")}
      </div>
    </Dropdown>
  );
}
