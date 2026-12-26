# Callimachus MCP tool surface — agent-facing query layer

## Context

Callimachus is the queryable corpus index specified in `docs/callimachus-prd.md` (Alexandria family — see PRD §1–§2 for the system vision and §5.1 for the tool surface this job builds). Three pieces ship to `origin/main` before this job runs and are prerequisites:

1. **PR #13 — package skeleton** (commit-ish `686c0d0`): `packages/callimachus/` with domain types + Zod schemas (`Corpus`, `Chunk`, `Entity`, `Edge`, `Summary`, `Location`, `Scope`, `ToolResult`), SQLite/Drizzle schema (`corpora`, `chunks`, `entities`, `edges`, `summaries`, `corrections`, `runs`), `SourceAdapter` contract + `AdapterRegistry`, `CorpusRegistry`, and the `calli` CLI with `corpus add|list|status|remove` working and `index|reindex|watch|inspect|correct|export|mcp|serve` stubbed.
2. **Book adapter** — `@maisie/callimachus-adapter-book` exports `createBookAdapter()` implementing the full `SourceAdapter` contract for EPUB/plain text. Not a hard dependency of this job, but used in end-to-end tests against a real indexed corpus.
3. **Indexing pipeline** — `packages/callimachus/src/pipeline/` with `runIndex(...)`, pass orchestrator, run log, `Anthropic`/`DryRun` LLM clients. After this lands, running `calli index <corpus_id>` populates `chunks`, `entities`, `edges`, and `summaries` for a registered corpus.

**This job delivers the agent-facing tool surface from PRD §5.1**: the nine tools that let an LLM interrogate an indexed corpus with citations. It is what makes Calli (the agent persona) actually useful — without it, the index sits there and nobody can ask it questions.

Two transports, one query layer:
- **MCP server (primary)** — stdio JSON-RPC, conforming to Model Context Protocol. Any MCP client (Claude Desktop, Claude Code, the future Calli persona inside Maisie) can spawn it and call its tools. Spawned via `calli mcp`.
- **HTTP API (secondary)** — Hono router for non-MCP consumers (curl, internal Maisie services). Spawned via `calli serve --port=…`.

Both delegate to the same `QueryService` so behavior is identical across transports.

No watcher, no inspect/correct/export commands, no embeddings/vector search, no `summarize` *generation* (that's the indexing pipeline's job — the `summarize` tool here only retrieves and composes already-stored summaries; if a requested summary is missing it returns `not_found` with a suggestion to run `calli index`). Those are sibling follow-ons.

No Jira/GitHub ticket exists. Commit/PR should reference *"MCP tool surface — Callimachus PR #13 follow-on."*

## Target

- **Repo:** `maisie` (`thehammer/maisie`, `/Users/hammer/Software Development/Open Source/maisie`)
- **Branch:** `feat/callimachus-tool-surface`
- **Base:** `origin/main` (after the three prerequisite branches have merged)

## Files to change

### New: query service (transport-agnostic core)

