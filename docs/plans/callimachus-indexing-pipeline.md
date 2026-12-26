# Callimachus indexing pipeline — `calli index` end-to-end

## Context

Callimachus (`@maisie/callimachus`, `packages/callimachus/`) is the queryable-index system specified in `docs/callimachus-prd.md`. Two prior pieces are on `origin/main`:

- **PR #13 (`686c0d0`)** — package skeleton: domain types with Zod schemas (`Chunk`, `Entity`, `Edge`, `Summary`, `Corpus`, `Location`), SQLite schema (`corpora`, `chunks`, `entities`, `edges`, `summaries`, `corrections`, `runs`), `SourceAdapter` contract, `AdapterRegistry`, `CorpusRegistry`, `calli` CLI with `corpus` subcommands wired and `index|reindex|watch|inspect|correct|export` stubbed to exit 2.
- **Book adapter (in flight)** — `@maisie/callimachus-adapter-book` exports `createBookAdapter()` implementing `SourceAdapter` end-to-end (`discover`, `chunk` (async iterable), `extractStructure`, `extractWithLlm`, `summarize`, `resolveAliases`, `formatLocation`, `parseLocation`). Assume it is merged before this job runs; the indexing pipeline depends on it for tests but does not import it as a hard dependency — adapters reach the pipeline via `AdapterRegistry`.

This job builds the **indexing pipeline** that drives any registered `SourceAdapter` and replaces the `calli index` stub with a working implementation. PRD §3 and §5.2 are the spec: indexing is composed of independent, resumable **passes** (chunk → extractStructure → optional extractWithLlm → optional summarize), chunks are **content-addressed** so already-indexed chunks are skipped on resume, every pass writes a row into `runs`, and the default LLM is `claude-sonnet-4` via the Anthropic SDK. This is what makes `calli index <corpus_id>` work end-to-end on a real book.

The pipeline lives inside `@maisie/callimachus` (not a new package). No watcher, no MCP/agent tool surface, no `reindex --since`, no inspect/correct/export commits in this job — those are sibling follow-ons.

No Jira/GitHub ticket exists; commit/PR should reference *"indexing pipeline — Callimachus PR #13 follow-on."*

## Target

- **Repo:** `maisie` (`thehammer/maisie`)
- **Branch:** `feat/callimachus-indexing-pipeline`
- **Base:** `origin/main`

## Files to change

### New files in `packages/callimachus/`

- `packages/callimachus/src/pipeline/types.ts` — pipeline-internal types:
  - `PassName = 'chunk' | 'extract_structure' | 'extract_semantic' | 'summarize'`
  - `IndexOptions = { passes?: PassName[]; fromChunk?: string; dryRun?: boolean; corpusId: string; concurrency?: number }`
  - `PassStats = { processed: number; skipped: number; failed: number; tokens_in?: number; tokens_out?: number; cost_usd?: number; errors: { chunk_id: string; message: string }[] }`
  - `RunRecord` (mirrors `runs` schema): `{ id, corpus_id, pass, started_at, finished_at, status: 'running'|'completed'|'failed', stats: PassStats }`
  - `IndexResult = { runs: RunRecord[]; total_chunks: number; total_entities: number; cost_usd: number }`

- `packages/callimachus/src/pipeline/run-log.ts` — thin wrapper around the `runs` table: `startRun(db, { corpus_id, pass }) → RunRecord`, `finishRun(db, runId, status, stats)`, `latestRunsByPass(db, corpus_id) → Record<PassName, RunRecord | null>`. All write/read paths go through this helper — the indexer never touches `runs` directly.

- `packages/callimachus/src/pipeline/chunk-store.ts` — chunk-table helpers built on `Db` from `src/storage/db.ts`:
  - `hasChunk(db, chunk_id): boolean` — SELECT 1 by primary key
  - `upsertChunk(db, chunk: Chunk)` — INSERT OR IGNORE; the content hash is the primary key so already-indexed chunks are skipped at the SQL layer too (defence in depth)
  - `listChunksForCorpus(db, corpus_id, opts?: { afterId?: string; limit?: number }): Chunk[]`
  - `getChunk(db, chunk_id): Chunk | null`
  - All conversions between the Zod `Chunk` shape (which carries a `Location` object) and the on-disk row shape (`location_uri` + `parent_path`) live here. Use `formatLocation` / `parseLocation` from `@maisie/callimachus/types/location` for the round-trip — never roll URI strings inline.

