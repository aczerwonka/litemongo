# Project: LiteMongo - Lightweight MongoDB Dev & Jump-Host Client

## 1. Project Overview & Goals

LiteMongo is a fast, lightweight, web-based MongoDB client and developer workbench designed as an open-source, zero-seat-cost alternative to heavy/paid tools like Studio 3T and MongoDB Compass.

### Core Objectives
* **Jump-Host Ready:** Packaged as a single, stateless, multi-arch (`linux/amd64`, `linux/arm64`) Docker container to run on AWS EC2 jump hosts and expose a web UI.
* **Zero-State Security:** The server never persists credentials on disk or in memory across sessions; connection profiles live exclusively in the developer's browser, with Read-Only guardrails enforced on jump hosts.
* **PWA & Future Desktop Ready:** Built as a Progressive Web App (PWA) so developers can install it locally in a standalone window, with a clean architecture ready to wrap in Neutralino.js or Electron later.
* **Modern MongoDB Support:** Full compatibility with MongoDB v8 and v9 wire protocols using official drivers.
* **Zero-Lag Relational Browsing:** Native support for 2-to-3 level Master-Detail views using application-level batched `$in` queries rather than heavy database-side `$lookup` aggregations.
* **Intelligent Cascading ID Remapping:** Copy a relational graph (Master + Children + Grandchildren + Nested Arrays) via Extended JSON (`EJSON`) and paste locally with a two-pass deterministic ID renumbering engine that preserves BSON types and updates foreign keys without corrupting domain codes.
* **Portable Workspace Configuration (`litemongo.config.json`):** Single exportable/importable JSON file storing static domain schemas (essential for MongoDB 8), saved Relation Blueprints, Nested View `code` badge mappings, Query Presets, and ID renumbering rules.
* **MCP Server Ready:** Built-in Model Context Protocol (MCP) server endpoint (`/mcp`) exposing user-documented schemas, relation blueprints, and read-only master-detail query tools to AI coding assistants.

---

## 2. Technical Stack

### Backend (Stateless Proxy, API, Static Server & MCP Endpoint)
* **Runtime:** Node.js (v22 LTS) with TypeScript
* **Web Framework:** Fastify (minimal overhead, high throughput)
* **Database Driver:** Official `mongodb` Node.js driver (`bson` / `EJSON` support)
* **MCP Integration:** `@modelcontextprotocol/sdk` (SSE / Streamable HTTP transport mounted on `/mcp`)
* **Architecture:** Serves `/api/*`, `/mcp`, and the compiled static React frontend from a single process/port.

### Frontend (UI & PWA)
* **Framework:** React 19 + TypeScript
* **Build Tool:** Vite + `vite-plugin-pwa` (standalone app-like windowing and offline asset caching)
* **Styling & Components:** Tailwind CSS + Shadcn UI (Radix primitives)
* **Data Grid:** `@tanstack/react-table` (flat tables, expandable JSON trees, and nested sub-tables with configurable `code` badges)
* **State & Caching:** `@tanstack/react-query` (query caching) + `zustand` (multi-tab workspace state, browser-scoped connection profiles, and portable config state)
* **Code/Query Editor:** `@monaco-editor/react` (raw JSON/MQL editing with custom schema & `$elemMatch` autocomplete)

### Deployment & Infrastructure
* **Containerization:** Multi-stage `Dockerfile` (Stage 1: Build React & Compile TS; Stage 2: Minimal `node:22-alpine` production image).
* **Multi-Platform:** Built via Docker Buildx targeting `linux/amd64` and `linux/arm64` (AWS Graviton).

---

## 3. Security & Stateless Connection Architecture