- `packages/callimachus/src/tools/types.ts` — Zod input/output schemas for every tool, matching PRD §5.1 exactly. Define and export:
  - `CorpusListInput` (empty object), `CorpusListOutput` (array of `{ corpus_id, name, kind, last_indexed, chunk_count, entity_count }`).
  - `CorpusOverviewInput` (`{ corpus_id }`), `CorpusOverviewOutput` (`{ title, kind, structure_summary, top_entities: Entity[], top_level_summary, last_indexed }`).
  - `SearchInput` (`{ corpus_id, query, mode: 'semantic'|'structural'|'hybrid' (default 'hybrid'), scope?: Scope, limit?: number (default 20, max 100) }`), `SearchOutput` (`{ results: [{ location: Location, snippet, relevance: number, kind }], total, returned }`).
  - `EntityInput` (`{ corpus_id, name_or_id }`), `EntityOutput` = full `Entity` shape from `types/entity.ts` (no transformation).
  - `EntityEdgesInput` (`{ corpus_id, entity_id, direction: 'inbound'|'outbound'|'both', kind?: string, scope?: Scope, limit?: number (default 50) }`), `EntityEdgesOutput` (`{ edges: Edge[], total, returned }`).
  - `EntityMeetInput` (`{ corpus_id, entity_a, entity_b, scope?: Scope }`), `EntityMeetOutput` (`{ first_co_occurrence: Location, all: Location[], count }`).
  - `ReadInput` (`{ corpus_id, location: string /* URI */, depth: 'summary'|'scenes'|'full' (default 'summary') }`), `ReadOutput` (`{ location: Location, summary?: string, content?: string, entities_present: Entity[], child_locations: Location[] }`).
  - `SummarizeInput` (`{ corpus_id, target: { kind: 'corpus' } | { kind: 'entity', entity_id } | { kind: 'location', location } | { kind: 'range', from: location, to: location }, depth?: string }`), `SummarizeOutput` (`{ summary: string, level: string, generated_at: string }`).
  - `RelatedInput` (`{ corpus_id, location, kinds?: string[], limit?: number (default 10) }`), `RelatedOutput` (`{ related: [{ location: Location, relationship: string, score: number }] }`).

  Each tool's output schema must be wrapped at the response layer in the existing `ToolResult<T>` shape from `src/types/result.ts` — *do not* re-define `Success`/`NotFound`/`ErrorResult` here.

- `packages/callimachus/src/tools/query-service.ts` — `QueryService` class. Constructor: `{ db: Db, registry: CorpusRegistry, adapters: AdapterRegistry, clock?: () => Date }`. One async method per tool, named to mirror PRD §5.1: `corpusList`, `corpusOverview(input)`, `search(input)`, `entity(input)`, `entityEdges(input)`, `entityMeet(input)`, `read(input)`, `summarize(input)`, `related(input)`. Each:
  1. Validates input via the matching Zod schema. Invalid input → `ErrorResult` with `code: 'invalid_input'`, `retriable: false`, `message` carrying the first Zod issue.
  2. Confirms `corpus_id` resolves to a registered corpus via `registry.get(corpus_id)`. If not, `ErrorResult` with `code: 'corpus_not_found'`, `retriable: false`.
  3. Executes the query (see implementation notes below).
  4. Wraps the success payload in `Success<T>` with `scope_applied` (the `Scope` the call applied — empty object if none) and `generated_at` (`new Date(clock()).toISOString()`).

  **Implementation per tool:**
  - `corpusList`: `SELECT * FROM corpora` plus subquery counts for `chunks` and `entities` per corpus.
  - `corpusOverview`: fetch the corpus, then load (a) top 10 entities by `appearance_count DESC` from `entities`, (b) the single `summaries` row where `target_kind='corpus' AND depth='corpus'` for `top_level_summary` and `structure_summary` (when both are stored as corpus-level summaries with different `depth` values — e.g. `depth='corpus'` for prose, `depth='structure'` for outline; if either is missing, return `null` for that field rather than failing).
  - `search`: dispatch by `mode`. **structural** = LIKE over `entities.canonical_name`, `entities.aliases`, and `chunks.parent_path` (alias array is stored as a JSON string; search via `json_each`). **hybrid** (default) and **semantic** in this v1 both fall back to FTS5 over `chunks.content` if the FTS table exists; otherwise plain `LIKE`. Return `total` (full COUNT) plus `returned` (capped at `limit`). Each row carries `location: parseLocation(chunks.location_uri)`, a 200-char `snippet` centered on the first match, `kind: chunks.kind`, and `relevance` (FTS5 `bm25` score normalized to 0–1, or `0.5` when LIKE-only).
  - `entity`: try `eq(entities.id, name_or_id)` first; if no row, try `eq(entities.canonical_name, name_or_id)` (case-insensitive); if still none, search `aliases` JSON array; if still none, return `NotFound` with up to 5 `suggestions` ordered by `appearance_count DESC`.
  - `entityEdges`: SELECT from `edges` with WHERE on `from_entity_id` / `to_entity_id` based on `direction`, optional `kind` filter, optional `Scope` filter via `matchScope`. LIMIT by `limit`. Return `total` (COUNT pre-LIMIT) and `returned`.
  - `entityMeet`: find chunk ids where BOTH `a` and `b` have edges pointing at the same `location_uri`. v1: SELECT `e1.location_uri` FROM `edges e1 JOIN edges e2 ON e1.location_uri = e2.location_uri` WHERE `e1.from_entity_id = a AND e2.from_entity_id = b` (plus symmetric variants via `UNION`). ORDER BY `location_uri` ASC. `first_co_occurrence` = first row; `all` = full set; `count` = `all.length`. If empty, `NotFound`. Apply `scope` via `matchScope` before assembling output.
  - `read`: parse the input URI via `parseLocation`; verify it belongs to `corpus_id`; load the chunk. Then:
    - `depth=summary`: load `summaries` row where `target_kind='chunk' AND target_id=chunk.id`; leave `content` undefined.
    - `depth=scenes`: load the chunk's child chunks (those whose `parent_path` starts with the chunk's location path), return their stored summary; populate `child_locations`; leave `content` undefined.
    - `depth=full`: return the chunk's raw `content` (plus the summary if available).
    - `entities_present`: SELECT entities whose `first_location_uri` or `last_location_uri` equals the chunk URI, OR who have an `edges` row at that URI. Deduplicate by `entity.id`.
  - `summarize`: pure retrieval over the `summaries` table — never invokes the LLM. Resolve `target` to a `(target_kind, target_id)` pair, optional `depth` filter, return the matching row's `text` and `generated_at`. If missing → `NotFound` with `suggestions: ['Run \`calli index <corpus_id> --pass=summarize\`']`.
  - `related`: given a location, fetch entities at that location; for each entity, fetch its edges; collect the destination chunk URIs; rank by frequency × confidence. Return top `limit`. The `relationship` string is the edge `kind`; `score` is `confidence * (frequency / max_frequency)`.

