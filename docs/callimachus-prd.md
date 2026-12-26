# Product Requirements: Callimachus

*A queryable index over arbitrary corpora — books, codebases, wikis — exposed to LLMs as a structured tool surface. Part of the Alexandria family.*

---

## 1. Overview

### Problem

LLMs are powerful at reasoning over text but constrained by context windows. A single novel or a moderately-sized codebase exceeds practical context limits. Existing solutions fall into two camps:

- **Pure RAG** (vector search over chunks) — good at semantic retrieval, blind to structure. Can't answer "the first chapter where X meets Y" or "all callers of `auth()`."
- **Domain-specific tooling** (LSPs, ctags, literary databases) — structured but rigid, single-corpus, not designed for LLM consumption.

There is no general-purpose system for "give an LLM structured, composable, citation-backed access to a body of text it can't fit in context."

### Vision

A standalone server that ingests any corpus, builds a multi-level index over its structure (entities, relationships, summaries at varying granularity), and exposes a uniform tool surface to LLMs. The same agent, with the same query patterns, can interrogate a novel or a million-line monorepo. Indexes are durable, incremental, citable, and tunable.

### Goals

- **Uniform tool surface across corpus types.** An LLM should not need to know "this is a book" vs "this is code" to use it.
- **Pointer-first, content-on-demand.** Tools return structured references by default; raw content is fetched explicitly.
- **Citation-grounded answers.** Every result the LLM produces traces back to specific corpus locations.
- **Composable.** Tools are narrow and chainable. A complex question becomes a sequence of small, predictable queries.
- **Resumable & incremental.** Indexing is restartable; updates are diff-based, not full rebuilds.
- **Pluggable.** New corpus types are added by implementing a clear adapter contract.

### Non-goals (for v1)

- A chat UI or end-user product. Callimachus is infrastructure.
- Cross-corpus queries (asking one question that spans a book *and* a codebase).
- Multi-tenant SaaS (auth, billing, isolation). Callimachus runs locally or per-deployment.
- Real-time collaborative editing of indexes.

---

## 2. The Alexandria Family

Callimachus belongs to a naming scheme rooted in the Library of Alexandria. Each name carries its historical role into its software role.

### The system

- **Callimachus** — the system itself. Named for the scholar at the Library of Alexandria who built the *Pinakes*, the first structured catalog of a library's holdings. His task was making the contents of a library findable. That is literally the task of this system.
- **Calli** (formal: **Callista**) — the agent persona packaged with Callimachus. Same Greek root as Callimachus (*kallos*, "beauty"). Calli is the reference librarian: she uses Callimachus tools to answer specific questions, with citations, against any indexed corpus.

The command-line binary is `calli`. The location URI scheme is `calli://`. The system as a whole is Callimachus.

### Place in the household

The maisie household — Maisie, Natalie, Channing, Alexandria — gains a fifth: Callista. The division of labor between Alexandria and Calli mirrors a real library's:

| Persona | Role | Domain |
|---------|------|--------|
| **Alexandria** | Head librarian | Collection — what books exist, metadata, classification, curation |
| **Calli (Callista)** | Reference librarian | Content — what's *inside* the books (and codebases, wikis); finds passages; answers with citations |

They partner: Alexandria knows you have *Xenos*; Calli knows the scene where Eisenhorn meets Bequin.

### Calli's discipline

Calli is the persona that enforces the citation discipline of the system. She doesn't recall — she looks things up. Every claim she makes points back to a location. "I don't know" and "the index doesn't show that" are first-class answers, not failures. She is the antidote to LLM confabulation, built into the household by design.

### Reserved names

Names available if the system grows components that warrant them:

- **Pharos** — the Lighthouse of Alexandria. Reserved for a future user-facing search or beacon surface.
- **Pinakes** — Callimachus's actual catalog ("tables" in Greek). Reserved if the stored index data is ever exposed as a first-class noun (CLI subcommand, export format, etc.).
- **Mouseion** — the research institution that contained the Library. Reserved for a broader research/agent surface should one emerge.

---

## 3. Concepts & Vocabulary

