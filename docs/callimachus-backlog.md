# Callimachus — Backlog & Follow-up Work

*Captured after the Xenos proof-of-concept run. These items represent known gaps, improvements, and the roadmap toward extracting Callimachus as a standalone project.*

---

## Immediate (pre-extraction cleanup)

- **Entity count discrepancy** — CLI reported 1,437 entities after indexing; raw `SELECT COUNT(*)` shows 1,642. Likely a `resolveAliases` merge/delete mismatch. Needs investigation.
- **Code fence stripping** — Fixed in adapter but not yet committed. `stripCodeFence()` helper applied to `extractWithLlm` and `summarize`. Needs PR.
- **Semantic pass progress output** — Fixed in pipeline but not yet committed. `printProgress()` fires every 25 chunks, works in both TTY and non-TTY (background/piped) modes. Needs PR.
- **Model string in adapter** — Was hardcoded as `claude-sonnet-4` (404). Fixed to use client default. Same fix needed if any other adapters hardcode model strings.

---

## Short-term

- **FTS5 for search** — `search` tool currently falls back to `LIKE`. A migration to add `chunks_fts` (FTS5 virtual table over `chunks.content`) would make structural + hybrid search meaningfully better. Low effort, high value.
- **Chunk splitting for oversized inputs** — Scenes >N words should be split at sentence boundaries, processed in halves, entities merged. The semantic pass should detect and handle this automatically rather than letting the LLM truncate.
- **Retry with backoff on code-fence failures** — Rather than failing a chunk permanently on malformed JSON, retry once with a stricter prompt (explicit "return only raw JSON, no code fences").
- **`calli inspect` and `calli correct`** — Currently stubbed (exit 2). Operator tooling for browsing entities, reviewing merges, fixing bad extractions.
- **Watcher** — `calli watch <corpus_id>` for incremental reindex on file change. Important for code adapter.
- **Summarize pass for Xenos** — Only 61 summaries were generated (chapters + corpus). Scene summaries weren't produced because they were already stored from the semantic pass `summary_text`. Confirm the pass logic is correct and all levels are covered.

---

## Medium-term (pre-code-adapter)

- **Code adapter** — `@maisie/callimachus-adapter-code`. Tree-sitter for AST-based chunking (functions, classes, modules). Parser-driven entity extraction (no LLM needed for structure). LLM only for summaries. This is the adapter where Rust starts to pay off.
- **FTS5 semantic search upgrade** — Add vector embeddings (LanceDB or `sqlite-vec`) for true semantic search. The `search` tool already has a `semantic` mode that falls back to hybrid/LIKE; wire up the real backend.
- **Corrections subsystem** — `corrections` table exists in schema but nothing reads it. Implement the overlay: user corrections (entity merges, summary edits, alias additions) should be applied on top of extracted data and survive re-indexing.
- **Cross-book entity linking** — Eisenhorn appears in Xenos, Malleus, Hereticus, The Magos. A series-level entity registry with explicit cross-corpus links. `entity_meet` across corpora.
- **Calli persona wiring** — Add `Callista` as an `AgentPersona` in `packages/agent`, pointing at the Callimachus MCP server. She should be the reference librarian: cites everything, makes nothing up.

---

## Extraction to standalone project

When Callimachus is ready to leave Maisie and become its own repo, the following decisions re-open:

- **Language: Rust vs TypeScript.** The code adapter changes the calculus — tree-sitter is Rust-native and parser throughput matters for large codebases. A Rust core with a TypeScript/Python FFI layer for LLM orchestration is worth evaluating.
- **Adapter packaging** — Currently `@maisie/callimachus-adapter-book` is a sibling workspace. As a standalone project, adapters should be installable as separate packages (`callimachus-adapter-book`, `callimachus-adapter-code`).
- **MCP binary distribution** — The `calli-mcp` binary should be distributable as a standalone executable (Bun's `bun build --compile` or a Rust binary) so users can point Claude Desktop at it without cloning the repo.
- **DB portability** — The `/tmp/callimachus-xenos.db` path is a development shortcut. A proper default location (`~/.callimachus/<corpus_id>.db` or XDG-compliant) should be established before wider distribution.
- **Multi-corpus index server** — Right now `CALLIMACHUS_DB` points at one DB file per MCP server instance. A single server managing multiple corpora (one DB with corpus-scoped tables, or a registry of DB files) is cleaner for users with multiple books/repos indexed.

---

## Known issues

| Issue | Location | Severity |
|-------|----------|----------|
| Entity count discrepancy (1,437 CLI vs 1,642 DB) | `resolveAliases` / CLI summary | Medium |
| Semantic pass silent during `hasChunk` iteration (pre-API-call phase) | `semantic-pass.ts` | Low (fixed, not committed) |
| `resolveAliases` surname clustering is very naive | `adapter.ts` | Low |
| `summarize` tool returns `NotFound` if no stored summary — no generation fallback | `query-service.ts` | Low (by design for v1) |

---

## Ideas

### Self-restart via tmux detach

Claude Code can trigger its own restart by spawning a detached tmux window (owned by the tmux server, not the current session's process tree) before exiting. The new window fires after the current session flushes to disk.

```bash
restart_claude() {
  local id="${CLAUDE_CODE_SESSION_ID}"
  tmux new-window -d "sleep 2 && claude --resume ${id} --fork-session"
  exit 0
}
```

Could be wired as:
- A shell function in `.zshrc`
- A `/restart` slash command (`~/.claude/commands/restart.md`) — lets Claude trigger its own restart
- A Mother skill — orchestrated restart with state handoff

The slash command version is most useful: it means Claude can apply config changes, install plugins, etc. and restart itself to pick them up without human intervention.