* **Zero Server-Side Persistence:** The Fastify backend must **never** store MongoDB connection strings, passwords, or TLS credentials on disk, in environment variables, or in a shared server store. On an AWS jump host, the container acts strictly as a stateless proxy.
* **Browser-Scoped Credential Storage:** Connection profiles (name, URI, environment color tag, `readOnly` flag) are stored exclusively in the developer's browser (`localStorage` with optional WebCrypto passphrase encryption, or scoped session cookies) and transmitted per API request via headers (`X-Mongo-URI`, `X-Read-Only`).
* **Short-Lived Connection Pooling:** Backend caches `MongoClient` instances keyed by a cryptographic hash of the incoming URI with a short idle TTL (e.g., 5 minutes), automatically closing idle sockets.
* **Jump-Host Read-Only Guardrails:**
  * Jump-host connections should authenticate using MongoDB read-only users (`read` role) at the database layer.
  * Any connection marked `readOnly: true` (or when global `FORCE_READ_ONLY=true` is set on the container) enforces a hard server-side middleware block (`server/src/middleware/readOnly.ts`) on all mutating endpoints (`/api/transfer/paste`, `/api/document/update`, `/api/document/delete`).

---

## 4. Core Architectural Patterns & Features

### A. Multi-Tab Workspace & Environment Safety Guards
* **Color-Coded Environment Headers:** Each connection profile has a color tag (e.g., Red for `AWS Jump Host Prod`, Green for `Local Docker Dev`) rendered prominently in the active tab header alongside a one-click **Read-Only Lock** toggle.
* **Multi-Tab Interface:** Browser-like tab bar allowing developers to run independent queries across different collections, databases, or connections simultaneously without losing state.
* **New tab** (`components/CollectionPicker.tsx`, `NewTab` in `QueryWorkspace.tsx`): type-to-filter collection picker (database select, ↑ ↓ Enter), saved view, Script, Recipe.
* **Tree sync** (`RoboTree.tsx`): toolbar group "Unfold the same in every document" + "match list items by" (code / suggested item fields such as role, type / position / all) + "Unfold all like document N". **⌖ Unfold by path** (`lib/unfoldPath.ts`, tests in `client/test/`, `npm test -w client`): `contractors.role = POLICYHOLDER`, `covers[code=COVER_*].deductible`, `claims2.status != CLOSED`, `;` for several; own field wins over a same-named link, `⛓name` = linked collection; rules kept and re-applied after each run.

### A2. Environments & Free-Query Mode
* **Environment tiers:** PROD / CLIENT (red, always read-only, lock cannot be opened), TEST / UAT (orange, unlocking writes asks for confirmation), DEV / LOCAL (green).
* **Shared TEST / UAT profiles (web only, opt-in exception to zero server-side credentials)** (`server/src/lib/sharedProfiles.ts`): admin sets `SHARED_PROFILES` (JSON) or `SHARED_PROFILES_FILE`; only `env` test/uat allowed (anything else = server refuses to start), `readOnly` defaults to true. `GET /api/shared-profiles` returns id/name/env/readOnly/`displayUri` (password removed); the client merges them into `useConnectionStore` as `shared:<id>` profiles (`profile.shared`, never persisted, not editable) and sends `X-Mongo-Profile` instead of `X-Mongo-URI` (`lib/connectionHeaders.ts`, also used by the script worker). `mongoUriFrom` resolves the profile; an unknown id is 400 and read-only. Only `server/src/index.ts` loads them; the Electron app does not.
* **Free-query (script) mode:** mongosh-style scripts run in a Web Worker in the browser (`client/src/lib/shell/worker.ts`, sync XHR); the server never evaluates user code, it only executes single operations via `/api/shell/op`.

### A2b. Document Edit/Delete & Local Docker Discovery
* **Edit / delete** (`client/src/components/DocumentActions.tsx`): select rows in a query tab → ✎ Edit (one doc, full doc re-fetched by `_id`, saved with `replaceOne`; `_id` immutable) or 🗑 Delete N (`deleteMany` by `_id $in`, confirm dialog). Disabled on read-only connections; server guards with `requireWritable`.
* **Docker scan** (`server/src/lib/dockerScan.ts`, `client/src/components/DockerScan.tsx`): New-connection dialog finds MongoDB via Docker-compatible sockets (Docker Desktop, Colima, OrbStack, Rancher, Podman, DOCKER_HOST), `docker`/`podman` CLI fallback, and a localhost port probe; reads credentials from mongo image env (official, Bitnami, community/Atlas local) and from `mongodb://` URIs in other containers' env; verifies each with hello + login. Returns credentials only to a loopback client; nothing is stored.