| Term | Meaning |
|------|---------|
| **Corpus** | A registered body of text Callimachus indexes (one book, one repo, one wiki). |
| **Source** | The raw input — a file, a directory, a URL. A corpus has one or more sources. |
| **Adapter** | Per-corpus-type logic for chunking, parsing, extracting. (`book`, `code`, `wiki`, etc.) |
| **Chunk** | The atomic unit of the index — a scene, a function, a wiki section. Content-addressed. |
| **Entity** | A first-class named thing — a character, a function, a class, a location, a concept. |
| **Edge** | A typed relationship between entities — `calls`, `extends`, `meets`, `located-in`. |
| **Location** | A canonical pointer into a corpus, citeable and reproducible. |
| **Summary** | Generated prose describing a chunk, entity, chapter, or whole corpus. Multi-level. |
| **Scope** | A constraint on what the index will return — reading position, branch, file glob, etc. |
| **Pass** | An indexing stage (chunking, extraction, summarization, embedding). Each is independent and resumable. |

---

## 4. Personas & Scenarios

### Personas

- **The Agent (LLM).** Primary consumer. Calls tools, composes results, produces cited answers. Cares about: structured returns, low token cost, deterministic pointers.
- **The Operator.** Registers corpora, kicks off indexing, inspects state, tunes results when extraction is wrong. Cares about: visibility, cost control, correctness levers.
- **The End User (human).** Talks to an LLM that's wired to Callimachus. Doesn't interact with Callimachus directly. Cares about: accuracy, citation traceability, freshness.

### Scenarios

**S1 — "How does Eisenhorn meet Bequin?"**
Agent calls `entity_meet(corpus, "Eisenhorn", "Bequin")` → gets a location. Calls `read(corpus, location)` → gets the scene text. Answers with citation.

**S2 — "Recap the chapter I just finished."**
Agent calls `read(corpus, chapter=12, depth=summary)`. Returns ready prose. One call.

**S3 — "What does `processOrder` do, and what calls it?"**
Agent calls `entity(repo, "processOrder")` → definition + summary. Calls `entity_edges(repo, "processOrder", direction=inbound, kind=calls)` → list of callers with locations. Answers.

**S4 — "What changed about authentication between v1.2 and v1.3?"**
Agent calls `entity(repo, "auth*", scope={branch: "v1.2"})` then again for v1.3. Diffs the structured returns. Answers with both versions cited.

**S5 — Operator notices entities being mis-merged.**
Operator runs `calli inspect entity-merges corpus=xenos`. Sees that "Glaw" and "Pontius Glaw" merged but should have stayed separate. Issues `calli correct unmerge corpus=xenos entity=glaw split-by=scene`. Callimachus re-runs the resolution pass with that constraint.

**S6 — Codebase changes.**
Developer saves a file. Callimachus's filesystem watcher detects the change, re-indexes only the affected chunks and their incoming references. Within seconds, queries return updated results.

---

## 5. Interfaces

### 5.1 Agent Interface — the LLM tool surface

This is the most important interface. The shape and discipline here determines whether the system is usable.

**Design principles:**
- Every tool returns **structured data**, never prose unless explicitly requested.
- Every result includes a **location** (citeable pointer) and a **freshness timestamp**.
- Tools are **narrow** — one verb each.
- Default behavior is **cheap** (pointers, summaries); expensive operations (full text, deep traversal) are opt-in via parameters.
- "Not found" is **explicit**, with suggestions when possible.
- Every read tool accepts a **scope** parameter that constrains results.

#### Tool list

