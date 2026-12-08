# Plan: NightlyCard → ViewCard Conversion (Partial)

## Goal

Partially convert `NightlyCard`:
- **Convert**: The read/status display portion to a `nightly-status` ViewDef + ViewCard.
- **Keep**: The `NightlyCard.tsx` component itself (do not delete it). It remains in the
  legacy dashboard with its start/stop buttons.
- **Exception**: The CSS animation ticker (running state progress bar animation) is formally
  excepted as `"animation-loop"` in coverage-matrix.

---

## Source Facts (read from codebase)

**Component**: `packages/dashboard/src/components/NightlyCard.tsx` (217 lines)

**Status shape** (`NightlyStatus` from `@maisie/shared/src/types.ts:379`):
```typescript
interface NightlyStatus {
  running: boolean;
  currentRun: NightlyRun | null;
  currentFile: string | null;
  totalFiles: number;
  processedFiles: number;
  windowStart: number;
  windowEnd: number;
  inWindow: boolean;
  recentRuns: NightlyRun[];
}

interface NightlyRun {
  id: number;
  startedAt: string;
  stoppedAt: string | null;
  status: "running" | "completed" | "stopped" | "error";
  moviesScanned: number;
  tvScanned: number;
  filesCleaned: number;
  filesSkipped: number;
  filesErrored: number;
  spaceRecoveredBytes: number;
}
```

**Backing endpoints** (all exist in `packages/agent/src/api/maintenance.ts`):
- `GET /api/maintenance/nightly/status` — calls `getNightlyStatus()`. Line 8.
- `POST /api/maintenance/nightly/start` — calls `nightlyStart()`. Line 12. **Kept legacy.**
- `POST /api/maintenance/nightly/stop` — calls `nightlyStop()`. Line 25. **Kept legacy.**

**Animation exception**: The card renders a `<div className="progress-fill green">` with
a CSS animation class when `status.running === true`. This is an imperative rendering
pattern that drives a CSS keyframe loop off live `processedFiles/totalFiles` state. It
cannot be expressed in the component DSL and is formally excepted.

**Write actions** (kept in legacy `NightlyCard.tsx`):
- "Run Now" button → `POST /api/maintenance/nightly/start`
- "Stop" button → `POST /api/maintenance/nightly/stop`

These buttons rely on local React state (`actionPending`, `lastAction`) and a `useApi`
refresh hook — patterns that have no ViewCard analog yet.

---

## Steps

### Step 1 — Confirm the endpoint shape

Read `packages/agent/src/api/maintenance.ts` lines 8–11 to confirm
`GET /api/maintenance/nightly/status` calls `getNightlyStatus()` and returns the
`NightlyStatus` shape. No changes needed to the endpoint.

### Step 2 — Seed a `nightly-status` ViewDef

In `packages/agent/src/services/view-loader.ts`, append to `BUILT_IN_VIEWS`:

```typescript
{
  name: 'nightly-status',
  description: 'Nightly maintenance run status — task list, timing, recent runs',
  source: { entity: 'maintenance', field: 'nightly', endpoint: '/api/maintenance/nightly/status' },
  chain: [] as unknown[],
  component: 'json',
  componentProps: { expanded: true } as Record<string, unknown>,
},
```

**Component choice**: `json` with `expanded: true` for Wave 1. The `NightlyStatus` object
contains nested `currentRun` and `recentRuns[]` — expanded JSON is readable. A derived
`nightly-status-display` component (with conditional badge, progress bar without animation,
stat rows, recent run list) is Wave 2.

### Step 3 — Update `coverage-matrix.ts` with animation exception

In `packages/agent/src/coverage-matrix.ts`, update the `NightlyCard` entry. The entry
must use the extended `CoverageEntry` interface — add an `exceptions` concept via the
`notes` field (since `CoverageEntry` does not have a dedicated `exceptions` field, encode
it in `notes` with a structured prefix):

```typescript
{
  cardId: "NightlyCard",
  description: "Nightly maintenance task status",
  visual: true,       // read display is converted
  scriptable: true,   // entity is MEL-addressable
  agentic: false,
  notes:
    "PARTIAL CONVERSION. " +
    "Read display converted: ViewCard (nightly-status view) in AppNext home page. " +
    "Entity: maintenance.nightly backed by /api/maintenance/nightly/status. " +
    "Component: json with expanded:true (Wave 1 fallback). " +
    "KEPT LEGACY: NightlyCard.tsx retained for start/stop buttons " +
    "(POST /api/maintenance/nightly/start, /stop). " +
    "Start/stop deferred to Wave 5 agentic surface. " +
    "EXCEPTION[animation-loop]: CSS progress bar animation during active runs " +
    "(progress-fill green keyframe loop driven by processedFiles/totalFiles) is outside " +
    "the component DSL scope — imperative-rendering exception type 'animation-loop'. " +
    "Formally documented: this exception is permanent; animation state cannot be expressed " +
    "in a declarative ViewDef chain.",
},
```

### Step 4 — Wire into `AppNext` (read-only display)

In `packages/dashboard/src/AppNext.tsx`, add to `HomePage`:

```tsx
<ViewCard viewName="nightly-status" titleOverride="Nightly Maintenance" />
```

Place it in `HomePage` below other service cards. The ViewCard shows the status only —
no buttons. For start/stop, users must use the legacy dashboard.

### Step 5 — Do NOT delete `NightlyCard.tsx`

The legacy `packages/dashboard/src/components/NightlyCard.tsx` must remain unchanged.
It continues to be used in the legacy `App.tsx` dashboard with full start/stop
functionality.

---

## Formal Exception Documentation

The `"animation-loop"` exception type should be documented alongside the existing
`RecentlyAddedCard` RAF carousel exception. Both cards have in-scope animation that cannot
be expressed in the component DSL.

From `coverage-matrix.ts` (existing):
```
"Requires carousel base component stub... requestAnimationFrame loop is outside the
component DSL scope by design."
```

The nightly card's CSS animation is analogous — a looping visual state driven by external
data changes. Exception type: `"animation-loop"`.

---

## Testing

1. Start agent. Confirm `GET /api/maintenance/nightly/status` returns `NightlyStatus`.
2. Navigate to `/next` → Home → "Nightly Maintenance" ViewCard visible with JSON data.
3. Confirm legacy dashboard still shows `NightlyCard` with working start/stop buttons.
4. `bun test` — no regressions.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: medium
    rationale: "Partial conversion — seed ViewDef, keep legacy card intact, document animation-loop exception in coverage-matrix."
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