### A3. Fetch Recipes (Templates) Mode
* **Recipe tab mode** (`client/src/components/RecipeWorkspace.tsx`): parameterised multi-step fetch plans — built-in templates in `client/src/lib/recipeTemplates.ts`, user recipes saved in `litemongo.config.json` (`recipes`).
* **Per-step fetch algorithm** (`server/src/db/recipeRunner.ts`, `POST /api/recipe/run`, find() only): `in` (one `$in`), `batched` (`$in` packets of `batchSize`, `concurrency` in flight), `nested-loop` (one query per parent with own sort/limit, `{{parent.path}}` placeholders). `{{param}}` placeholders are filled in raw EJSON before parsing; empty optional params drop their filter key.
* **Presentations** (`RecipeViews.tsx`): Dossier (card per root with child sections as cards/table/chips), Board (columns by `view.groupBy`), Trace (per-step stats + query waterfall), JSON.

### A3b. In-App Help
* **Help registry** (`client/src/lib/help.ts`): one entry per feature — title, summary, short `points` (the `?` popup), and for the Help dialog `sections` (text / points / `examples` code→result tables, `backticks` = inline code), `related` topics, `video` / `media`. `HelpTip` (`components/Help.tsx`) puts a `?` next to the feature; the header `? Help` dialog (near full screen, `Modal size="screen"`) has a search box, a page per topic (`HelpPage`: text left, recording right) and the keyboard shortcuts. The tree's synchronized unfolding has its own topic (`tree-unfold`), linked from `?` in the tree toolbar and the ⌖ Unfold by path popup.
* **Screenshots** (`client/public/help/<id>.jpg`): regenerate with `npm run help:screens` (`scripts/help-screens.mjs`, headless system Chrome over CDP, no deps) against the dev server + seeded MongoDB. Add/rename a feature → update `help.ts` and the script's steps. UI elements it clicks are found by text / `data-help` anchors.
* **Screen recordings** (`client/public/help/<id>.webm`, entries with `video: true` in `help.ts`): recorded by the same script (`record(id, target, fn)`: CDP screencast + a fake cursor with click ripples, then encoded to WebM in a second tab via canvas + MediaRecorder — no ffmpeg). `HelpCard` plays them looped/muted like a GIF, falling back to the `.jpg`. `--no-video` skips them.
* **Popups:** every `Dropdown` panel has a header row with `heading` and a ✕ (`CloseButton` in `ui.tsx`); custom popovers (e.g. `DistinctPopover`) use `CloseButton` too. Esc / click outside still close.

