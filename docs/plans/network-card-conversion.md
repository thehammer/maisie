# Plan: NetworkCard → ViewCard Conversion

## Goal

Convert `NetworkCard` from a hand-coded React card to a ViewCard-driven display. Add a
narrow `/api/devices/summary` aggregating endpoint that computes the stats the card needs.
Seed a `network-summary` ViewDef. Update coverage-matrix. Wire a
`<ViewCard viewName="network-summary" />` into AppNext's Network page.

---

## Source Facts (read from codebase)

**Component**: `packages/dashboard/src/components/NetworkCard.tsx` (98 lines)

**Input shape**: `Device[]` from `@maisie/shared`. The component uses:
- `d.status` — for `byStatus` counts (trusted, new, suspicious)
- `d.deviceType` — for `byType` counts
- `d.networkSegment` — for misplaced IoT detection
- `d.mac`, `d.hostname`, `d.deviceDescription`, `d.ip`

**Backing endpoint**: `GET /api/devices` — defined in
`packages/agent/src/api/devices.ts:10`. Returns the full `Device[]` array from SQLite.

**Legacy wiring** (App.tsx): `<NetworkCard devices={devicesApi.data} />` where
`devicesApi` polls `/api/devices`.

**Computed values the card derives**:
```typescript
const byStatus: Record<string, number>  // e.g. { trusted: 62, new: 2 }
const byType: Record<string, number>    // e.g. { computer: 12, phone: 8, ... }
const alertCount = newCount + suspiciousCount
const misplacedIot: Device[]            // IoT devices on Default VLAN
```

**Key rendering feature**: Conditional badge — yellow if `alertCount > 0`, green if `alertCount === 0`.

---

## Steps

### Step 1 — Add `/api/devices/summary` aggregating endpoint

The `json` base component cannot render `Device[]` in a useful way — there are too many
fields. Instead, create a pre-computed summary object the component can render directly.

In `packages/agent/src/api/devices.ts`, add a new route **before** the existing `/devices`
catch-all but after any specific routes:

```typescript
router.get("/devices/summary", (c) => {
  const DEFAULT_VLAN_TYPES = new Set([
    "computer", "phone", "tablet", "server", "network", "camera",
    "gaming", "streaming", "unknown", "ap", "wearable",
    "tuner", "av", "display",
  ]);

  const allDevices = db.select().from(devices).all();

  const byStatus: Record<string, number> = {};
  const byType: Record<string, number> = {};
  for (const d of allDevices) {
    byStatus[d.status] = (byStatus[d.status] || 0) + 1;
    byType[d.deviceType] = (byType[d.deviceType] || 0) + 1;
  }

  const newCount = byStatus["new"] || 0;
  const suspiciousCount = byStatus["suspicious"] || 0;
  const alertCount = newCount + suspiciousCount;

  const misplacedIot = allDevices
    .filter(
      (d) =>
        d.networkSegment === "Default" &&
        !DEFAULT_VLAN_TYPES.has(d.deviceType) &&
        d.status !== "new",
    )
    .map((d) => ({
      name: d.deviceDescription || d.hostname || d.mac,
      type: d.deviceType,
      ip: d.ip || null,
    }));

  // Top 5 device types by count
  const topTypes = Object.entries(byType)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([type, count]) => ({ type, count }));

  return c.json({
    total: allDevices.length,
    trusted: byStatus["trusted"] || 0,
    newDevices: newCount,
    suspicious: suspiciousCount,
    alertCount,
    topTypes,
    misplacedIot,
    misplacedIotCount: misplacedIot.length,
  });
});
```

Note: Hono route matching is first-match, so `/devices/summary` must appear **before**
`/devices/:mac` in the router to avoid the `:mac` wildcard capturing `"summary"`.
Check `packages/agent/src/api/devices.ts` and insert the route accordingly.

### Step 2 — Seed a `network-summary` ViewDef

In `packages/agent/src/services/view-loader.ts`, append to `BUILT_IN_VIEWS`:

```typescript
{
  name: 'network-summary',
  description: 'UniFi network device summary — counts, alerts, misplaced IoT',
  source: { entity: 'network', field: 'summary', endpoint: '/api/devices/summary' },
  chain: [] as unknown[],
  component: 'json',
  componentProps: { expanded: true } as Record<string, unknown>,
},
```

**Component choice**: `json` with `expanded: true` for Wave 1. The summary object is flat
enough that expanded JSON is readable. A `network-summary` derived component with the big
numbers, badge, and misplaced list is Wave 2.

### Step 3 — Update `coverage-matrix.ts`

In `packages/agent/src/coverage-matrix.ts`, update the `NetworkCard` entry:

```typescript
{
  cardId: "NetworkCard",
  description: "UniFi device list",
  visual: true,
  scriptable: true,
  agentic: false,
  notes:
    "Wave 1: rendered via ViewCard (network-summary view) in AppNext network page. " +
    "Entity: network.summary backed by /api/devices/summary aggregating endpoint. " +
    "Component: json with expanded:true (Wave 1 fallback). " +
    "Derived network-summary component (big numbers, conditional badge, misplaced IoT list) " +
    "deferred to Wave 2. " +
    "Agentic exposure deferred.",
},
```

### Step 4 — Wire into `AppNext`

In `packages/dashboard/src/AppNext.tsx`, add a `NetworkPage` function component and
update the page switch to render it:

```tsx
// Replace the 'network' case in PlaceholderPage fallthrough:
{page === "network" ? (
  <NetworkPage />
) : page === "home" ? (
  <HomePage />
) : ...}

function NetworkPage() {
  return (
    <div style={{ padding: "20px 24px", display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.08em",
        textTransform: "uppercase", color: "#4b5563", marginBottom: 4 }}>
        Network
      </div>
      <ViewCard viewName="network-summary" titleOverride="Network" />
    </div>
  );
}
```

---

## Hono Route Order Caution

The current `devices.ts` router has:
```
GET /devices
GET /devices/:mac
PATCH /devices/:mac
```

Insert `/devices/summary` **before** `/devices/:mac`. The final order should be:
```
GET /devices/summary   ← new, must come first
GET /devices
GET /devices/:mac
PATCH /devices/:mac
```

---

## Testing

1. Start agent. Confirm `GET /api/devices/summary` returns a flat JSON object.
2. Navigate to `/next` → Network tab → "Network" ViewCard visible.
3. Verify `alertCount`, `total`, `topTypes`, `misplacedIot` fields are present.
4. `bun test` — no regressions.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: medium
    rationale: "New aggregating devices/summary endpoint, ViewDef seed, NetworkPage in AppNext."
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