- `packages/callimachus/src/tools/scope-filter.ts` — `matchScope(locationUri: string, scope: Scope | undefined): boolean`. Empty scope returns `true`. `include` requires at least one glob match against the URI path portion; `exclude` rejects on any match. Use a tiny inline matcher (translate `*` → `.*`, `?` → `.`, escape regex specials) — no new dependency.

- `packages/callimachus/src/tools/snippet.ts` — `extractSnippet(content: string, query: string, max: number = 200): string`. Lowercase-case-fold match for the first occurrence of any whitespace-separated term in `query`; return a window of up to `max` chars centered on the match, ellipsis-padded; fall back to the first `max` chars if no match found.

### New: MCP server transport

- `packages/callimachus/package.json` — add to `dependencies`: `@modelcontextprotocol/sdk` (^1.0.0), `zod-to-json-schema` (^3.23.x). Add to `bin`: `"calli-mcp": "./src/mcp/server.ts"`. Add script `mcp: "bun ./src/mcp/server.ts"`.

- `packages/callimachus/src/mcp/server.ts` — entry point with `#!/usr/bin/env bun`. Builds a `QueryService` from `openDb()` + `CorpusRegistry` + `AdapterRegistry` populated via `registerBuiltinAdapters`. Creates an MCP `Server` using `@modelcontextprotocol/sdk/server/index.js` with `name: 'callimachus'`, `version` read from `package.json`. Connects a `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`. Calls `registerTools(server, queryService)`. On any uncaught error, logs to `stderr` and exits 1 — never write JSON-RPC frames to stderr or non-protocol output to stdout.

- `packages/callimachus/src/mcp/register-tools.ts` — `registerTools(server, queryService)`. Registers all nine tools via `server.setRequestHandler(CallToolRequestSchema, ...)` plus `ListToolsRequestSchema` handler. The list handler returns one `Tool` entry per tool with `name` (snake_case, matching PRD §5.1), `description` (single sentence from `TOOL_DESCRIPTIONS` const), and `inputSchema` (JSON Schema via `zod-to-json-schema`, pre-computed at module load). The `CallToolRequest` handler dispatches by `request.params.name`, parses args, calls the corresponding `QueryService` method, and returns `{ content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.ok === false }`.