```
corpus_list()
  → [{corpus_id, name, kind, last_indexed, chunk_count, entity_count}]

corpus_overview(corpus_id)
  → {title, kind, structure_summary, top_entities[], top_level_summary, last_indexed}
  ~300 tokens. Always the cheap orienting call.

search(corpus_id, query, mode, scope?, limit?)
  → {results: [{location, snippet, relevance, kind}], total, returned}
  Modes: semantic | structural | hybrid (default).

entity(corpus_id, name_or_id)
  → {entity_id, canonical_name, kind, aliases[], description,
     first_location, last_location, appearance_count}
  | {found: false, suggestions: [name, ...]}

entity_edges(corpus_id, entity_id, direction, kind?, scope?, limit?)
  → {edges: [{from, to, kind, location, confidence}], total, returned}
  Direction: inbound | outbound | both.

entity_meet(corpus_id, entity_a, entity_b, scope?)
  → {first_co_occurrence: location, all: [location], count}
  | {found: false}

read(corpus_id, location, depth)
  → {location, summary?, content?, entities_present[], child_locations[]}
  Depth: summary | scenes | full. Cost scales with depth.

summarize(corpus_id, target, depth?)
  → {summary, level, generated_at}
  Target can be: corpus, entity_id, location, location_range.

related(corpus_id, location, kinds?, limit?)
  → {related: [{location, relationship, score}]}
  "What else is like this / connected to this."
```

#### Cross-cutting properties of every tool response

- **`location`** — a stable URI: `calli://<corpus_id>/<adapter-defined-path>`. Examples:
  `calli://xenos/ch/3/sc/2`, `calli://maisie/pkg/agent/src/api.ts#processOrder`.
- **`generated_at` / `indexed_at`** — staleness signal.
- **`confidence`** — when the value came from extraction (LLM or parser), an indication of how sure we are.
- **`scope_applied`** — what filters were active when this result was produced (so the LLM knows it was bounded).

#### Scope parameter

A unified shape, interpreted per-adapter:

```
scope: {
  position?: location,        // "treat the corpus as if it ends here"
  include?: [glob | regex],   // include only these paths/chapters
  exclude?: [glob | regex],   // exclude these
  branch?: string,            // for git-backed corpora
  tags?: [string]             // adapter-defined tags
}
```

For books: `position` enforces spoiler bounds. For code: `branch`, `include`, `exclude` filter to relevant scope (e.g., exclude tests, include only one package).

#### Error handling

All tools return one of three shapes:
- Success with data
- Explicit "not found" with `suggestions`
- Error with `code`, `message`, and `retriable: bool`

No exceptions, no empty arrays interpreted as success, no silent failures.

---

### 5.2 Operator Interface — managing corpora

A CLI is the minimum. A small web UI is desirable but not required for v1.

#### CLI commands

```
calli corpus add <kind> <name> <source-path> [--config=...]
  Register a new corpus. Validates the adapter exists, the source is reachable.

calli corpus list
  Show all registered corpora with status.

calli corpus status <corpus_id>
  Detailed: chunks indexed, entities found, last pass run, errors, est. cost.

calli index <corpus_id> [--pass=chunk|extract|summarize|embed|all]
                       [--from-chunk=N] [--dry-run]
  Trigger indexing. Default: all passes, resume from last checkpoint.

calli reindex <corpus_id> --since=<commit|date>
  Incremental rebuild over changed content.

calli watch <corpus_id>
  Start filesystem watcher for incremental updates.

calli inspect entities <corpus_id> [--filter=...]
  Browse the entity registry. Lists aliases, mention counts, sample locations.

calli inspect chunk <location>
  Show a chunk: raw text, extracted entities, summary, edges.

calli correct <corpus_id> <subcommand>
  - merge <entity_a> <entity_b>     — declare these are the same
  - unmerge <entity_id> --split-by= — undo a merge
  - rename <entity_id> <new_name>
  - edit-summary <location> <text>  — manual override
  Corrections persist; re-indexing respects them.

calli export <corpus_id> [--format=jsonl|scip]
  Dump the index for backup or interop.

calli remove <corpus_id> [--keep-source]
  Tear down a corpus.
```

#### Configuration

Per-corpus config file (TOML/YAML) at registration time:

```yaml
corpus: xenos
adapter: book
source: /path/to/xenos.epub
extraction:
  llm_model: claude-sonnet-4
  budget_per_pass: $5
  retry_on_low_confidence: true
embedding:
  enabled: false           # opt-in, off by default for books
  model: voyage-3
indexing:
  chapter_detection: auto  # or regex pattern
  entity_min_mentions: 2   # exclude singletons
```

