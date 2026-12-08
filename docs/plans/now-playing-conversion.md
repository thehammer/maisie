# Plan: NowPlayingCard → ViewCard Conversion

## Goal

Convert `NowPlayingCard` from a hand-coded React card to a ViewCard-driven display. Seed a
`now-playing` ViewDef pointing at `/api/plex/status`, update coverage-matrix, and wire a
`<ViewCard viewName="now-playing" />` into `AppNext`.

---

## Source Facts (read from codebase)

**Component**: `packages/dashboard/src/components/NowPlayingCard.tsx` (71 lines)

**Input shape**: `PlexNowPlaying[]` from `@maisie/shared` — an array. Fields:
```typescript
interface PlexNowPlaying {
  title: string;
  type: "movie" | "episode";
  year?: number;
  seriesTitle?: string;
  seasonEpisode?: string;
  user: string;
  player: string;
  state: "playing" | "paused" | "buffering";
  transcoding: boolean;
  progress: number;       // ms elapsed
  duration: number;       // ms total
  thumb?: string;         // absolute URL with Plex token
  art?: string;
}
```

**Backing endpoint**: `GET /api/plex/status` — defined in
`packages/agent/src/api/media.ts:33`. Returns `PlexStatus` from `@maisie/shared`:
```typescript
interface PlexStatus {
  name: string;
  version: string;
  online: boolean;
  libraries: PlexLibrary[];
  nowPlaying: PlexNowPlaying[];
  recentlyAdded: PlexRecentlyAdded[];
  timestamp: string;
}
```
The `nowPlaying` array is the field of interest. The whole `PlexStatus` object is returned
by the endpoint; the ViewDef chain must extract the array.

**Legacy wiring** (App.tsx line 382):
```typescript
case "NowPlayingCard": return apis.plexApi.data
  ? <NowPlayingCard nowPlaying={apis.plexApi.data.nowPlaying} />
  : null;
```
The legacy app polls `/api/plex/plex-status` — note the **double** `plex` in the path. But
the actual Hono route in `media.ts` is `router.get("/plex/status", ...)` which mounts under
`/api`, giving `/api/plex/status`. The legacy App.tsx is wrong — it hits a different path
alias. Use `/api/plex/status` as the canonical endpoint.

**Conditional render**: The legacy card returns `null` when `nowPlaying.length === 0`. The
ViewCard wrapper shows nothing when data is an empty array — this is acceptable for Wave 1
(ViewCard renders the component, which receives `[]` and should handle it gracefully).

**Aggregating endpoint decision**: No new endpoint needed. Use
`source.endpoint: "/api/plex/status"` and a chain step to extract `nowPlaying`.

---

## Steps

### Step 1 — Verify `/api/plex/status` returns `nowPlaying`

Read `packages/agent/src/api/media.ts` to confirm `router.get("/plex/status", ...)` returns
the full `PlexStatus` object including `nowPlaying`. No changes needed to the endpoint.

### Step 2 — Create a narrow `/api/plex/now-playing` endpoint

Because `ViewCard` fetches the endpoint and passes the whole response to the component,
we need the endpoint to return `PlexNowPlaying[]` directly (not wrapped in `PlexStatus`).
Options:
- (a) Add a narrow endpoint `GET /api/plex/now-playing` that returns `PlexStatus.nowPlaying`
- (b) Use the chain step `extract(data, "nowPlaying")` via the eval chain in the ViewDef

**Choose option (a)**: add the narrow endpoint — simpler, no chain step needed.

In `packages/agent/src/api/media.ts`, add after the existing `/plex/status` route:

```typescript
router.get("/plex/now-playing", async (c) => {
  if (!services.plex) return c.json({ error: "Plex not configured" }, 503);
  try {
    const status = await getPlexStatus(services.plex!);
    return c.json(status.nowPlaying);
  } catch (err) {
    console.error("[plex] Error:", err);
    return c.json({ error: String(err) }, 500);
  }
});
```

### Step 3 — Add a `now-playing-json` ViewDef to `BUILT_IN_VIEWS`

In `packages/agent/src/services/view-loader.ts`, append to `BUILT_IN_VIEWS`:

```typescript
{
  name: 'now-playing',
  description: 'Plex currently-playing sessions',
  source: { entity: 'plex', field: 'nowPlaying', endpoint: '/api/plex/now-playing' },
  chain: [] as unknown[],
  component: 'json',
  componentProps: { expanded: false } as Record<string, unknown>,
},
```

**Component choice**: Use `json` as the Wave 1 component. `json` is a registered base
component (`packages/shared/src/component-registry-data.ts:149`) that accepts `input: { kind: 'any' }` — it will render the array as collapsed JSON. A proper `now-playing-sessions`
derived component is a Wave 2 task.

### Step 4 — Update `coverage-matrix.ts`

In `packages/agent/src/coverage-matrix.ts`, update the `NowPlayingCard` entry:

```typescript
{
  cardId: "NowPlayingCard",
  description: "Plex now playing",
  visual: true,
  scriptable: true,
  agentic: false,
  notes:
    "Wave 1: rendered via ViewCard (now-playing view) in AppNext media page. " +
    "Entity: plex.nowPlaying sentinel backed by /api/plex/now-playing. " +
    "Component: json (Wave 1 fallback). " +
    "Derived now-playing-sessions component deferred to Wave 2. " +
    "Agentic exposure deferred.",
},
```

### Step 5 — Wire `<ViewCard viewName="now-playing" />` into `AppNext`

In `packages/dashboard/src/AppNext.tsx`:

1. Add a `MediaPage` function component (currently `media` falls through to `PlaceholderPage`).
2. Add `| "media"` page handling in the main render block.

```tsx
// In the page content block, replace the media placeholder:
{page === "media" ? (
  <MediaPage />
) : page === "home" ? (
  <HomePage />
) : ...}

function MediaPage() {
  return (
    <div style={{ padding: "20px 24px", display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.08em",
        textTransform: "uppercase", color: "#4b5563", marginBottom: 4 }}>
        Media
      </div>
      <ViewCard viewName="now-playing" titleOverride="Now Playing" />
    </div>
  );
}
```

### Step 6 — Empty-state handling

The `json` base component will render an empty array as `[]`. This is acceptable for Wave 1.
Document in coverage notes that the legacy `null` return when empty is not replicated
in this wave — it requires a derived component with conditional rendering.

---

## Testing

1. Start the agent (`bun run dev`), confirm `/api/plex/now-playing` returns `[]` or an array.
2. Navigate to `/next` → Media tab → verify "Now Playing" card appears.
3. When Plex has active sessions, the card should show JSON of session objects.
4. Run `bun test` — no regressions.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: medium
    rationale: "Add one plex/now-playing endpoint, seed ViewDef, update coverage-matrix and AppNext."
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
