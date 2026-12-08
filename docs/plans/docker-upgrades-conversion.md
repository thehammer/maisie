# Plan: DockerUpgradesCard → ViewCard Conversion (Read-Only Wave 1)

## Goal

Convert the **status/display portion** of `DockerUpgradesCard` to a ViewCard. The write-path
actions (Check All Now, per-service check, auto-update toggle) are deferred to Wave 5.

The card currently polls `GET /api/maintenance/docker/status` — but that endpoint does not
exist yet in `maintenance.ts`. This plan both wires the endpoint and seeds the ViewDef.

---

## Source Facts (read from codebase)

**Component**: `packages/dashboard/src/components/DockerUpgradesCard.tsx` (245 lines)

**Status shape** (defined inline in the component):
```typescript
interface DockerService {
  service: string;
  image: string;
  currentDigest: string | null;
  lastChecked: string | null;
  lastUpdated: string | null;
  autoUpdate: boolean;
  enabled: boolean;
}

interface HistoryEntry {
  id: number;
  service: string;
  image: string;
  status: "updated" | "current" | "failed" | "skipped";
  errorMessage: string | null;
  checkedAt: string;
}

interface DockerUpgradesStatus {
  checking: boolean;
  upgradeHour: number;
  services: DockerService[];
  recentHistory: HistoryEntry[];
}
```

**Backing skill**: `packages/agent/src/skills/maintenance/docker-upgrades.ts` exports:
- `getDockerUpgradesStatus()` — returns `{ checking, upgradeHour, services, recentHistory }`
- `triggerDockerUpgradeCheck(service?)` — triggers a check
- `setServiceAutoUpdate(service, autoUpdate)` — toggles autoUpdate flag

**Current state of `maintenance.ts`**: Only nightly routes are wired. Docker routes from the
card (`/api/maintenance/docker/status`, `/api/maintenance/docker/check`,
`/api/maintenance/docker/services/:service`) are referenced by the card but **not yet
implemented** in `maintenance.ts`. This plan adds the status read endpoint.

**Write endpoints** (deferred to Wave 5):
- `POST /api/maintenance/docker/check` — triggers check
- `PATCH /api/maintenance/docker/services/:service` — toggles autoUpdate

---

## Steps

### Step 1 — Add `GET /api/maintenance/docker/status` to `maintenance.ts`

In `packages/agent/src/api/maintenance.ts`, add the following imports at the top:

```typescript
import {
  getDockerUpgradesStatus,
  triggerDockerUpgradeCheck,
  setServiceAutoUpdate,
} from "../skills/maintenance/docker-upgrades";
```

Then add routes inside `createMaintenanceRouter`:

```typescript
// Docker upgrade status (read-only — Wave 1)
router.get("/maintenance/docker/status", (c) => {
  return c.json(getDockerUpgradesStatus());
});

// Write endpoints — add now so the legacy card keeps working:
router.post("/maintenance/docker/check", async (c) => {
  const body = await c.req.json<{ service?: string }>().catch(() => ({}));
  const result = await triggerDockerUpgradeCheck(body.service);
  if (!result.started) return c.json({ error: result.reason }, 409);
  return c.json({ ok: true });
});

router.patch("/maintenance/docker/services/:service", async (c) => {
  const service = c.req.param("service");
  const body = await c.req.json<{ autoUpdate?: boolean }>().catch(() => ({}));
  if (typeof body.autoUpdate !== "boolean") {
    return c.json({ error: "autoUpdate (boolean) required" }, 400);
  }
  const result = setServiceAutoUpdate(service, body.autoUpdate);
  if (!result.ok) return c.json({ error: result.reason }, 404);
  return c.json({ ok: true });
});
```

**Note**: Adding all three routes now keeps the legacy `DockerUpgradesCard` fully functional
while also enabling ViewCard for the status display. The write paths are not exposed via
ViewDef — they remain legacy-only until Wave 5.

### Step 2 — Seed a `docker-upgrades` ViewDef

In `packages/agent/src/services/view-loader.ts`, append to `BUILT_IN_VIEWS`:

```typescript
{
  name: 'docker-upgrades',
  description: 'Docker container image upgrade status',
  source: { entity: 'maintenance', field: 'dockerUpgrades', endpoint: '/api/maintenance/docker/status' },
  chain: [] as unknown[],
  component: 'json',
  componentProps: { expanded: true } as Record<string, unknown>,
},
```

**Component choice**: `json` with `expanded: true` for Wave 1. The status object contains
nested `services[]` and `recentHistory[]` — useful as JSON. A derived component with the
per-service table and recent activity is Wave 2.

### Step 3 — Update `coverage-matrix.ts`

In `packages/agent/src/coverage-matrix.ts`, update the `DockerUpgradesCard` entry:

```typescript
{
  cardId: "DockerUpgradesCard",
  description: "Docker image upgrade status",
  visual: true,
  scriptable: true,
  agentic: false,
  notes:
    "Wave 1: rendered via ViewCard (docker-upgrades view) in AppNext home page. " +
    "Entity: maintenance.dockerUpgrades backed by /api/maintenance/docker/status. " +
    "Component: json with expanded:true (Wave 1 fallback). " +
    "Write paths (check-all, per-service check, autoUpdate toggle) added to maintenance.ts " +
    "to unblock legacy card but not exposed via ViewDef. " +
    "Per-item agentic invoke deferred to Wave 5.",
},
```

### Step 4 — Wire into `AppNext`

In `packages/dashboard/src/AppNext.tsx`, add to `HomePage`:

```tsx
<ViewCard viewName="docker-upgrades" titleOverride="Docker Updates" />
```

Place it after the `services-status` ViewCard in the Home page card list.

---

## Type Safety Note

`getDockerUpgradesStatus()` is module-level state — it reads from `config.db` which is set
by `initDockerUpgrades()`. If `initDockerUpgrades` has not been called (i.e., Docker socket
not present), it returns `{ checking: false, upgradeHour: 4, services: [], recentHistory: [] }`.
The endpoint therefore always succeeds — no 503 guard needed.

---

## Testing

1. Start agent. Confirm `GET /api/maintenance/docker/status` returns `{ checking, upgradeHour, services, recentHistory }`.
2. Navigate to `/next` → Home → "Docker Updates" ViewCard visible.
3. Confirm legacy `/next`-less dashboard still shows `DockerUpgradesCard` with functional buttons.
4. `bun test` — no regressions.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: medium
    rationale: "Add three docker routes to maintenance.ts, seed ViewDef, ViewCard in AppNext."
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