### A3c. Schema Code Dictionaries & Sharing
* **Code meanings** (`FieldDef.codes` in `coreFields`, next to `enum`): `{ "ACTIVE": "Policy in force" }`; edited via 📖 in the Schema editor's Allowed values column (`CodeDictionaryRow` in `SchemaManager.tsx`). Shown as cell tooltips (`values.tsx`), grid header hints, Monaco autocomplete/hover, Markdown docs and MCP `list_schemas`.
* **Export / import** (`client/src/components/SchemaShare.tsx`, helpers in `client/src/lib/schema.ts`): ⇪ Export… (under the collection list) exports the whole schema of the picked scope (collections can be left out) as a `{ kind: "litemongo.schema", schemas }` bundle (JSON) or Markdown; ⇩ Import schema accepts a bundle or a whole `litemongo.config.json`, merging (`mergeSchema`: receiver's text wins, new fields/codes/meanings added) or replacing.

* **Global vs per-connection schemas** (`connectionSchemas` in config: `{ <profile id>: { name, schemas } }`, scopes in `useWorkspaceStore.ts`): `schemas` is global; a connection's own `schemas` replace the global entry per collection while a tab of that connection is active (matched by id, or by name for a config from another machine). `useSchemas()` / `useSchema()` return the effective schemas for the active tab's connection; `updateSchema` without a scope writes to the active connection's own schema if it has one, else global. Schema editor: 🌐 Global / ⛁ Connection + connection select, "＋ Own schema (copy of global)", "Back to global"; ⇪ Export (as used on the connection, or only its own) and ⇩ Import into the picked scope. MCP `list_schemas` takes optional `connection` (name or id).

### A4. Saved Views & Column Prefs
* **Saved views** (`client/src/components/SavedViews.tsx`, stored as `queryPresets` in `litemongo.config.json`): ★ Save view snapshots a tab — query, joins (`levels`), view mode, detail sections (`hiddenSections`/`shownSections`), columns; picking a view opens and runs it.
* **Column prefs** (`client/src/store/useColumnPrefs.ts`, `ColumnMenu.tsx`): ⚙ in each grid's first header cell shows/hides and reorders columns; header cells drag to reorder. Kept per tab (`columns`, keyed by collection or `collection:array[]`) and saved with a view.

### B. Multi-Mode Data Visualization & Configurable `code` Badges
Each query tab toggles seamlessly between three view modes on the same dataset:
1. **Tree View:** Collapsible, syntax-highlighted JSON/BSON node tree for inspecting deeply nested structures.
2. **Flat Table View:** Standard tabular grid with dynamic columns derived from top-level fields.
3. **Nested Tabular View (Table-in-Table):** Master-detail grid where expanding a master row renders embedded sub-tables for child collections or nested arrays (up to 3 levels deep).
   * **Key field (`displayBadgeField` in config):** per collection / nested path (default `code` when present). No badges: the key column comes first in bold, collapsed arrays / linked lists show key values as plain text (`COVER_FIRE, LOAD_AGE +2`), tree nodes are named by it. Chosen under ⚙ (Columns) or in the Schema editor.
   * **Nested table UX:** rows folded by default; an unfolded row shows chips grouped as LINKED COLLECTIONS (green ⛓) vs INSIDE THIS DOCUMENT (arrays/objects); a chip opens that section in every row (linked open by default, arrays/objects via `shownSections`).

### C. Simple Graph Relation Blueprints & Batched `$in` Engine
* **Saved Relation Blueprints:** Users define simple, visual graph-like links between collections (e.g., `policies._id -> claims.policyId -> claim_items.claimId`) and save them in `litemongo.config.json`.
* **Application-Level `$in` Batching (`server/src/db/batcher.ts`):** Avoids expensive `$lookup` aggregations on production jump hosts:
  1. **Level 1 (Master):** Fetch `N` documents (default limit: 100) from the primary collection.
  2. **Level 2 (Detail):** Extract unique keys in memory and execute **one** query: `db.child.find({ [foreignKey]: { $in: extractedIds } })`.
  3. **Level 3 (Sub-Detail):** Extract Level 2 keys and execute **one** `$in` query against the grandchild collection.

### D. Intelligent Cascading ID Remapping & EJSON Pipeline (`server/src/db/importer.ts`)
When copying documents across environments (e.g., Jump Host -> Local) and pasting with **Renumber / Remap IDs** enabled, the backend executes a **Two-Pass Deterministic Graph Remapper** using `bson` (`EJSON.parse` / `EJSON.stringify`):
1. **Strict BSON Type Preservation:** All serialization over the browser clipboard uses Extended JSON (`EJSON`) so `ObjectId`, `Decimal128`, `ISODate`, `Long`, and `UUID` survive round-trips without degrading into strings.
2. **Pass 1 — Graph Indexing & New ID Generation:**
   * Scans all selected Master documents, batched Detail/Sub-Detail collections, and nested sub-documents containing ID fields (configured via `RelationBlueprint` and schema `idPaths`, e.g., `_id`, `covers[].coverId`).
   * Builds a `Map<SerializedOldId, NewTypedId>` matching the exact original BSON type (`new ObjectId()` for `ObjectId`, new UUIDv4 for `UUID`, or user-defined pattern/prefix rule for custom string/numeric business IDs like `POL-2026-XXXX`).
3. **Pass 2 — Context-Aware Reference Rewriting:**
   * Walks every document and nested array in the bundle.
   * Rewrites soft foreign keys (`policyId`, `parentCoverId`, etc.) **only** when the value matches an entry in the `OldId -> NewId` translation map.
   * **Domain Code Protection:** Fields marked as domain enums/codes (e.g., `loading.code`, `coverType`) are explicitly excluded from remapping so shared reference codes remain intact.
   * **Pre-Paste Dry-Run Preview:** Returns a summary of remapped root IDs, nested array IDs, and updated foreign-key links before committing the insert locally.

### E. Portable JSON Configuration (`litemongo.config.json`)
* Stores user-defined **Collection Schemas** (documenting core/non-changing structural elements, `idPaths`, and `{ code, value }` dictionaries for MongoDB 8 & 9), **Relation Blueprints**, **Nested View Display Rules** (`code` attribute mappings), **Saved Query Presets**, and **ID Renumbering Rules**.
* **1-Click Sync:** Copy to clipboard or download `litemongo.config.json` from the Jump Host instance and paste/import it into the Local environment.

### F. Hybrid Query Builder, App-Level Schema & Quick Inspectors
* **Visual + Raw Dual Mode:** Simple visual filter/projection helper synced two-way with raw **Monaco Editor**.
* **Application-Level Schema Registry:** Drives Monaco autocomplete (`$elemMatch`, nested paths, enum values) and MCP AI context even on MongoDB 8 where DB-level schema descriptions are absent.
* **Distinct Values & Index Viewer:**
  * **Quick Distinct Inspector:** Click any column/field header to view distinct values and frequency counts across the active result set (e.g., all unique `loadings.code` values).
  * **Collection Index Viewer:** Lightweight drawer listing existing indexes (`keys`, `unique`, `sparse`) on the active collection.

### G. Embedded MCP Server (`/mcp`)
* Lightweight MCP server mounted on `/mcp` (SSE/HTTP, strictly read-only) exposing:
  * `list_schemas`: Returns documented JSON schemas (core fields & code/value dictionaries).
  * `list_relations`: Returns configured Master-Detail relation blueprints.
  * `query_master_detail`: Executes a safe read-only query using a saved Relation Blueprint and returns the stitched 2-to-3 level hierarchy.

### H. Phased Roadmap (Post-MVP)
Keep clean module boundaries in Phase 1 so these can be added later without refactoring:
1. **Inline Document Diffing (Low Priority / Phase 2):** Side-by-side EJSON diff viewer comparing two documents or Jump Host vs. Local by ID.
2. **Sensitive Data Masking on Copy/Export (Phase 2):** Configurable PII anonymization rules (`iban`, `ssn`, `email`) applied when copying from Jump Host environments.
3. **In-App LLM Query Assistant (Phase 2+):** Internal `QueryAssistantProvider` interface in `QueryWorkspace.tsx` for natural-language-to-MQL generation.

---

## 5. Directory Structure

```text
litemongo/
├── Dockerfile                      # Multi-stage build for amd64 & arm64
├── docker-compose.yml              # Local dev setup with MongoDB 8 & seed script
├── mongo-seed.js                   # Insurance domain sample data (policies, claims, claim_items)
├── mongo-seed-rich.js              # Rich data: persons, contractors, policies2, claims2 (dynamic attributes)
├── litemongo.config.example.json   # Sample portable workspace config
├── package.json                    # Root workspace scripts
├── server/                         # Fastify Stateless Proxy + MCP Server
│   ├── src/
│   │   ├── index.ts                # Entry point, static UI serving & /mcp mount
│   │   ├── db/
│   │   │   ├── connection.ts       # Stateless TTL-cached MongoClient pool
│   │   │   ├── batcher.ts          # Master-Detail $in query & stitching engine
│   │   │   ├── recipeRunner.ts     # Fetch recipes: $in / batched / nested-loop steps + trace
│   │   │   └── importer.ts         # Two-Pass EJSON graph remapper & paste engine
│   │   ├── mcp/
│   │   │   └── mcpServer.ts        # MCP tools (list_schemas, list_relations, query_master_detail)
│   │   ├── routes/
│   │   │   ├── query.ts            # Find, projection, distinct values & index list endpoints
│   │   │   ├── transfer.ts         # EJSON clipboard bundle export, dry-run & paste endpoints
│   │   │   ├── recipe.ts           # POST /api/recipe/run (read-only)
│   │   │   ├── document.ts         # /api/document/get|update|delete by _id (update/delete RO-guarded)
│   │   │   ├── docker.ts           # /api/docker/scan: localhost-only (loopback IP + Host), DOCKER_SCAN=false disables
│   │   │   └── shell.ts            # Script-mode ops (/api/shell/op): one driver call per db.coll.method(); writes RO-guarded
│   │   └── middleware/
│   │       └── readOnly.ts         # Blocks mutations when X-Read-Only or FORCE_READ_ONLY is active
│   └── tsconfig.json
└── client/                         # React + Vite + PWA Frontend
    ├── public/                     # PWA icons and manifest assets
    ├── src/
    │   ├── store/
    │   │   ├── useConnectionStore.ts  # Browser-only connection profiles, safety colors & RO locks
    │   │   ├── useWorkspaceStore.ts   # Portable config (schemas, relation blueprints, presets)
    │   │   └── useTabStore.ts         # Multi-tab query states & view modes
    │   ├── components/
    │   │   ├── TabBar.tsx             # Multi-tab management + color-coded Env Safety Banner
    │   │   ├── QueryWorkspace.tsx     # Hybrid Visual + Monaco Editor + Saved Presets dropdown
    │   │   ├── DataViewer.tsx         # Switcher: Tree vs Flat Table vs Table-in-Table (`code` badges)
    │   │   ├── DistinctPopover.tsx    # Quick distinct value & count inspector for any field
    │   │   ├── IndexDrawer.tsx        # Lightweight collection index viewer
    │   │   ├── RelationBuilder.tsx    # Simple visual graph editor for Master-Detail blueprints
    │   │   ├── ImportExportModal.tsx  # Data clipboard transfer + ID remapper & Config JSON sync
    │   │   └── SchemaManager.tsx      # Document core/non-changing fields & enum dictionaries
    │   ├── hooks/
    │   │   └── useSchemaAutocomplete.ts # Monaco completion provider ($elemMatch, enums)
    │   └── App.tsx
    ├── vite.config.ts              # Includes vite-plugin-pwa config
    └── tsconfig.json
```

---

## 6. Coding Standards & Scope Discipline

* **Build Scope Discipline:** Prioritize a rock-solid **Day-1 Alpha** first (Stateless Proxy + Read-Only Lock + Multi-Tab Query Editor + Tree & Flat Table Views + 2-level Batched `$in` Join + EJSON Copy/Paste with Two-Pass ID Remapping + `litemongo.config.json` loader), then layer on Nested Table-in-Table with `code` badges, Distinct/Index inspectors, and the `/mcp` endpoint.
* **Strict TypeScript:** No `any` types unless wrapping raw dynamic BSON documents (use `Record<string, unknown>` or `Document` from `mongodb`).
* **EJSON Fidelity:** Always serialize/deserialize BSON types (`ObjectId`, `Date`, `Decimal128`, `Long`, `UUID`) using `bson` `EJSON` across API boundaries and clipboard payloads.
* **Zero Credential Leakage:** Never log `X-Mongo-URI` headers or store connection strings on the server filesystem.