# Plan: YouTubeCleanupCard → ViewCard Conversion (Read-Only Wave 1)

## Goal

Convert the **status/display portion** of `YouTubeCleanupCard` to a ViewCard. The write-path
"Run Now" button is deferred to Wave 5 (agentic surface). Seed a `youtube-cleanup` ViewDef
pointing at the existing `/api/youtube/cleanup/status` endpoint. Update coverage-matrix.
Wire `<ViewCard viewName="youtube-cleanup" />` into AppNext.

---

## Source Facts (read from codebase)

**Component**: `packages/dashboard/src/components/YouTubeCleanupCard.tsx` (181 lines)

**Status interface** (defined inline in the component):
```typescript
interface YouTubeCleanupStatus {
  running: boolean;
  lastRun: string | null;
  lastResult: string | null;
  likesRemaining: number;
  subsRemaining: number;
  likesRemovedTotal: number;
  subsRemovedTotal: number;
  quotaExhausted: boolean;
  nextScheduledRun: string | null;
}
```

**Backing endpoints**:
- `GET /api/youtube/cleanup/status` — defined in
  `packages/agent/src/api/google.ts:287`. Returns `YouTubeCleanupStatus`.
- `POST /api/youtube/cleanup/run` — defined in `google.ts:291`. **Deferred.**

**Conditional render**: The legacy card returns `null` when
`totalRemaining === 0 && totalRemoved === 0 && !status.lastRun`. Wave 1 ViewCard does not
replicate this — the `json` component renders all data. Document this delta.

**Write path**: The "Run Now" button calls `POST /api/youtube/cleanup/run`. This is deferred
to Wave 5 as an agentic action (`ai.tier: 'act'`). Do **not** include it in the ViewDef.

---

## Steps

### Step 1 — Confirm the endpoint shape

Read `packages/agent/src/api/google.ts` lines 285–300 to confirm `GET /api/youtube/cleanup/status`
returns a flat object matching `YouTubeCleanupStatus`. No changes to the endpoint needed.

### Step 2 — Seed a `youtube-cleanup` ViewDef

In `packages/agent/src/services/view-loader.ts`, append to `BUILT_IN_VIEWS`:

```typescript
{
  name: 'youtube-cleanup',
  description: 'YouTube cleanup status — likes and subs remaining, progress',
  source: { entity: 'youtube', field: 'cleanup', endpoint: '/api/youtube/cleanup/status' },
  chain: [] as unknown[],
  component: 'json',
  componentProps: { expanded: true } as Record<string, unknown>,
},
```

**Component choice**: `json` with `expanded: true` so the flat status object is readable
at a glance in Wave 1. A proper `youtube-cleanup-status` derived component (with progress
bar, badge, stat rows) is a Wave 2 task.

### Step 3 — Update `coverage-matrix.ts`

Add a new entry for `YouTubeCleanupCard`. The coverage matrix currently does not have an
entry for it — add one at the end of `COVERAGE_MATRIX`:

```typescript
{
  cardId: "YouTubeCleanupCard",
  description: "YouTube cleanup status — likes/subs remaining, quota, last run",
  visual: true,
  scriptable: true,
  agentic: false,
  notes:
    "Wave 1: rendered via ViewCard (youtube-cleanup view) in AppNext home page. " +
    "Entity: youtube.cleanup backed by /api/youtube/cleanup/status. " +
    "Component: json with expanded:true (Wave 1 fallback). " +
    "Write path (Run Now → POST /api/youtube/cleanup/run) deferred to Wave 5 agentic surface. " +
    "Conditional hide when nothing to do is not replicated in Wave 1.",
},
```

### Step 4 — Wire into `AppNext`

In `packages/dashboard/src/AppNext.tsx`, add to `HomePage`:

```tsx
<ViewCard viewName="youtube-cleanup" titleOverride="YouTube Cleanup" />
```

Place it after the `services-status` ViewCard, before any other cards.

### Step 5 — Document the write-path follow-up

The write-path deferred work to document in a code comment on the ViewDef entry in
`view-loader.ts`:
```typescript
// Wave 5 follow-up: expose runCleanup as an ai.tier:'act' PluginAction so the
// agent persona can trigger it. The ViewCard component will surface a button
// via the agentic invoke pattern once that tier is implemented.
```

---

## Testing

1. Start agent. Confirm `GET /api/youtube/cleanup/status` responds (may return 503 if Google
   not configured — that is acceptable; ViewCard shows an error state).
2. Navigate to `/next` → Home → "YouTube Cleanup" card visible with JSON data.
3. `bun test` — no regressions.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: medium
    rationale: "Seed one ViewDef, add coverage-matrix entry, add ViewCard in AppNext. No new endpoints."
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
