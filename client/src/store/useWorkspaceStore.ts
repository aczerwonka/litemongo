import { useMemo } from 'react';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import exampleConfig from '../../../litemongo.config.example.json';
import type { CollectionSchema, QueryPreset, Recipe, RelationBlueprint, WorkspaceConfig } from '../types';
import { useConnectionStore } from './useConnectionStore';
import { useTabStore } from './useTabStore';

/** Portable workspace config (litemongo.config.json): schemas, blueprints, presets, renumbering rules. */

const RAW_EXAMPLE = exampleConfig as unknown as WorkspaceConfig;

/** Description texts of the bundled example (collection- and field-level). */
function exampleDescriptions(config: WorkspaceConfig): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isRecord(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'description' && typeof x === 'string') out.add(x);
        else walk(x);
      }
    }
  };
  walk(config.schemas);
  return out;
}
const EXAMPLE_DESCRIPTIONS = exampleDescriptions(RAW_EXAMPLE);

/** Schemas without the bundled example's descriptions (user-written ones are kept). */
function withoutExampleDescriptions(config: WorkspaceConfig): WorkspaceConfig {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (!isRecord(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === 'description' && typeof x === 'string' && EXAMPLE_DESCRIPTIONS.has(x)) continue;
      out[k] = strip(x);
    }
    return out;
  };
  return config.schemas ? { ...config, schemas: strip(config.schemas) as WorkspaceConfig['schemas'] } : config;
}

/** Bundled example (structure, codes, blueprints, presets) without its prose descriptions. */
export const EXAMPLE_CONFIG = withoutExampleDescriptions(RAW_EXAMPLE);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Light structural validation; the server re-validates whatever it uses. */
export function parseWorkspaceConfig(text: string): WorkspaceConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Not valid JSON: ${(err as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error('Config must be a JSON object');
  if (parsed.schemas !== undefined && !isRecord(parsed.schemas)) throw new Error('"schemas" must be an object');
  if (parsed.renumberingRules !== undefined && !isRecord(parsed.renumberingRules)) {
    throw new Error('"renumberingRules" must be an object');
  }
  if (parsed.connectionSchemas !== undefined) {
    if (!isRecord(parsed.connectionSchemas)) throw new Error('"connectionSchemas" must be an object keyed by connection id');
    for (const [id, entry] of Object.entries(parsed.connectionSchemas)) {
      if (!isRecord(entry) || typeof entry.name !== 'string' || !isRecord(entry.schemas)) {
        throw new Error(`connectionSchemas.${id} needs "name" and "schemas"`);
      }
    }
  }
  for (const key of ['relationBlueprints', 'queryPresets', 'recipes'] as const) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error(`"${key}" must be an array`);
  }
  const presets = (parsed.queryPresets ?? []) as unknown[];
  presets.forEach((p, i) => {
    if (!isRecord(p) || typeof p.id !== 'string' || typeof p.collection !== 'string') {
      throw new Error(`queryPresets[${i}] needs "id" and "collection"`);
    }
  });
  const blueprints = (parsed.relationBlueprints ?? []) as unknown[];
  blueprints.forEach((b, i) => {
    if (!isRecord(b) || typeof b.id !== 'string' || typeof b.rootCollection !== 'string' || !Array.isArray(b.levels)) {
      throw new Error(`relationBlueprints[${i}] needs "id", "rootCollection" and "levels"`);
    }
  });
  return parsed as WorkspaceConfig;
}

/** Where a Nested View badge (`code` display key) is configured. */
export type BadgeTarget =
  /** Root documents of a collection: schemas[collection].displayBadgeField. */
  | { kind: 'collection'; collection: string }
  /** Embedded array at `path`: schemas[collection].coreFields…[path].displayBadgeField. */
  | { kind: 'array'; collection: string; path: string[] };