- `packages/callimachus/src/mcp/json-schema.ts` — wraps `zod-to-json-schema` with `{ target: 'jsonSchema7', $refStrategy: 'none' }`. Exposes `toJsonSchema(zod): object`.

### New: HTTP transport

- `packages/callimachus/src/http/server.ts` — exports `createHttpApp(queryService): Hono`. One route per tool:
  - `GET /v1/corpora` → `corpusList()`
  - `GET /v1/corpora/:corpus_id/overview` → `corpusOverview`
  - `POST /v1/corpora/:corpus_id/search` (body: SearchInput minus `corpus_id`)
  - `GET /v1/corpora/:corpus_id/entities/:name_or_id` → `entity`
  - `POST /v1/corpora/:corpus_id/entities/:entity_id/edges` (body: direction/kind/scope/limit)
  - `POST /v1/corpora/:corpus_id/entities/meet` (body: `{ entity_a, entity_b, scope? }`)
  - `POST /v1/corpora/:corpus_id/read` (body: ReadInput minus `corpus_id`)
  - `POST /v1/corpora/:corpus_id/summarize` (body: SummarizeInput minus `corpus_id`)
  - `POST /v1/corpora/:corpus_id/related` (body: RelatedInput minus `corpus_id`)
  - `GET /health` → `{ ok: true, version, corpora: <count> }`

  HTTP status: `200` for `Success`, `404` for `NotFound`, `400` for `invalid_input`/`corpus_not_found`, `500` otherwise. Use `hono` (^4.7.0).

- `packages/callimachus/src/http/serve.ts` — `startHttpServer({ app, port }): { stop(): Promise<void> }`. Uses `Bun.serve({ fetch: app.fetch, port })`.

### New: CLI subcommands

- `packages/callimachus/src/cli/mcp-cmd.ts` — replaces `mcp` stub. Usage: `calli mcp`. `await import('../mcp/server.js')`.
- `packages/callimachus/src/cli/serve-cmd.ts` — replaces `serve` stub. Usage: `calli serve [--port=N (default 7460)] [--host=H (default 127.0.0.1)]`. Logs to stderr; traps SIGINT/SIGTERM. Exit codes: 0 clean, 1 bind error, 2 db error.
- `packages/callimachus/src/cli/index.ts` — wire `mcp` and `serve`; update `--help`; remove from `cli/stubs.ts`.

### Modify: package exports

- `packages/callimachus/src/index.ts`:
  ```ts
  export { QueryService } from './tools/query-service'
  export * from './tools/types'
  export { createHttpApp } from './http/server'
  export { registerTools } from './mcp/register-tools'
  ```

### Tests

All `bun test`, behavioral, mock at boundaries.

- `__tests__/tools/query-service.test.ts` — real in-memory SQLite, seeded with 1 corpus, 2 chapters × 3 scenes = 6 chunks, 4 entities (`Eisenhorn`, `Bequin`, `Glaw`, `Pontius Glaw`), 12 edges, 9 summaries. Cover all nine tools: happy path, edge cases, `NotFound`, `ErrorResult` on invalid input and unknown corpus. `entityMeet('Eisenhorn', 'Bequin')` returns the seeded co-occurrence. `summarize` missing → `NotFound` with "run calli index" text. Shared seed fixture in `__tests__/tools/_fixtures.ts`.
- `__tests__/tools/scope-filter.test.ts` — glob matching, include/exclude logic.
- `__tests__/tools/snippet.test.ts` — match positions, no-match fallback.
- `__tests__/mcp/register-tools.test.ts` — stub `QueryService`; drive handlers directly; assert all nine tools in list; correct routing; `isError` flag on failures.
- `__tests__/mcp/stdio-integration.test.ts` — `Bun.spawn` the MCP server against a temp seeded DB; send `initialize` → `tools/list` → `tools/call corpus_list`; parse responses; kill at teardown.
- `__tests__/http/server.test.ts` — stub `QueryService`; use `app.request(...)` (Hono test helper); assert status codes per result type; `GET /health` returns 200.
- `__tests__/cli/mcp-cmd.test.ts` — spawn, send initialize frame, read response, kill; exit 0 on SIGINT.
- `__tests__/cli/serve-cmd.test.ts` — spawn with `--port=0`, wait for "listening" on stderr, fetch `/health`, assert 200, kill, assert exit 0.

