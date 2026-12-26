# Book adapter for Callimachus — EPUB and plain-text source ingestion

## Context

Callimachus is a new workspace package (`@maisie/callimachus`) introduced in PR #13 (merged to `origin/main` as commit `686c0d0`). It is the queryable-index system described in `docs/callimachus-prd.md` — a structured corpus index designed to be exposed to LLMs as a tool surface. The PR #13 skeleton delivers types, the SQLite schema, the `SourceAdapter` contract, the `AdapterRegistry`, the `CorpusRegistry`, and a `calli` CLI whose `corpus` subcommands work. Everything else (`index`, `watch`, `inspect`, …) is stubbed and exits with code 2.

This job adds the **first real `SourceAdapter` implementation**: the `book` adapter. It is the prerequisite for indexing *Xenos* (Eisenhorn #1) from our Calibre library, which is the v1 success-criteria book in the PRD (§9, scenarios S1–S2). The adapter must handle EPUB and plain-text sources, chunk them into chapters and scenes, and implement the full `SourceAdapter` contract end-to-end — including the optional `extractWithLlm`, `summarize`, and `resolveAliases` hooks (the LLM client itself can stay a thin interface; this job is not building the indexing pipeline that calls it).

No indexing pipeline, no LLM integration, no MCP tool surface, no watcher — those are sibling follow-on plans. The job ends when:

1. A new workspace package `@maisie/callimachus-adapter-book` exports a `BookAdapter` that implements `SourceAdapter` from `@maisie/callimachus`.
2. The adapter can `discover` + `chunk` `xenos.epub` and a plain-text equivalent into a deterministic, content-addressed tree of chapter and scene chunks.
3. All adapter methods have behavioral test coverage with `bun test`.
4. The adapter registers itself into a fresh `AdapterRegistry` via an exported `createBookAdapter()` factory.

No Jira/GitHub ticket exists yet; commit/PR should reference *"book adapter — Callimachus PR #13 follow-on."*

## Target

- **Repo:** `maisie` (`thehammer/maisie`)
- **Branch:** `feat/callimachus-book-adapter`
- **Base:** `origin/main`

## Files to change

### New package: `packages/callimachus-adapter-book/`

- `packages/callimachus-adapter-book/package.json` — workspace package, name `@maisie/callimachus-adapter-book`, version `0.1.0`, mirrors `packages/callimachus/package.json` style:
  - `"main": "src/index.ts"`
  - `dependencies`: `@maisie/callimachus: workspace:*`, `zod: ^4.3.6`, and an EPUB parser — use **`epub2`** (`^3.0.2`) which is pure JS, no native deps and works under Bun. (If `epub2` turns out to be unmaintained/broken under Bun, fall back to `epubjs` — but verify with a quick smoke test before committing.)
  - `devDependencies`: `@types/bun: latest`, `typescript: ^5.7.0`
  - Scripts: `test: bun test`, `lint: tsc --noEmit`
- `packages/callimachus-adapter-book/tsconfig.json` — copy from `packages/callimachus/tsconfig.json` verbatim
- `packages/callimachus-adapter-book/README.md` — short (≤30 lines) summary of what the adapter does, supported source kinds (`epub`, `txt`, `md`), and a quickstart that registers it and invokes `discover` + `chunk` on a sample text file
- `packages/callimachus-adapter-book/src/index.ts` — public surface. Exports:
  - `BookAdapter` class implementing `SourceAdapter`
  - `createBookAdapter()` factory returning a `BookAdapter` instance
  - Re-exports for `BookChunkKind` enum and any public option types
- `packages/callimachus-adapter-book/src/adapter.ts` — the `BookAdapter` class. Wires the discovery, chunking, structural extraction, location formatting, and prompts for LLM-driven extraction together. `kind = 'book'`, `version = '0.1.0'`.
- `packages/callimachus-adapter-book/src/discover.ts` — `discoverEpub(path)` and `discoverPlainText(path)` returning `DiscoveredSource[]`. EPUB sources are discovered as one source per spine item (chapter file inside the EPUB). Plain text / Markdown sources are discovered as one `DiscoveredSource` for the whole file. Sniff source kind by extension (`.epub` → `epub`; `.txt`/`.md` → `txt`).
- `packages/callimachus-adapter-book/src/epub.ts` — thin wrapper around the EPUB parser. Exposes `loadEpub(path)` returning a typed object with `metadata`, `spine: { id, href, order }[]`, and `getChapterText(spineId): Promise<{ title, html, plainText }>`. Strips HTML to plain text via a small `stripHtml()` helper (no need for cheerio — a regex-based stripper is acceptable for v1; document the limitation).
- `packages/callimachus-adapter-book/src/chunking.ts` — pure functions:
  - `splitIntoChapters(rawSource: DiscoveredSource, loadChapter: (id: string) => Promise<string>): AsyncIterable<RawChapter>` where `RawChapter = { title, order, text, sourceRef }`. For plain text/Markdown, splits on a heuristic — Markdown H1/H2 (`/^#{1,2}\s+/m`) and plain-text `CHAPTER N` / `Chapter N` headings (case-insensitive). Falls back to a single chapter named "Untitled" if no headings are found.
  - `splitIntoScenes(chapterText: string): SceneRaw[]` where `SceneRaw = { order, text }`. Splits scenes on **scene breaks** — blank-line clusters of 2+ consecutive empty lines, a centered `* * *` / `###` / `---` divider, or unicode `⁂` / `※`. If no scene breaks are found, the whole chapter is one scene. Min scene length: 200 chars (smaller fragments merge into the previous scene).
- `packages/callimachus-adapter-book/src/path.ts` — pure helpers:
  - `chapterPath(order: number)` → `ch/${order}`
  - `scenePath(chapterOrder: number, sceneOrder: number)` → `ch/${chapterOrder}/sc/${sceneOrder}`
  - These feed both `formatLocation` and `parseLocation` so they round-trip
- `packages/callimachus-adapter-book/src/prompts.ts` — string templates for `extractWithLlm` (entity + summary extraction prompt) and `summarize` (chunk-level summary prompt). Each is a function `(chunk, opts) => string`. Keep them small and testable.
- `packages/callimachus-adapter-book/src/__tests__/discover.test.ts` — behavioral tests using fixtures
- `packages/callimachus-adapter-book/src/__tests__/chunking.test.ts` — chapter and scene splitting on fixture plain text
- `packages/callimachus-adapter-book/src/__tests__/adapter.test.ts` — end-to-end: `discover` → `chunk` produces the expected chapter+scene tree on a tiny plain-text fixture; `formatLocation` / `parseLocation` round-trip; structural extraction returns the right parent/children; registering into `AdapterRegistry` works.
- `packages/callimachus-adapter-book/src/__tests__/epub.test.ts` — gated by the presence of `packages/callimachus-adapter-book/test-fixtures/sample.epub`. If the fixture is missing, the test calls `test.skip(...)`. Generate the fixture at test setup time (see Approach §3) so the test is reproducible.
- `packages/callimachus-adapter-book/test-fixtures/sample.txt` — small (≤200 lines) hand-written plain-text fixture with 3 chapters, scene breaks, headings, and a couple of recurring fictional character names. Used by chunking and adapter tests.
- `packages/callimachus-adapter-book/test-fixtures/README.md` — single sentence describing each fixture.

### Modify existing files

- `package.json` (repo root) — confirm `packages/*` is already in `workspaces` (it is — see `packages/callimachus`). No change needed unless the workspace glob requires `packages/callimachus-adapter-book` explicitly.
- `packages/callimachus/src/index.ts:12-13` — no change needed; `SourceAdapter` and `AdapterRegistry` are already exported.
- `docs/callimachus.md` (the quickstart doc from PR #13) — append a "Book adapter" section under "What's here today" updating the status table row for `book` adapter from ❌ to ✅, and add a quickstart snippet:
  ```ts
  import { AdapterRegistry } from '@maisie/callimachus'
  import { createBookAdapter } from '@maisie/callimachus-adapter-book'
  const registry = new AdapterRegistry()
  registry.register(createBookAdapter())
  ```

## Approach

1. **Confirm the skeleton's contract is locked in.** Read `packages/callimachus/src/adapter/contract.ts` and `packages/callimachus/src/types/{chunk,entity,location,summary}.ts` from `origin/main`. The new adapter must satisfy the `SourceAdapter` interface verbatim — including `kind`, `version`, `discover`, `chunk` (async iterable), `extractStructure`, optional `extractWithLlm`, optional `summarize`, optional `resolveAliases`, optional `schemaExtensions`, `formatLocation`, and `parseLocation`. Chunks must be content-addressed using `hashChunk()` from `@maisie/callimachus` (sha256 hex). Locations must use the existing `formatLocation()` / `parseLocation()` helpers — do not roll your own URI handler; just compose `corpus_id` + adapter path.

2. **Create the workspace package.** Add `packages/callimachus-adapter-book/` with `package.json`, `tsconfig.json`, `README.md`, and the `src/` tree above. Run `bun install` at the repo root to wire the workspace. Verify `bun run --filter @maisie/callimachus-adapter-book lint` succeeds with an empty `src/index.ts` before adding code.

3. **Build the plain-text path first** (cheaper to iterate on):
   - Implement `discoverPlainText(path)` returning one `DiscoveredSource` with `kind: 'txt'` (or `'md'` for `.md`).
   - Implement `splitIntoChapters` for plain text using the heading heuristics above. Build the regex once at module load; document the patterns it catches.
   - Implement `splitIntoScenes` with the scene-break rules. Treat HTML/whitespace carefully — collapse runs of `\r\n` to `\n` before splitting.
   - Implement `BookAdapter.chunk(source)` as an `async function*` that yields one `Chunk` per chapter and one per scene. Parent/child relationships are encoded via `parent_path` on the `Chunk` and the `chapterPath` / `scenePath` helpers. `chunk.kind = 'chapter' | 'scene'`. `chunk.byte_length = Buffer.byteLength(content, 'utf8')`. `chunk.created_at = new Date()`.
   - Implement `extractStructure(chunk)` purely from the chunk content + path — chapters return their child scenes, scenes return empty children. Metadata includes `word_count`, `title` (from heading if available), and `position_in_chapter` for scenes.
   - Implement `formatLocation(chunk)` to delegate to the package-level `formatLocation({ corpus_id, path: chunk.location.path })` — the chunk already carries a `location`, so just return `chunk.location.uri`. Implement `parseLocation(uri)` by calling the helper from `@maisie/callimachus`.

4. **Add the EPUB path.** Implement `loadEpub` and `discoverEpub`. For each spine item, return a `DiscoveredSource` with `kind: 'epub-chapter'`, `path: <epub-relative-href>`, and the spine `order` in metadata. In `BookAdapter.chunk`, when the source kind is `epub-chapter`, load the chapter's HTML via `loadEpub` (cache the parsed EPUB per `discover()` call to avoid re-parsing), strip HTML to plain text via a small `stripHtml()` helper (no need for cheerio — a regex-based stripper is acceptable for v1; document the limitation), and then run the **same** chapter→scene splitter so EPUB and plain text share scene-detection logic. The chapter chunk's `parent_path` is `null` (top-level for its source); scenes hang off `ch/<order>`. Note that one EPUB yields one source-per-spine-item, but each spine item produces ONE chapter chunk and N scene chunks, so the adapter must track `chapter.order` across the source set. Use the spine `order` field for this.

5. **Wire `extractWithLlm` and `summarize`.** Per the contract these are optional, but provide real implementations because they're needed to index Xenos:
   - `extractWithLlm(chunk, llm)` — for scene chunks only (skip chapters; their summary is derived from their scenes during indexing). Render the prompt from `prompts.ts`, call `llm.complete(prompt, { model: 'claude-sonnet-4', max_tokens: 1500 })`, parse a JSON response into `ExtractedSemantic` (`entities: Partial<Entity>[]`, `summary_text: string | null`). Reject malformed JSON with a thrown error so the indexing pipeline can retry; do not swallow it.
   - `summarize(chunk, llm, depth)` — produce a `Summary` matching `SummarySchema`. Depths supported: `'scene' | 'chapter' | 'corpus'`. Chapter summaries are produced by passing the chapter's concatenated scene summaries; document this — the actual fan-in lives in the future indexing pipeline, but the adapter must accept a chunk and produce a `Summary` whose `target_kind`, `target_id`, `depth`, `text`, `model`, and `generated_at` fields are filled correctly.
   - `resolveAliases(entities)` — implement a simple v1: case-insensitive surname-match clustering (e.g. "Gregor Eisenhorn", "Eisenhorn", "Inquisitor Eisenhorn" cluster on tokens after the last space). Return `EntityMerge[]` with `canonical` = longest alias by length. Document that a better implementation needs an LLM and lives in a follow-on.

6. **Test fixtures.**
   - Hand-write `test-fixtures/sample.txt` with three chapters (`Chapter 1: Arrival` / `Chapter 2: Inquiry` / `Chapter 3: Confrontation`), scene breaks (`* * *`), and two recurring character names ("Vance" and "Marit") used across chapters so `resolveAliases` and entity-extraction prompts have something to chew on later.
   - For the EPUB test, generate `sample.epub` programmatically at test setup time using a small Bun script `packages/callimachus-adapter-book/test-fixtures/build-sample-epub.ts`. Add `epub-gen-memory` as a `devDependency`, generate the epub from `sample.txt`'s content, and check the resulting binary into git so tests don't need to regenerate it. Generation script is run manually and committed; tests just read the file.

7. **Behavioral tests** (use `bun test`, the package convention):
   - `discover.test.ts` — `.txt`, `.md`, and `.epub` paths return correctly-shaped `DiscoveredSource[]`. Unsupported extension throws.
   - `chunking.test.ts` — `splitIntoChapters` finds three chapters in the fixture; `splitIntoScenes` finds the right scene count; tiny fragments merge into prior scene; no-heading text yields a single "Untitled" chapter.
   - `adapter.test.ts`:
     - `BookAdapter.chunk()` on the plain-text fixture yields the expected sequence of chapter+scene chunks (assert count, kinds, `parent_path` wiring, content-hash determinism — calling twice yields identical IDs).
     - `extractStructure` returns the expected parent/children for a chapter and an empty children list for a scene.
     - `formatLocation` / `parseLocation` round-trip.
     - `AdapterRegistry.register(createBookAdapter())` followed by `registry.get('book')` returns the same instance.
     - `extractWithLlm` and `summarize` accept a fake `LlmClient` returning a canned response and produce a well-shaped `ExtractedSemantic` / `Summary`.
     - `resolveAliases` clusters "Vance" + "Inquisitor Vance" correctly.
   - `epub.test.ts` — loads the committed `sample.epub`, asserts spine length, asserts that running the adapter against the EPUB yields the same chapter count as against the plain-text fixture.

8. **Run the full toolchain before committing.**
   ```
   bun install
   bun run --filter @maisie/callimachus-adapter-book lint
   bun run --filter @maisie/callimachus-adapter-book test
   bun run --filter @maisie/callimachus test     # ensure no regression in the core package
   ```

9. **Update `docs/callimachus.md`** with the book-adapter status row change and quickstart snippet described above.

10. **Commit and open PR.** Single commit message:
    ```
    feat(callimachus): book adapter — EPUB + plain-text source ingestion

    First real SourceAdapter for @maisie/callimachus. Chunks books into
    chapter + scene tree, content-addressed via sha256. Includes EPUB
    spine handling, plain-text and Markdown heading detection, scene-break
    splitting, structural extraction, LLM-driven entity/summary prompts,
    and a simple surname-clustering alias resolver. Follow-on to PR #13.
    ```
    PR title: `feat(callimachus): book adapter — EPUB + plain-text ingestion`. PR body references PR #13 ("Follow-on to #13") and lists the success criteria below as a checklist.

## Acceptance criteria

- `bun run --filter @maisie/callimachus-adapter-book lint` passes (no `tsc --noEmit` errors).
- `bun run --filter @maisie/callimachus-adapter-book test` runs and all tests pass.
- `bun run --filter @maisie/callimachus test` still passes (no regression in PR #13's tests).
- `packages/callimachus-adapter-book/` is a registered workspace and shows up in `bun pm ls --filter @maisie/callimachus-adapter-book`.
- `createBookAdapter()` returns a value that satisfies `SourceAdapter` (TypeScript compile + a registry round-trip test asserts this).
- The plain-text fixture, when fed through `discover` → `chunk`, produces a deterministic sequence of chapter and scene chunks whose IDs are stable across runs (two test invocations produce identical IDs).
- The EPUB fixture, when fed through `discover` → `chunk`, produces the same chapter count as the plain-text fixture.
- Calling `formatLocation` then `parseLocation` on any produced chunk's URI round-trips to the original `{ corpus_id, path }`.
- `docs/callimachus.md` reflects that the book adapter is now ✅.
- PR opened against `origin/main`, body links PR #13 and contains the test/typecheck output.

## Out of scope

- The indexing pipeline that drives the adapter (Pass 1 / Pass 2 orchestration, run logging, resumability). That is a separate plan.
- Real LLM client implementation. Use a thin `LlmClient` interface (already declared in `packages/callimachus/src/adapter/contract.ts`); tests inject a fake.
- The `code` and `wiki` adapters.
- MCP tool surface, `search` / `entity` / `read` tools.
- The watcher subsystem.
- Wiring the adapter into `packages/agent` or any persona.
- Hooking up Calibre via `docker exec calibredb` — this adapter works against on-disk files. Getting `xenos.epub` out of Calibre and onto a local path is the operator's job (one-off command). Do **not** add a Calibre dependency to the adapter package.
- Vector embeddings / semantic search.
- PDF support (mentioned in the PRD but explicitly deferred to a later plan — EPUB + plain text is enough for Xenos and to prove the contract).
- Cross-corpus identity resolution.

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: high
    rationale: "New workspace package, async generators, EPUB parsing, must conform exactly to PR #13's contract — correctness matters."
  redd:
    model: sonnet
    effort: high
    rationale: "First real adapter; tests define the chunking contract every future adapter compares against."
  marty:
    model: sonnet
    effort: medium
    rationale: "Consolidate chunking helpers and prompt templates; ensure no duplication with @maisie/callimachus types."
  perri:
    model: sonnet
    effort: high
    rationale: "Adapter contract must round-trip with the skeleton. Bugs here propagate into every downstream adapter and the indexing pipeline."
```