/** Returns a new config with the badge field set (or removed when `field` is null). */
export function withBadgeField(config: WorkspaceConfig, target: BadgeTarget, field: string | null): WorkspaceConfig {
  const next = structuredClone(config);
  const assign = (obj: Record<string, unknown>) => {
    if (field) obj.displayBadgeField = field;
    else delete obj.displayBadgeField;
  };
  next.schemas ??= {};
  const schema = (next.schemas[target.collection] ??= {});
  if (target.kind === 'collection') {
    assign(schema as Record<string, unknown>);
    return next;
  }
  let node = (schema.coreFields ??= {}) as Record<string, unknown>;
  target.path.forEach((segment, i) => {
    const existing = node[segment];
    const fieldDef: Record<string, unknown> = isRecord(existing) ? existing : { type: 'array' };
    node[segment] = fieldDef;
    if (i === target.path.length - 1) {
      assign(fieldDef);
    } else {
      if (!isRecord(fieldDef.items)) fieldDef.items = {};
      node = fieldDef.items as Record<string, unknown>;
    }
  });
  return next;
}

// ---------------------------------------------------------------------------
// Schema scopes: the global `schemas`, or the schemas of one connection
// (`connectionSchemas[<connection id>]`), which replace the global ones per
// collection while a tab of that connection is active.
// ---------------------------------------------------------------------------

/** Where a schema lives: `'global'`, or the id of a connection profile. */
export type SchemaScope = 'global' | (string & {});

export type ConnectionSchemas = NonNullable<WorkspaceConfig['connectionSchemas']>;

/** Connection of the active tab (null without one). */
export function activeConnectionId(): string | null {
  const { tabs, activeId } = useTabStore.getState();
  return tabs.find((t) => t.id === activeId)?.connectionId ?? null;
}

export function useActiveConnectionId(): string | null {
  return useTabStore((s) => s.tabs.find((t) => t.id === s.activeId)?.connectionId) ?? null;
}

const profileName = (id: string) => useConnectionStore.getState().profiles.find((p) => p.id === id)?.name;

/**
 * Key of a connection's entry in `connectionSchemas`: its id, or — for a config
 * made on another machine, where ids differ — an entry with the same connection name.
 */
export function connectionKey(config: WorkspaceConfig, id: string | null | undefined, name: string | undefined = id ? profileName(id) : undefined): string | null {
  if (!id) return null;
  const all = config.connectionSchemas;
  if (all?.[id]) return id;
  if (!all || !name) return null;
  return Object.keys(all).find((k) => all[k]?.name === name) ?? null;
}

/** The schemas a scope holds itself (not merged with the global ones). */
export function scopeSchemas(config: WorkspaceConfig, scope: SchemaScope): Record<string, CollectionSchema> {
  if (scope === 'global') return config.schemas ?? EMPTY_SCHEMAS;
  const key = connectionKey(config, scope);
  return (key && config.connectionSchemas?.[key]?.schemas) || EMPTY_SCHEMAS;
}

/** Schemas in effect on a connection: global ones, with that connection's own on top. */
export function effectiveSchemas(config: WorkspaceConfig, connectionId: string | null | undefined): Record<string, CollectionSchema> {
  const base = config.schemas ?? EMPTY_SCHEMAS;
  if (!connectionId) return base;
  const own = scopeSchemas(config, connectionId);
  return own !== EMPTY_SCHEMAS && Object.keys(own).length ? { ...base, ...own } : base;
}

/** Scope an edit of `collection` goes to when none is given: the active connection's schema if it has one. */
export function autoScope(config: WorkspaceConfig, collection: string, connectionId: string | null = activeConnectionId()): SchemaScope {
  return connectionId && scopeSchemas(config, connectionId)[collection] ? connectionId : 'global';
}

/** Connections (entry names) with their own schema of `collection`. */
export function connectionsWith(config: WorkspaceConfig, collection: string): { key: string; name: string }[] {
  return Object.entries(config.connectionSchemas ?? {})
    .filter(([, e]) => !!e?.schemas?.[collection])
    .map(([key, e]) => ({ key, name: e?.name ?? key }));
}