- `packages/callimachus/src/pipeline/entity-store.ts` — entity/edge upsert helpers:
  - `upsertEntity(db, entity: Entity)` — id is sha256 of `corpus_id|kind|canonical_name`. On conflict, increment `appearance_count`, merge `aliases` (union, deduped), update `last_location_uri`, and bump `confidence` to `max(existing, incoming)`.
  - `upsertEdge(db, edge: Edge)` — id is sha256 of `corpus_id|from|to|kind|location_uri`. INSERT OR IGNORE.
  - `applyEntityMerges(db, corpus_id, merges: EntityMerge[])` — fold aliases into canonical, delete the merged source rows.

- `packages/callimachus/src/pipeline/summary-store.ts` — `upsertSummary(db, summary: Summary)`. id is sha256 of `corpus_id|target_kind|target_id|depth`. INSERT OR REPLACE so re-summarisation overwrites the prior summary; corrections are *not* stored here (corrections table is untouched in this job).

- `packages/callimachus/src/pipeline/llm/anthropic-client.ts` — concrete `LlmClient` implementation matching the existing `LlmClient` interface in `src/adapter/contract.ts`:
  ```ts
  export interface LlmClient { complete(prompt: string, opts?: { model?: string; max_tokens?: number }): Promise<string> }
  ```
  Implementation wraps `@anthropic-ai/sdk` (>= `0.30.0`). Reads `ANTHROPIC_API_KEY` from env at construction (throws a clear error if missing). Default model `claude-sonnet-4-20250514` overridable via constructor option or per-call `opts.model`. Default `max_tokens` 1500. Returns the concatenated text content from `response.content[]` blocks where `type === 'text'`. Tracks cumulative `inputTokens`, `outputTokens`, and an estimated `cost_usd` (use the published Sonnet 4 pricing constants: `$3 / 1M input`, `$15 / 1M output`; put rates in a `PRICING` const so they're easy to update). Exposes `getUsage(): { input_tokens, output_tokens, cost_usd }` and `resetUsage()`. Includes one retry on `429` / `500`-class errors with exponential backoff (300ms, 1200ms) and gives up after the second failure with an error whose message includes the chunk_id (passed via `opts` if the caller supplies it — extend the interface with an optional `chunk_id` field used purely for logging; not part of the contract).

- `packages/callimachus/src/pipeline/llm/dry-run-client.ts` — implements the same `LlmClient`. Returns canned JSON (`'{"entities":[],"summary_text":"[dry-run]"}'` for extraction-shaped prompts; `'[dry-run summary]'` otherwise). Used when `--dry-run` is passed and by tests.

- `packages/callimachus/src/pipeline/passes/chunk-pass.ts` — `runChunkPass({ db, corpus, adapter, opts })`. For each `DiscoveredSource` returned by `adapter.discover(corpus.source)`, iterates `adapter.chunk(source)` and calls `upsertChunk`. Resumability: before yielding to the upsert, check `hasChunk(db, chunk.id)` and skip if present (counts as `skipped`). Returns `PassStats`. Honours `opts.fromChunk` (skip chunks until id matches). On `opts.dryRun` it counts what *would* be inserted but does not write.

- `packages/callimachus/src/pipeline/passes/structure-pass.ts` — `runStructurePass({ db, corpus, adapter, opts })`. Iterates all chunks for the corpus (via `listChunksForCorpus`) in batches of 200, calls `adapter.extractStructure(chunk)`. The current schema does not persist structural metadata as its own table — for this job we *use* the structural result to populate `chunks.parent_path` (already on the row; backfill if missing) and to drive the summarisation fan-in order (chapter summaries depend on scene summaries). Skip chunks whose `parent_path` is already populated AND who already have child references resolvable from the database, so the pass is idempotent. Returns `PassStats`.

- `packages/callimachus/src/pipeline/passes/semantic-pass.ts` — `runSemanticPass({ db, corpus, adapter, llm, opts })`. Skipped (with `status: 'skipped'` and a logged note) if the adapter does not implement `extractWithLlm`. For each chunk:
  - Check whether the chunk already has any associated entity rows whose `last_location_uri` matches (i.e. it has been processed before). If so, skip.
  - Call `adapter.extractWithLlm!(chunk, llm)`, then upsert each returned partial entity (fill defaults: `kind` defaults to `'unknown'`, `confidence` defaults to `0.5`, `first_location` / `last_location` default to the chunk's location, `appearance_count` defaults to `1`). Also upsert any returned summary as a chunk-level `Summary` if `summary_text` is non-null.
  - If the adapter implements `resolveAliases`, run it once at the end of the pass over the corpus's full entity set and apply merges via `applyEntityMerges`.
  - On per-chunk error, log to `PassStats.errors` and continue — one bad chunk must not abort the run.

- `packages/callimachus/src/pipeline/passes/summarize-pass.ts` — `runSummarizePass({ db, corpus, adapter, llm, opts })`. Skipped if adapter has no `summarize`. Iterates chunks bottom-up (leaf chunks first — sort by `parent_path` depth desc), calls `adapter.summarize(chunk, llm, depth)` where `depth` is the chunk's `kind` (e.g. `'scene'`, `'chapter'`). Upserts the returned `Summary`. Idempotent: skip if a summary with the same `(corpus_id, target_kind='chunk', target_id, depth)` already exists.

- `packages/callimachus/src/pipeline/indexer.ts` — orchestrator. Exports `runIndex({ db, corpus, adapter, llm, opts }): Promise<IndexResult>`:
  1. Validate the corpus exists and `adapters.get(corpus.kind)` returns the adapter.
  2. Update `corpora.status` to `'indexing'` at the start; to `'ready'` on success; to `'error'` on failure (also update `corpora.last_indexed_at` to ISO `Date.now()` on success).
  3. Run any `adapter.schemaExtensions?()` migrations idempotently — apply each `Migration.sql` if `_migrations` doesn't already have that name. Use the same `_migrations` table as `runMigrations` in `src/storage/migrator.ts`.
  4. Determine which passes to run: default is `['chunk', 'extract_structure', 'extract_semantic', 'summarize']`. Honour `opts.passes` to restrict. If `extract_semantic` or `summarize` is requested but the adapter does not implement the corresponding optional method, mark the pass `skipped` in the run log and continue.
  5. For each pass, in order: call `startRun(db, …)` → invoke the pass function → call `finishRun(db, runId, 'completed' | 'failed', stats)`. On failure, set `corpora.status = 'error'` and stop subsequent passes (return the partial `IndexResult`).
  6. Per-chunk progress goes to `process.stdout` via a simple `[pass N/M] chunk K/T  ✓` style line that's TTY-aware (no fancy progress bar — keep it grep-able).

- `packages/callimachus/src/pipeline/index.ts` — barrel exporting `runIndex`, `IndexOptions`, `IndexResult`, `PassName`, `PassStats`, and the LLM client classes.

- `packages/callimachus/src/cli/index-cmd.ts` — replaces the `index` stub. Usage:
  ```
  calli index <corpus_id> [--pass=chunk,extract_structure,extract_semantic,summarize]
                         [--from-chunk=<id>] [--dry-run]
                         [--model=<anthropic-model>] [--concurrency=N]
                         [--offline]    # skip all LLM-driven passes
  ```
  - Loads `openDb()`, builds an `AdapterRegistry`, registers built-in adapters via a new helper `registerBuiltinAdapters(registry)` (see below), looks up the corpus, picks the adapter, constructs an `AnthropicLlmClient` (or `DryRunLlmClient` if `--dry-run` or `--offline`).
  - Calls `runIndex(...)` and prints a final summary: chunks indexed, entities, summaries, total `cost_usd`, per-pass duration.
  - Exit codes: `0` success, `1` argument/lookup error, `2` adapter not registered (matches the existing stub exit convention), `3` indexing failure (one or more passes ended `'failed'`).

- `packages/callimachus/src/adapter/builtin.ts` — `registerBuiltinAdapters(registry: AdapterRegistry)`. Soft-imports `@maisie/callimachus-adapter-book` via `await import(...)` inside a try/catch — if the workspace isn't built or isn't present, log a single warning and continue. This keeps `@maisie/callimachus` from having a hard runtime dep on the adapter package while still wiring it up in the CLI by default.

- Tests (all `bun test`, behavioral, mock at the `SourceAdapter` and `LlmClient` boundaries — never below):
  - `packages/callimachus/src/__tests__/pipeline/chunk-pass.test.ts` — happy path inserts chunks; second run on same fixture inserts zero new chunks (resume); `fromChunk` skips correctly; dry-run inserts nothing.
  - `packages/callimachus/src/__tests__/pipeline/semantic-pass.test.ts` — fake `LlmClient` returns canned JSON; entities upserted with merged aliases; malformed JSON from adapter surfaces as a chunk-scoped error in `PassStats.errors` without aborting the run; `resolveAliases` is called and merges applied.
  - `packages/callimachus/src/__tests__/pipeline/summarize-pass.test.ts` — produces one summary per chunk; rerun is a no-op (idempotent).
  - `packages/callimachus/src/__tests__/pipeline/run-log.test.ts` — `runs` rows transition `running → completed`; failed pass row has `status='failed'` and error count in `stats`.
  - `packages/callimachus/src/__tests__/pipeline/indexer.test.ts` — end-to-end using a tiny in-memory fake `SourceAdapter` (two chapters, four scenes) and a `DryRunLlmClient`. Asserts: row counts in `chunks`, `entities`, `summaries`; `corpora.status` flips registered→indexing→ready; `last_indexed_at` set; second invocation is a complete no-op (resume); restricting `opts.passes` to `['chunk']` produces no entities or summaries.
  - `packages/callimachus/src/__tests__/pipeline/llm-anthropic.test.ts` — guard the constructor: throws when `ANTHROPIC_API_KEY` is missing; uses `claude-sonnet-4-20250514` by default. Network is mocked via `fetch` monkeypatch. Assert one retry on 429 then giving up.
  - `packages/callimachus/src/__tests__/cli/index-cmd.test.ts` — spawns `bun ./src/cli/index.ts index <corpus_id> --dry-run` via `Bun.spawn`. Assert exit 0 on a registered dry-run; exit 1 with helpful message on unknown corpus; exit 2 when the adapter isn't registered.

### Modify existing files

- `packages/callimachus/package.json` — add `"@anthropic-ai/sdk": "^0.30.0"` to `dependencies`. (Do **not** add `@maisie/callimachus-adapter-book` — it's soft-imported.)
- `packages/callimachus/src/cli/index.ts` — replace the `index` case in the `switch` with `await indexCommand(args.slice(1))`. Leave `reindex|watch|inspect|correct|export` calling `stubCommand` as before. Update USAGE banner: drop `[not yet implemented]` from the `index` line.
- `packages/callimachus/src/index.ts` — re-export the new public surface:
  ```ts
  export { runIndex } from './pipeline/indexer'
  export type { IndexOptions, IndexResult, PassName, PassStats } from './pipeline/types'
  export { AnthropicLlmClient } from './pipeline/llm/anthropic-client'
  export { DryRunLlmClient } from './pipeline/llm/dry-run-client'
  ```
- `docs/callimachus.md` — append a "Indexing pipeline" section with new `calli index` invocation, env var, and status-table row update (`index` ❌ → ✅).
- `bun.lock` — regenerate via `bun install` after the package.json change. Commit the lockfile diff.

## Approach

1. **Lock the contract.** Read `packages/callimachus/src/adapter/contract.ts`, `src/types/{chunk,entity,edge,summary,location}.ts`, and `src/storage/schema.ts` from `origin/main`. Confirm `LlmClient` interface shape and that `Chunk.id` is the sha256 content hash.

2. **Stand up the run log + stores first.** Implement `pipeline/run-log.ts`, `pipeline/chunk-store.ts`, `pipeline/entity-store.ts`, `pipeline/summary-store.ts` and their tests before touching pass logic.

3. **Build passes bottom-up.** chunk → structure → semantic → summarize. Each is a standalone function with its own test. Always check the pass's idempotency invariant: a second run on the same DB must do zero work and report `skipped == processed_first_run`.

4. **Anthropic client.** Use `@anthropic-ai/sdk`'s `client.messages.create(...)`. Don't enable extended thinking. Track usage from `response.usage`. Mock `fetch` in tests; do not hit the network.

5. **Wire the orchestrator.** `runIndex` is a thin loop over passes: start run → invoke pass → finish run → bail on failure. Keep the function under ~100 lines.

6. **Implement the CLI.** Match the flag style used in `src/cli/corpus.ts` (manual `arg.startsWith('--foo=')` parsing). The `--offline` flag short-circuits to `DryRunLlmClient` and trims pass list to `['chunk', 'extract_structure']`.

7. **Run the full toolchain before committing.**
   ```
   bun install
   bun run --filter @maisie/callimachus lint
   bun run --filter @maisie/callimachus test
   bun run typecheck
   ```

8. **End-to-end manual sanity (document in PR body, do not script as a test).** With `ANTHROPIC_API_KEY` set and the book adapter merged:
   ```
   bun ./packages/callimachus/src/cli/index.ts corpus add book sample-book ./packages/callimachus-adapter-book/test-fixtures/sample.txt
   bun ./packages/callimachus/src/cli/index.ts index sample-book --offline
   bun ./packages/callimachus/src/cli/index.ts corpus status sample-book
   ```
   Status should report non-zero `chunk_count` and `last_run.status='completed'`. **Run this manually before opening the PR** and paste the output into the PR body.

9. **Commit & PR.**
   ```
   feat(callimachus): indexing pipeline — passes, run log, Anthropic LLM client

   Replaces the `calli index` stub with a working pipeline. Adds chunk,
   structure, semantic, and summarize passes; resumable via content-addressed
   chunk IDs; per-pass run logging; Anthropic SDK LLM client with usage/cost
   tracking; dry-run and offline modes. Follow-on to PR #13.
   ```

## Acceptance criteria

- `bun run --filter @maisie/callimachus lint` passes.
- `bun run --filter @maisie/callimachus test` passes; new tests cover chunk/semantic/summarize passes, the run log, the Anthropic client (fetch mocked), the indexer end-to-end, and the `calli index` CLI.
- `bun run typecheck` passes repo-wide.
- `calli index <id> --dry-run` runs to completion, writes zero rows, exits 0.
- `calli index <id> --offline` indexes chunks + structure only, writes rows to `chunks`, leaves `entities` and `summaries` empty, exits 0.
- `calli index <id>` invoked twice performs all work on first run and zero work on second (verified by test asserting `getUsage().input_tokens === 0` on second run).
- `runs` table records one row per pass per invocation with `status` ∈ {`completed`, `failed`, `skipped`}.
- `corpora.status` transitions `registered → indexing → ready` on success; `error` on failure; `last_indexed_at` set on success.
- Public exports (`runIndex`, `IndexOptions`, `IndexResult`, `AnthropicLlmClient`, `DryRunLlmClient`) compile cleanly.
- PR body links PR #13 and the book-adapter PR, contains the manual sanity output.

## Out of scope

- `reindex --since`, `watch`, `inspect`, `correct`, `export` — stay stubbed.
- Vector embeddings / `embed` pass.
- MCP / agent tool surface — separate plan.
- Watcher / incremental reindex.
- Corrections application.
- Cost budget enforcement (tracked but not capped).
- Code or wiki adapters.
- Snapshot/versioning of indexing runs.
- Concurrency > 1 (field plumbed but defaults to 1).

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: high
    rationale: "Multi-module pipeline touching schema, LLM client, CLI; resumability and idempotency invariants must hold."
  redd:
    model: sonnet
    effort: high
    rationale: "Tests pin the resume/idempotency contract every future pass relies on."
  marty:
    model: sonnet
    effort: medium
    rationale: "Consolidate per-pass plumbing so adding embed/watcher passes later is a single new file."
  perri:
    model: sonnet
    effort: high
    rationale: "Cost tracking, error handling on LLM failure paths, and SQL upsert correctness carry real-money or data-loss risk."
```