#### Observability

Every indexing run produces:
- A run log with per-chunk status (success / retry / error)
- Cost report (tokens consumed, dollars spent)
- A diff against the previous run (entities added/removed, edges changed)

The operator can answer "what did the last index actually do?" without reading code.

---

### 5.3 Adapter Interface — extension point

A `SourceAdapter` is the contract for adding a new corpus type. The shape is intentionally narrow.

```
SourceAdapter {
  // Identity
  kind: string                    // "book", "code", "wiki", ...
  version: string

  // Discovery
  discover(source) → [Source]     // expand a path/URL into concrete inputs

  // Chunking
  chunk(source) → [Chunk]
  //   Chunk = { id (content hash), content, parent_path, kind, location }

  // Structural extraction (parser-driven, cheap)
  extract_structure(chunk) → ExtractedStructure
  //   { entities: [...], edges: [...], child_chunks: [...] }
  //   May be empty if adapter prefers LLM-only extraction.

  // Optional LLM-driven extraction
  extract_with_llm(chunk, llm) → ExtractedSemantic
  //   { entities: [...], edges: [...], events: [...] }

  // Summarization
  summarize(chunk, llm, depth) → Summary

  // Resolution hints
  resolve_aliases(entities) → [EntityMerge]
  //   How to merge "Eisenhorn" / "Gregor" / "the Inquisitor".

  // Per-source schema additions
  schema_extensions() → [Migration]
  //   Source-specific columns (e.g., code adapter wants `language`, `loc`).

  // Optional: location URI scheme
  format_location(chunk) → string  // canonical URI fragment
  parse_location(string) → ChunkRef
}
```

**Required adapters for v1:**
- `book` — EPUB / Markdown / plain text. LLM-driven structure extraction.
- `code` — filesystem + tree-sitter. Parser-driven structure; LLM only for summaries.
- `wiki` — Markdown trees. Mostly structural; LLM for cross-page entity resolution.

**Adapters can declare cost profiles** — code is cheap (no LLM for extraction), books are expensive (LLM for everything). Operators see this in cost reports.

---

## 6. Quality Attributes

| Attribute | Target |
|-----------|--------|
| **Tool latency (cached path)** | < 200ms for any structured query against an indexed corpus. |
| **Tool latency (with summary)** | < 1s. |
| **Tool latency (`read` full content)** | < 2s, bounded by source I/O. |
| **Indexing throughput (code)** | > 10k LOC / minute including parser passes. LLM summarization optional. |
| **Indexing throughput (book)** | One typical 100k-word novel < 15 min at standard LLM rates. |
| **Re-index latency (code, single file)** | < 5s from save to query-visible. |
| **Index resumability** | Any pass interrupted at any point resumes from the last completed chunk. Zero re-work on resume. |
| **Index footprint** | < 5× source size for code; < 3× for books. |
| **Cost per book indexed** | < $2 in LLM spend at default config. |
| **Cost per query** | $0 if cached; minimal LLM cost only when generating fresh summaries. |
| **Citation accuracy** | 100%. Every cited location must resolve to the exact content at that location. |
| **Determinism** | Same query on same index → same structured result. Summaries may vary; pointers must not. |

---

## 7. Cross-Cutting Behaviors

### Citations
Every claim an agent makes using Callimachus data should be traceable. Tool responses always carry locations. The agent is expected (and instructed) to surface citations in user-facing answers.

### Scope masks
A single, uniform `scope` parameter on every read/search tool. Interpreted per-adapter. Critical for spoiler control (books) and noise reduction (code).

### Confidence
Extracted facts carry confidence scores. Tools can be queried with `min_confidence` to filter. Low-confidence facts surface in operator inspection for review.

### Versioning
- **Corpus versions.** Each indexing run produces a snapshot. Old snapshots are retained briefly (configurable) for rollback / diffing.
- **For git-backed corpora**, snapshots align with commits/branches when possible.
- **Tool responses include the snapshot ID** they were computed against.

