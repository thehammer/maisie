# Scaffold Callimachus skeleton: package, core types, SQLite schema, and `calli` CLI stub

## Context

Callimachus is a new system in the Alexandria family (see `docs/callimachus-prd.md` in this repo). It is a queryable index over arbitrary corpora — books, codebases, wikis — exposed to LLMs as a structured tool surface. The PRD describes a full v1 system: corpus registry, indexing pipeline, adapters (book/code/wiki), entity/edge extraction, summaries, MCP tool surface, CLI, watcher, corrections.

That is far too large for one job. **This plan delivers only the foundational skeleton**: a new `packages/callimachus` workspace, the core domain types, the SQLite schema, the `SourceAdapter` contract interface, a corpus registry service, and a `calli` CLI binary that supports `corpus add | list | status | remove`. No indexing logic, no LLM calls, no tool surface, no adapter implementations — those are deliberate follow-on plans.

The goal: produce a stable foundation that the next several background jobs (one per adapter, one for the tool surface, one for the indexing pipeline) can layer onto without re-litigating the data model.

There is no Jira/GitHub ticket for this; the PRD itself is the spec.

## Target

- **Repo:** maisie (`/Users/hammer/Software Development/Open Source/maisie`)
- **Branch:** `feature/callimachus-skeleton`
- **Base:** `origin/main`

## Files to change

New package — create the following files:

- `packages/callimachus/package.json` — workspace package `@maisie/callimachus`, mirrors `packages/plugin-calibre/package.json` structure. Dependencies: `@maisie/shared` (workspace), `zod` (^4.3.6), `drizzle-orm` (match version used elsewhere in repo — check `packages/agent/package.json`). Bin entry: `"calli": "./src/cli/index.ts"`. Scripts: `test: "bun test"`, `lint: "tsc --noEmit"`. No `maisie` plugin key — Callimachus is **not** a Maisie plugin, it is a sibling system.
- `packages/callimachus/tsconfig.json` — copy from `packages/plugin-calibre/tsconfig.json`.
- `packages/callimachus/README.md` — one paragraph: what Callimachus is, link to `docs/callimachus-prd.md`, and a note that this is the skeleton only.
- `packages/callimachus/src/index.ts` — package entry. Re-exports the public types from `./types` and the `CorpusRegistry` class from `./registry`.

**Core domain types** — `packages/callimachus/src/types/`:

- `location.ts` — `Location` type and zod schema. Shape: `{ corpus_id: string, path: string, uri: string }`. Export `formatLocation({corpus_id, path})` returning `calli://<corpus_id>/<path>` and `parseLocation(uri)` returning the structured form. Round-trip must be exact. Reject URIs that don't start with `calli://`.
- `corpus.ts` — `Corpus` type and zod schema. Fields: `id` (string, slug), `name` (string), `kind` (string — adapter name), `source` (string — filesystem path or URL), `config` (JSON object — adapter-specific), `created_at` (Date), `last_indexed_at` (Date | null), `status` ('registered' | 'indexing' | 'ready' | 'error').
- `chunk.ts` — `Chunk` type and zod schema. Fields: `id` (string — content hash, sha256 hex), `corpus_id`, `parent_path` (string | null), `kind` (string — adapter-defined), `location` (Location), `content` (string), `byte_length` (number), `created_at` (Date). Export a helper `hashChunk(content: string): string` using `Bun.CryptoHasher`.
- `entity.ts` — `Entity` type and zod schema. Fields: `id` (string, ULID-ish — use `crypto.randomUUID()` is fine for skeleton), `corpus_id`, `canonical_name` (string), `kind` (string), `aliases` (string[]), `description` (string | null), `first_location` (Location | null), `last_location` (Location | null), `appearance_count` (number), `confidence` (number 0..1).
- `edge.ts` — `Edge` type and zod schema. Fields: `id`, `corpus_id`, `from_entity_id`, `to_entity_id`, `kind` (string), `location` (Location), `confidence` (number).
- `summary.ts` — `Summary` type and zod schema. Fields: `id`, `corpus_id`, `target_kind` ('corpus' | 'chunk' | 'entity' | 'range'), `target_id` (string), `depth` (string — adapter-defined: 'corpus' | 'chapter' | 'scene' | etc), `text` (string), `model` (string — LLM model used, nullable for offline), `generated_at` (Date).
- `scope.ts` — `Scope` type and zod schema. Fields: `position` (Location optional), `include` (string[] optional), `exclude` (string[] optional), `branch` (string optional), `tags` (string[] optional). All optional; empty scope = unrestricted.
- `result.ts` — Discriminated-union result types for tool responses. Three shapes:
  - `Success<T> = { ok: true, data: T, scope_applied: Scope, generated_at: string }`
  - `NotFound = { ok: false, kind: 'not_found', suggestions?: string[] }`
  - `ErrorResult = { ok: false, kind: 'error', code: string, message: string, retriable: boolean }`
  Export `ToolResult<T> = Success<T> | NotFound | ErrorResult`.