function withScopedSchema(config: WorkspaceConfig, scope: SchemaScope, collection: string, schema: CollectionSchema | null): WorkspaceConfig {
  if (scope === 'global') {
    const schemas = { ...config.schemas };
    if (schema) schemas[collection] = schema;
    else delete schemas[collection];
    return { ...config, schemas };
  }
  const all: ConnectionSchemas = { ...config.connectionSchemas };
  const key = connectionKey(config, scope) ?? scope;
  const entry = all[key];
  const map = { ...entry?.schemas };
  if (schema) map[collection] = schema;
  else delete map[collection];
  if (Object.keys(map).length) all[key] = { name: profileName(scope) ?? entry?.name ?? scope, schemas: map };
  else delete all[key];
  if (Object.keys(all).length) return { ...config, connectionSchemas: all };
  const { connectionSchemas: _dropped, ...rest } = config;
  return rest;
}

interface WorkspaceState {
  config: WorkspaceConfig;
  setConfig: (config: WorkspaceConfig) => void;
  setBadgeField: (target: BadgeTarget, field: string | null) => void;
  /**
   * Create or edit one collection's schema. Without `scope` the edit goes to the
   * active connection's own schema when it has one, else to the global schema.
   * Editing a connection that has no schema of the collection yet starts from the global one.
   */
  updateSchema: (collection: string, update: (schema: CollectionSchema) => CollectionSchema, scope?: SchemaScope) => void;
  /** Remove a schema; for a connection this drops its own schema (the global one applies again). */
  removeSchema: (collection: string, scope?: SchemaScope) => void;
  /** Insert or replace a saved relation blueprint (by id). */
  saveBlueprint: (blueprint: RelationBlueprint) => void;
  removeBlueprint: (id: string) => void;
  /** Insert or replace a saved view / query preset (by id). */
  savePreset: (preset: QueryPreset) => void;
  removePreset: (id: string) => void;
  /** Insert or replace a fetch recipe (by id). */
  saveRecipe: (recipe: Recipe) => void;
  removeRecipe: (id: string) => void;
  resetToExample: () => void;
}

export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set) => ({
      config: EXAMPLE_CONFIG,
      setConfig: (config) => set({ config }),
      setBadgeField: (target, field) =>
        set((s) => {
          const scope = autoScope(s.config, target.collection);
          if (scope === 'global') return { config: withBadgeField(s.config, target, field) };
          const scoped = withBadgeField({ schemas: { ...scopeSchemas(s.config, scope) } }, target, field);
          return { config: withScopedSchema(s.config, scope, target.collection, scoped.schemas?.[target.collection] ?? {}) };
        }),
      updateSchema: (collection, update, scope) =>
        set((s) => {
          const where = scope ?? autoScope(s.config, collection);
          const current =
            where === 'global'
              ? s.config.schemas?.[collection]
              : (scopeSchemas(s.config, where)[collection] ?? (s.config.schemas?.[collection] ? structuredClone(s.config.schemas[collection]) : undefined));
          return { config: withScopedSchema(s.config, where, collection, update(current ?? {})) };
        }),
      removeSchema: (collection, scope = 'global') => set((s) => ({ config: withScopedSchema(s.config, scope, collection, null) })),
      saveBlueprint: (blueprint) =>
        set((s) => {
          const list = s.config.relationBlueprints ?? [];
          const exists = list.some((b) => b.id === blueprint.id);
          return {
            config: {
              ...s.config,
              relationBlueprints: exists ? list.map((b) => (b.id === blueprint.id ? blueprint : b)) : [...list, blueprint],
            },
          };
        }),
      removeBlueprint: (id) =>
        set((s) => ({
          config: { ...s.config, relationBlueprints: (s.config.relationBlueprints ?? []).filter((b) => b.id !== id) },
        })),
      savePreset: (preset) =>
        set((s) => {
          const list = s.config.queryPresets ?? [];
          const exists = list.some((p) => p.id === preset.id);
          return {
            config: { ...s.config, queryPresets: exists ? list.map((p) => (p.id === preset.id ? preset : p)) : [...list, preset] },
          };
        }),
      removePreset: (id) =>
        set((s) => ({ config: { ...s.config, queryPresets: (s.config.queryPresets ?? []).filter((p) => p.id !== id) } })),
      saveRecipe: (recipe) =>
        set((s) => {
          const list = s.config.recipes ?? [];
          const exists = list.some((r) => r.id === recipe.id);
          return {
            config: { ...s.config, recipes: exists ? list.map((r) => (r.id === recipe.id ? recipe : r)) : [...list, recipe] },
          };
        }),
      removeRecipe: (id) =>
        set((s) => ({ config: { ...s.config, recipes: (s.config.recipes ?? []).filter((r) => r.id !== id) } })),
      resetToExample: () => set({ config: EXAMPLE_CONFIG }),
    }),
    {
      name: 'litemongo.workspace',
      version: 3,
      storage: createJSONStorage(() => localStorage),
      // v2: drop the example's descriptions from configs saved before.
      // v3: drop per-environment schemas (envSchemas), replaced by per-connection ones.
      migrate: (persisted, version) => {
        const state = persisted as { config?: WorkspaceConfig & { envSchemas?: unknown } };
        if (!state?.config) return persisted as WorkspaceState;
        let config = state.config;
        if (version < 2) config = withoutExampleDescriptions(config);
        if (version < 3 && 'envSchemas' in config) {
          const { envSchemas: _old, ...rest } = config;
          config = rest;
        }
        return { ...state, config } as WorkspaceState;
      },
    },
  ),
);