### Privacy & residency
- Callimachus never sends source content to an LLM except for the configured indexing passes.
- LLM provider is configurable; local models are a first-class option.
- Source content stays on the filesystem; the index database stays local by default.
- An "offline mode" indexes without any LLM calls — produces structure + entity graph but no prose summaries. Useful for sensitive codebases.

### Corrections persist
Operator corrections (entity merges, summary edits, alias additions) are stored separately from extracted data and applied as overlays. Re-indexing never clobbers human input.

### Observability is built-in
Every indexing pass logs structured events. Every tool call is logged with latency and cost. An operator can answer "what did Callimachus do today, and what did it cost?" from logs alone.

---

## 8. Out of scope for v1

- Cross-corpus queries.
- Real-time multi-user editing of indexes.
- A hosted/SaaS offering.
- A chat UI on top of Callimachus (consumers like Maisie or Claude Desktop provide that).
- Fine-grained access control / per-user scopes.
- Encrypted-at-rest indexes (operator responsibility for now).
- Cross-language code semantic linking (e.g., resolving an FFI boundary into the same entity).

---

## 9. Open Questions

1. **Single binary vs. service.** Should Callimachus be embedded (a library that hosts MCP from within Maisie) or a standalone process? Standalone is more flexible; embedded is simpler. Probably standalone, but worth deciding.
2. **Location URI scheme.** `calli://corpus/...`? Plain JSON `{corpus, path}` objects? URIs are nicer for humans, objects nicer for tools.
3. **How exposed should embeddings be?** Should there be an explicit `vector_search` tool, or is embedding strictly an implementation detail behind `search`? Leaning toward the latter.
4. **Cross-corpus identity.** If two corpora reference the same entity (e.g., Eisenhorn appears in *Xenos* and *Malleus*), should the entity registry merge them, link them, or keep them separate? Probably separate-by-default with explicit linking — but the model matters.
5. **How aggressively should the agent's tool-use shape leak into the design?** Tools could be optimized for "minimal calls to answer" vs "atomic primitives." Currently leaning atomic; might benefit from a few higher-level convenience tools.
6. **Cost transparency to the agent.** Should the agent see "this call will spend $0.02 in LLM cost" so it can budget? Or is cost the operator's concern? Possibly both, via a `--cost-aware` agent mode.
7. **Re-extraction triggers.** When the extraction model improves, the operator may want to re-run extraction without redoing summaries. How does Callimachus know "this entity was extracted by an old model and should be redone"? Probably: pass version metadata, surface in inspect, manual trigger.

---

## Appendix: Technology suggestions (advisory, deferred to design phase)

These are **non-binding suggestions** for the design phase to evaluate. Listed only because the right interface assumes certain capabilities exist.

- **Core language: Rust** for performance and parser ecosystem; **Python** acceptable for faster iteration.
- **Parsing: tree-sitter** (canonical for code; usable for structured prose with custom grammars).
- **Vector store: LanceDB** (embedded, columnar, multi-language bindings) — only used if embeddings are enabled.
- **Structured index: SQLite** with FTS5 for keyword search. Recursive CTEs for shallow graph queries.
- **Graph DB (future):** KuzuDB if recursive entity traversal becomes a bottleneck.
- **Integration: MCP** (Model Context Protocol) as the primary LLM-facing surface; minimal HTTP for non-MCP clients.
- **LLM client: model-agnostic.** No vendor lock-in.
- **Filesystem watching:** `notify` (Rust) or `watchdog` (Python).
- **Code intel interop:** consider emitting **scip** format for use by other tools.

---

## Success Criteria

Callimachus v1 ships when:

1. An LLM can answer the **S1–S4 scenarios** end-to-end against a real book and a real codebase, with cited locations.
2. An operator can register, index, inspect, and correct a corpus from the CLI without reading source code.
3. Indexing the maisie monorepo and *Xenos* both complete within their target budgets (time and cost).
4. A new adapter (e.g., for Slack exports) can be added in under 500 lines of code, end-to-end.
5. The interfaces above are stable enough that v2 features (cross-corpus, embeddings-first search, etc.) are pure additions, not breaking changes.
