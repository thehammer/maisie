# Plan: CalibreEnrichmentCard → ViewCard Conversion (Read-Only Wave 1)

## Goal

Convert the **status/display portion** of `CalibreEnrichmentCard` to a ViewCard. The
write-path actions (Scan Library, Run Lookups, Review Queue with per-item approve/reject)
are deferred to Wave 5 agentic surface.

Backing endpoint `GET /api/calibre/enrichment/status` already exists. Seed a
`calibre-enrichment` ViewDef. Update coverage-matrix. Wire into AppNext.

---

## Source Facts (read from codebase)

**Component**: `packages/dashboard/src/components/CalibreEnrichmentCard.tsx` (206 lines)

**Stats shape** (`EnrichmentStats` from `@maisie/shared/src/types.ts:255`):
```typescript
interface EnrichmentStats {
  total: number;
  pending: number;
  enriched: number;
  reviewed: number;
  applied: number;
  skipped: number;
  error: number;
  gapBreakdown: {
    tags: number;
    identifiers: number;
    series: number;
    rating: number;
    description: number;
    author: number;
  };
}
```

**Backing endpoints** (all exist in `packages/agent/src/api/calibre.ts`):
- `GET /api/calibre/enrichment/status` — returns `EnrichmentStats`. Line 94.
- `GET /api/calibre/enrichment/queue?status=enriched&limit=20` — returns `{ items, total, offset, limit }` with `EnrichmentEntry[]`.
- `POST /api/calibre/enrichment/scan` — triggers library scan. **Deferred.**
- `POST /api/calibre/enrichment/lookup` — runs lookups. **Deferred.**
- `POST /api/calibre/enrichment/review/:id` — approve/reject. **Deferred.**

**`EnrichmentEntry` shape** (`@maisie/shared/src/types.ts:225`):
```typescript
interface EnrichmentEntry {
  bookId: number;
  libraryId: string | null;
  title: string | null;
  authors: string[];
  status: EnrichmentStatus;
  scanDate: string | null;
  gaps: { tags: boolean; identifiers: boolean; series: boolean; ... };
  proposedChanges: { tags?: string[]; isbn?: string; series?: string; ... } | null;
  changeSource: string | null;
  confidence: number | null;
  reviewedAt: string | null;
  appliedAt: string | null;
  errorMessage: string | null;
}
```

**Conditional render**: Card returns `null` when `!stats`. Wave 1 ViewCard shows an error
state instead — acceptable.

---

## Steps

### Step 1 — Confirm endpoint shape

Read `packages/agent/src/api/calibre.ts` lines 94–123 to confirm `GET /api/calibre/enrichment/status`
returns the flat `EnrichmentStats` object. No changes needed.

### Step 2 — Seed a `calibre-enrichment` ViewDef

In `packages/agent/src/services/view-loader.ts`, append to `BUILT_IN_VIEWS`:

```typescript
{
  name: 'calibre-enrichment',
  description: 'Calibre book metadata enrichment status — gap breakdown and queue counts',
  source: { entity: 'calibre', field: 'enrichment', endpoint: '/api/calibre/enrichment/status' },
  chain: [] as unknown[],
  component: 'json',
  componentProps: { expanded: true } as Record<string, unknown>,
},
```

**Component choice**: `json` with `expanded: true` for Wave 1. The stats object is shallow
(flat counts plus one nested `gapBreakdown` object) — readable as JSON. A derived
`calibre-enrichment-stats` component (with progress bar, stat rows, gap breakdown list)
is the richest proof point and is targeted for Wave 2.

### Step 3 — Update `coverage-matrix.ts`

The coverage matrix does not currently have an entry for `CalibreEnrichmentCard`. Add one
to `COVERAGE_MATRIX` in `packages/agent/src/coverage-matrix.ts`:

```typescript
{
  cardId: "CalibreEnrichmentCard",
  description: "Calibre book metadata enrichment status with per-item approve/reject queue",
  visual: true,
  scriptable: true,
  agentic: false,
  notes:
    "Wave 1: rendered via ViewCard (calibre-enrichment view) in AppNext. " +
    "Entity: calibre.enrichment backed by /api/calibre/enrichment/status. " +
    "Component: json with expanded:true (Wave 1 fallback). " +
    "This is the richest proof point for Phase 3P: per-item approve/reject, write path, " +
    "and conditional sections are all Wave 5 agentic surface work. " +
    "Wave 2: derive calibre-enrichment-stats component (progress bar, gap breakdown). " +
    "Wave 5: per-item review queue with approve/reject via agentic invoke tier.",
},
```

### Step 4 — Wire into `AppNext`

In `packages/dashboard/src/AppNext.tsx`, add a `MediaPage` function component (shared with
NowPlaying if that plan has been executed), or extend it. Add the calibre card:

```tsx
<ViewCard viewName="calibre-enrichment" titleOverride="Calibre Enrichment" />
```

If a `MediaPage` component exists from the now-playing conversion, add this card there.
Otherwise add it to `HomePage` or create a dedicated page. The enrichment card belongs
alongside other library management concerns — placing it on the Media page is recommended.

### Step 5 — Document the per-item action pattern

The per-item approve/reject is the key complexity deferred to Wave 5. Add a comment on
the ViewDef entry explaining what Wave 5 needs:

```typescript
// Wave 5 follow-up: expose reviewBook(bookId, "approve"|"reject") as an ai.tier:'advise'
// PluginAction with per-item invocation. The ViewDef will need a component that renders
// the EnrichmentEntry list with inline action buttons wired to the agentic invoke surface.
// Source endpoint for the queue: GET /api/calibre/enrichment/queue?status=enriched&limit=20
```

---

## Testing

1. Start agent. Confirm `GET /api/calibre/enrichment/status` returns `EnrichmentStats`
   (may return `{ error: "Calibre not configured" }` with 503 if Calibre offline — ViewCard
   shows error state, which is acceptable).
2. Navigate to `/next` → Media page → "Calibre Enrichment" card visible.
3. If Calibre is running: verify `total`, `pending`, `gapBreakdown` fields present.
4. `bun test` — no regressions.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: medium
    rationale: "Seed ViewDef, add coverage-matrix entry with Wave 5 path documented, ViewCard in AppNext."
  redd:
    model: sonnet
    effort: medium
    rationale: "Verify endpoint response shape and coverage-matrix entries are correct."
  marty:
    model: sonnet
    effort: medium
    rationale: "Standard refactor pass — ensure no stray hand-coded data fetching slipped in."
  perri:
    skip: true
    rationale: "Read-only ViewDef wiring. No new security surface."
```