export function usePresets(): QueryPreset[] {
  return useWorkspaceStore((s) => s.config.queryPresets) ?? [];
}

export function useBlueprints(): RelationBlueprint[] {
  return useWorkspaceStore((s) => s.config.relationBlueprints) ?? EMPTY_BLUEPRINTS;
}
const EMPTY_BLUEPRINTS: RelationBlueprint[] = [];

export function useRecipes(): Recipe[] {
  return useWorkspaceStore((s) => s.config.recipes) ?? EMPTY_RECIPES;
}
const EMPTY_RECIPES: Recipe[] = [];

/**
 * Schemas in effect: global ones with a connection's own schemas on top.
 * `connectionId` defaults to the active tab's connection; pass null for the global schemas only.
 */
export function useSchemas(connectionId?: string | null): Record<string, CollectionSchema> {
  const active = useActiveConnectionId();
  const id = connectionId === undefined ? active : connectionId;
  const name = useConnectionStore((s) => (id ? s.profiles.find((p) => p.id === id)?.name : undefined));
  const base = useWorkspaceStore((s) => s.config.schemas) ?? EMPTY_SCHEMAS;
  const own = useWorkspaceStore((s) => {
    const key = connectionKey(s.config, id, name);
    return key ? s.config.connectionSchemas?.[key]?.schemas : undefined;
  });
  return useMemo(() => (own && Object.keys(own).length ? { ...base, ...own } : base), [base, own]);
}
const EMPTY_SCHEMAS: Record<string, CollectionSchema> = {};

/** Schema in effect for `collection` (the active connection's own, else global). */
export function useSchema(collection: string | null | undefined): CollectionSchema | undefined {
  const all = useSchemas();
  return collection ? all[collection] : undefined;
}

/**
 * Badge field for an array at `path` (segments, no indices), from
 * schema.coreFields[...].displayBadgeField; falls back to `code` when items have one.
 */
export function badgeFieldFor(
  schema: CollectionSchema | undefined,
  path: string[],
  sampleItem: unknown,
): string | undefined {
  let node: unknown = schema?.coreFields;
  for (let i = 0; i < path.length; i++) {
    if (!isRecord(node)) {
      node = undefined;
      break;
    }
    const field = node[path[i] as string];
    node = i === path.length - 1 ? field : isRecord(field) ? field.items : undefined;
  }
  if (isRecord(node) && typeof node.displayBadgeField === 'string') return node.displayBadgeField;
  if (isRecord(sampleItem) && typeof sampleItem.code === 'string') return 'code';
  return undefined;
}