### Docs

- `docs/callimachus.md` — append "Tool surface" section: nine tools (one-line each), two transports, MCP client config JSON block for Claude Desktop / Claude Code.
- `packages/callimachus/README.md` — replace "skeleton only" caveat with current status.

## Approach

1. Read prerequisite code: `src/types/*.ts`, `src/storage/schema.ts`, `src/registry/corpus-registry.ts`, `src/adapter/contract.ts`, `src/pipeline/index.ts`. Confirm `location_uri` vs `Location` object boundary.
2. Build `scope-filter.ts` and `snippet.ts` with tests first (pure functions, no DB).
3. Build `tools/types.ts` — import existing schemas, do not re-define.
4. Build `tools/query-service.ts` one method at a time (TDD). `hasFts(db)` probe for FTS5 — do not add FTS5 in this job.
5. Add `@modelcontextprotocol/sdk` and `zod-to-json-schema` to `package.json`, run `bun install`.
6. Build MCP transport: `json-schema.ts` → `register-tools.ts` → `server.ts`.
7. Build HTTP transport: `http/server.ts` → `http/serve.ts`.
8. Wire CLI: `mcp-cmd.ts`, `serve-cmd.ts`, update `cli/index.ts` and `cli/stubs.ts`.
9. Update `src/index.ts` barrel and docs.
10. `bun test` repo-wide + `bun run typecheck`. Manual smoke: `calli mcp` + `initialize` frame; `calli serve` + `curl /health`.

## Acceptance criteria

- `bun test` passes repo-wide. All new test files run and pass.
- `bun run typecheck` passes with zero errors.
- `calli mcp` → send `initialize` → valid `InitializeResult` on stdout; `tools/list` → exactly nine tools, each with non-empty `inputSchema`.
- `calli serve --port=7460` → `curl /health` → `200 {"ok":true,...}`.
- All nine tools produce identical `ToolResult<T>` payloads via MCP stdio, HTTP, and `QueryService` direct for the same inputs against the same DB.
- All nine tools return only `Success`, `NotFound`, or `ErrorResult` — no thrown exceptions, no empty arrays as "not found".
- `read(..., depth='full')` returns byte-for-byte stored content.
- `entity_meet('Eisenhorn', 'Bequin')` returns a `Location` whose URI round-trips through `formatLocation`/`parseLocation`.
- `corpus_list` returns live row counts (not corpus status flag).
- No new top-level workspace package introduced.
- PR title: `feat(callimachus): MCP tool surface (corpus_list, search, entity, read, …)`. PR body references PRD and the three prerequisite PRs.

## Out of scope

- Embeddings / vector search (`semantic` mode falls back to `hybrid` with a comment).
- FTS5 schema additions (`hasFts()` probes for it; building it belongs elsewhere).
- LLM-driven summary generation in `summarize` tool (retrieval only).
- `watch`, `inspect`, `correct`, `export` CLI commands (stay stubbed).
- Cross-corpus queries.
- Auth, rate limiting, multi-tenant.
- Web UI.
- Calli persona wiring (sibling job).

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: high
    rationale: "Nine query handlers plus two transports; row-to-Zod boundary conversions and strict ToolResult discipline throughout."
  redd:
    model: sonnet
    effort: high
    rationale: "Behavioral coverage is the contract — every tool, every result shape, stdio JSON-RPC and HTTP integration. Shared seed fixtures must be carefully managed."
  marty:
    model: sonnet
    effort: medium
    rationale: "Consolidate row-to-domain converters and shared error helpers across the nine handlers."
  perri:
    model: sonnet
    effort: high
    rationale: "Surface every future Callimachus consumer depends on; missed bugs in tool semantics propagate into all downstream agents."
```