- `index.ts` — barrel export for the types directory.

**Adapter contract** — `packages/callimachus/src/adapter/`:

- `contract.ts` — TypeScript interface `SourceAdapter`. Mirror the shape in PRD §5.3 exactly. All methods returning promises. Methods: `kind: string` (readonly), `version: string`, `discover(source: string): Promise<DiscoveredSource[]>`, `chunk(source: DiscoveredSource): AsyncIterable<Chunk>`, `extractStructure(chunk: Chunk): Promise<ExtractedStructure>`, `extractWithLlm?(chunk: Chunk, llm: LlmClient): Promise<ExtractedSemantic>` (optional), `summarize?(chunk: Chunk, llm: LlmClient, depth: string): Promise<Summary>` (optional), `resolveAliases?(entities: Entity[]): Promise<EntityMerge[]>` (optional), `schemaExtensions?(): Migration[]` (optional), `formatLocation(chunk: Chunk): string`, `parseLocation(uri: string): { corpus_id: string; path: string }`. Define the supporting types (`DiscoveredSource`, `ExtractedStructure`, `ExtractedSemantic`, `EntityMerge`, `Migration`, `LlmClient`) as minimal placeholder interfaces with TODO comments; concrete shapes will firm up as adapters land.
- `registry.ts` — `AdapterRegistry` class. Map of `kind -> SourceAdapter`. Methods: `register(adapter)`, `get(kind): SourceAdapter | undefined`, `list(): string[]`. No adapters are registered yet — that is intentional.

**Storage layer** — `packages/callimachus/src/storage/`:

- `db.ts` — opens a `bun:sqlite` Database. Path comes from env var `CALLIMACHUS_DB` (default `./data/callimachus.db`). Creates the parent dir if missing. Exports `openDb(path?: string)` and a `Db` type alias.
- `schema.ts` — Drizzle schema definitions for tables: `corpora`, `chunks`, `entities`, `edges`, `summaries`, `corrections`, `runs`. Column shapes follow the type files above. Use Drizzle's sqlite-core. The PRD §7 says corrections persist separately — `corrections` table has `corpus_id, kind, payload (json), created_at`. `runs` is the indexing-run log: `id, corpus_id, pass, started_at, finished_at, status, stats (json)`. Indexes: `corpora.id` PK, `chunks.id` PK + index on `corpus_id`, `entities.id` PK + index on `(corpus_id, canonical_name)`, `edges` index on `(corpus_id, from_entity_id)` and `(corpus_id, to_entity_id)`.
- `migrations/0000_init.sql` — generated by `drizzle-kit` OR hand-written SQL matching the schema. Include all `CREATE TABLE`/`CREATE INDEX` statements. The DB-open path should apply migrations idempotently (`CREATE TABLE IF NOT EXISTS`).
- `migrator.ts` — runs SQL files in `migrations/` in lexicographic order on `openDb`. Tracks applied migrations in a `_migrations` table.

**Corpus registry service** — `packages/callimachus/src/registry/`:

- `corpus-registry.ts` — class `CorpusRegistry` constructed with `{ db, adapters }`. Methods:
  - `add(input: { id, name, kind, source, config? }): Promise<Corpus>` — validates kind exists in the adapter registry OR is a placeholder (since no adapters exist yet, accept any non-empty kind string but log a warning); validates `source` is a non-empty string (do **not** check filesystem existence — that's the adapter's job); persists row; returns the inserted Corpus. Throws on duplicate id.
  - `list(): Promise<Corpus[]>`
  - `get(id: string): Promise<Corpus | null>`
  - `status(id: string): Promise<{ corpus: Corpus; chunk_count: number; entity_count: number; last_run: Run | null } | null>` — joins counts from `chunks` and `entities`, plus most recent `runs` row.
  - `remove(id: string, opts?: { keep_source?: boolean }): Promise<void>` — deletes corpus rows; `keep_source` is accepted but a no-op for the skeleton (we don't own source files anyway).

**CLI** — `packages/callimachus/src/cli/`:

- `index.ts` — entry point, shebang `#!/usr/bin/env bun`. Parses `process.argv.slice(2)`. Top-level subcommands: `corpus`, `--help`, `--version`. Unknown subcommand → exit 1 with usage. No external arg-parsing library — hand-rolled to match `packages/cli/src/index.ts` style (see ANSI color helpers there; reuse the same pattern).
- `corpus.ts` — handles `calli corpus <add|list|status|remove>`. Reads env `CALLIMACHUS_DB`. Constructs a fresh `CorpusRegistry`.
  - `add <kind> <name> <source-path> [--id=<id>] [--config=<json-file>]` — derives id from name if not provided (lowercase, hyphenated). Loads config JSON if given. Calls `registry.add`.
  - `list` — prints a small table: id, name, kind, status, last_indexed.
  - `status <id>` — prints the joined status structure as human-readable text plus a `--json` flag for machine output.
  - `remove <id>` — confirms then deletes.
  All commands exit non-zero on error with a clear stderr message.
- `format.ts` — small helpers for table printing and the ANSI color object (copy from `packages/cli/src/index.ts:3-15`).

Stub the following CLI subcommands so they exist but exit with a clear "not yet implemented in skeleton — see callimachus-prd.md follow-up plans" message: `calli index`, `calli reindex`, `calli watch`, `calli inspect`, `calli correct`, `calli export`. These live in `cli/stubs.ts` and are wired in `cli/index.ts`. The stub message must reference the PRD path so the next agent knows where to look.

**Tests** — `packages/callimachus/src/__tests__/`:

Behavioral tests only, per the maisie testing standard in `CLAUDE.md`. Use `bun test`.

- `location.test.ts` — round-trip `formatLocation` ↔ `parseLocation`; rejects non-`calli://` URIs; preserves multi-segment paths.
- `corpus-registry.test.ts` — uses an in-memory sqlite DB (`:memory:`). Tests:
  - `add` persists a corpus and returns it.
  - `add` with duplicate id throws.
  - `add` with empty source throws (Zod rejection).
  - `list` returns inserted corpora in insertion order.
  - `status` returns zero counts and `last_run: null` for a fresh corpus.
  - `remove` deletes the corpus and `get` afterward returns null.
- `schema.test.ts` — opens an in-memory DB through `openDb` + `migrator`, asserts all expected tables exist via `sqlite_master`.
- `cli.test.ts` — spawns the CLI binary (`Bun.spawn`) against a tempdir-scoped DB, runs `corpus add`, `corpus list`, `corpus status`, `corpus remove`, asserts exit codes and stdout substrings.

**Documentation**:

- `docs/callimachus.md` — short doc (1–2 screens). Sections: "What's here today" (skeleton only), "Quickstart" (`bun run --filter @maisie/callimachus test`, then `bun packages/callimachus/src/cli/index.ts corpus list`), "Next" (link to PRD §5 and note that adapter implementations, indexing pipeline, and tool surface are tracked as follow-on background jobs).

**Root changes**:

- `packages/agent/tsconfig.json` and `packages/dashboard/tsconfig.json` — verify the existing `typecheck` script still works. Do not add callimachus to the root `typecheck` script in this plan — keep typecheck scoped per-package via its own `lint: tsc --noEmit` script, matching `packages/plugin-calibre`.
- No changes to `docker-compose.yml`, deploy scripts, or `packages/agent/*`. Callimachus does **not** integrate into the running agent in this plan. That is a separate follow-on plan.

## Approach

1. **Confirm baseline.** From the repo root: `bun install` succeeds, `bun test` passes on `main`, `bun run typecheck` passes. If anything is already broken, stop and report — do not paper over pre-existing failures.
2. **Create the package skeleton.** Add `packages/callimachus/package.json`, `tsconfig.json`, `README.md`, and an empty `src/index.ts`. Run `bun install` from repo root to wire the workspace. Confirm `bun run --filter @maisie/callimachus lint` runs (will pass trivially with an empty package).
3. **Land the type files.** Create everything under `src/types/` in one pass: `location.ts`, `corpus.ts`, `chunk.ts`, `entity.ts`, `edge.ts`, `summary.ts`, `scope.ts`, `result.ts`, `index.ts`. Each file has its zod schema + inferred TypeScript type. Run `bun run --filter @maisie/callimachus lint` after; fix any TS errors before moving on.
4. **Land the adapter contract.** Create `src/adapter/contract.ts` and `src/adapter/registry.ts`. The contract is a TypeScript interface only — no implementations. Document each method with a JSDoc comment summarizing the PRD §5.3 description.
5. **Land the storage layer.**
   - Write the Drizzle schema in `src/storage/schema.ts`.
   - Write `migrations/0000_init.sql` by hand to match the schema. (Do **not** introduce drizzle-kit as a build dependency in the skeleton — hand-written SQL is fine and avoids tooling sprawl.)
   - Write `src/storage/migrator.ts` and `src/storage/db.ts`. The migrator runs all `.sql` files in `migrations/` in lexicographic order, recording each in a `_migrations` table.
   - Add `schema.test.ts` and confirm it passes.
6. **Land the corpus registry.** Write `src/registry/corpus-registry.ts`. Use Drizzle for inserts/queries. Add `corpus-registry.test.ts` and confirm it passes.
7. **Land the CLI.** Write `src/cli/index.ts`, `corpus.ts`, `format.ts`, `stubs.ts`. Reuse the ANSI color pattern from `packages/cli/src/index.ts:3-15`. The binary must work via both `bun packages/callimachus/src/cli/index.ts ...` and (after `bun install`) `bunx calli ...`. Add `cli.test.ts` using `Bun.spawn` against a tempdir DB.
8. **Documentation.** Write `docs/callimachus.md`. Update `packages/callimachus/README.md` with the same content abbreviated.
9. **Final sweep.**
   - `bun install` clean from root.
   - `bun run --filter @maisie/callimachus test` passes.
   - `bun run --filter @maisie/callimachus lint` passes.
   - `bun test` from the root still passes (no regressions in other packages).
   - `bun run typecheck` from the root still passes.
   - The `calli` CLI prints sensible output for `corpus list` (empty) and `corpus add <kind> <name> <path>` against a fresh DB.

## Acceptance criteria

- `packages/callimachus` exists as a workspace package and `bun install` from the repo root resolves it.
- `bun run --filter @maisie/callimachus test` passes; the four named test files all exist and all assertions pass.
- `bun run --filter @maisie/callimachus lint` passes (no TypeScript errors).
- `bun test` and `bun run typecheck` at the repo root still pass — no regressions elsewhere.
- Running `bun packages/callimachus/src/cli/index.ts corpus add book xenos /tmp/nonexistent.epub` against a fresh tempdir DB succeeds (the skeleton does NOT validate filesystem existence — that is the adapter's job). `corpus list` then shows the added corpus; `corpus status xenos` shows zero chunks and zero entities; `corpus remove xenos` removes it.
- Stub CLI subcommands (`index`, `reindex`, `watch`, `inspect`, `correct`, `export`) exit with a clear message pointing to `docs/callimachus-prd.md` and exit code 2 (not implemented).
- `formatLocation` and `parseLocation` round-trip exactly for at least the path shapes `ch/3/sc/2`, `pkg/agent/src/api.ts#processOrder`, and `some/deeply/nested/path/with-many-segments`.
- `docs/callimachus.md` exists, references the PRD, and clearly states this is the skeleton only.
- PR title: `feat(callimachus): scaffold package, core types, SQLite schema, and CLI`. PR body summarizes what's in / what's deliberately out, and includes a "Follow-on plans needed" list (adapters, indexing pipeline, tool surface / MCP, watcher, corrections, agent persona wiring).

## Out of scope

- **No adapter implementations.** `book`, `code`, `wiki` adapters are all separate follow-on plans. Only the `SourceAdapter` interface ships here.
- **No indexing pipeline.** Do not write any code that produces chunks, entities, edges, or summaries from real sources.
- **No LLM integration.** No imports of `@anthropic-ai/sdk` or any other LLM client. The `LlmClient` type in the adapter contract is a placeholder interface only.
- **No tool surface / MCP server.** No HTTP endpoints, no MCP tools (`corpus_list`, `search`, `entity`, `read`, etc.). Those are a separate plan.
- **No Calli / Callista persona.** Do not add a new `AgentPersona` to any plugin. Do not modify `packages/agent/*` at all.
- **No watcher.** No filesystem watching code.
- **No embeddings, no vector store.** No LanceDB, no embeddings columns beyond what's in the migration (skeleton schema does not include embeddings yet — add when the tool surface lands).
- **No Drizzle Kit / migration codegen tooling added to the repo.** Hand-write the one migration SQL file.
- **No changes to deploy scripts, docker-compose, or production config.** Callimachus is not yet a running service.
- **Do not "improve" existing packages** while you're in the repo — no opportunistic refactors of `packages/cli`, `packages/agent`, `packages/shared`, etc. Scope discipline matters: this PR should be additive only.

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: high
    rationale: "New package with many small files: zod schemas, Drizzle schema, SQLite migrations, CLI plumbing. Bun/Drizzle version awareness required."
  redd:
    model: sonnet
    effort: medium
    rationale: "Tests are well-specified (location round-trip, registry CRUD, schema introspection, CLI spawn). Small surface; concrete assertions."
  marty:
    model: sonnet
    effort: low
    rationale: "downgrade: greenfield package with no existing duplication to consolidate. Light pass to dedupe ANSI helpers and confirm barrel exports; nothing structural to refactor."
  perri:
    model: sonnet
    effort: high
    rationale: "Foundation every follow-on plan builds on. Bad type shapes or schema decisions here cost dearly later. Hard look at types, schema, and adapter contract required."
```
