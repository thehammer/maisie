# Plan: Thermal Simulation for 3D Prints (Helio-equivalent, calibrated)

*Stella domain. A physics-based G-code thermal simulator with a Thermal Quality Index, built into Maisie and calibrated against live X1C telemetry. Open-ended on Enhance (auto-optimization); v1 is Assess-equivalent only.*

---

## Why

Helio Additive sells a thermal-simulation + auto-optimization service for FFF/FDM prints. The pitch is sound — most print failures are thermal — but the product has hard limits that exclude our use case:

- **Layer height < 0.2 mm is locked out** of auto-optimization. We print at 0.08 mm extra-fine, so the paid Enhance tier gives us almost nothing.
- **Cloud upload pipeline** with undocumented size limits. Large multi-part jobs (e.g. anything from `thunderhawk.3mf`) appear to fail upload.
- **No machine-specific calibration.** Their model is generic across the X1C ecosystem; ours can be tuned to *this* X1C, in *this* room, with *these* spools.

We already own the printer, the MQTT telemetry feed, the G-code, and the 3MF tooling. The thermal simulator is the missing piece. Building it ourselves removes the size cap, removes the layer-height lockout, and adds a calibration loop nobody else has.

---

## What it does (Assess-equivalent, v1)

Given a sliced print job (`.3mf` containing G-code, or a raw `.gcode` file):

1. Parse the G-code into a time-ordered stream of extrusion beads.
2. Run a transient thermal forward simulation over the part as it accretes layer-by-layer.
3. Produce a **Thermal Quality Index (TQI)** per region of the print, mapped to the same `-100 → +100` semantics Helio uses (cold = poor bonding, hot = sag/deformation, ~0 = peak strength).
4. Render the result as a 3D heatmap overlay on the toolpath in the dashboard.
5. After the print runs, replay observed Bambu MQTT telemetry against the predicted trajectory; surface divergence as a calibration signal.

Auto-optimization (Enhance-equivalent) is deferred to a later phase. v1 is Assess + telemetry calibration.

---

## Domain mapping (Callimachus/pinakes pattern)

This work follows the same epistemology as the STL pinakes PoC and the Callimachus indexing pipeline. Each layer of analysis is a pass over the corpus:

| Concept | In this system |
|---------|----------------|
| Corpus | A sliced print job — `.3mf` or `.gcode` |
| Source | The G-code text itself |
| Adapter | `gcode` adapter — Bambu-flavored G-code parsing |
| Chunk | A layer (default) or a contiguous bead group |
| Structure pass | Deterministic — parse toolpath, compute layer times, build neighbor graph |
| Semantic pass | **Thermal simulation** — for each bead, compute T(t) trajectory |
| Summarize pass | Per-layer and whole-print TQI; risk verdict |
| Aliases pass | n/a (single-corpus) |
| Calibration | Compare predicted vs observed (MQTT) → refine constants |

No LLM. Every pass is physics or deterministic arithmetic.

---

## Architecture

### Where it lives

A new skill area under Stella:

```
packages/agent/src/skills/printer/thermal/
  gcode-parser.ts          # Bambu G-code → ordered bead stream
  toolpath.ts              # Bead graph, layer-time computation, neighbor index
  thermal-sim.ts           # Forward simulation engine
  tqi.ts                   # Thermal Quality Index scoring
  calibration.ts           # MQTT telemetry → constant fitting
  materials.ts             # Material property registry (k, c_p, ρ, T_g, workable window)
  printers.ts              # Printer constants (h_conv, h_fan, ambient model)
  __tests__/
    gcode-parser.test.ts
    thermal-sim.test.ts
    tqi.test.ts
```

The numerical core (forward sim, voxel field) can be **Python via subprocess** (numpy + numba), or pure TypeScript. Decision in §Open Questions. Default assumption: TS for the parser and pass orchestration; Python for the inner numerical loop if profiling demands it.

### Plugin actions

Following Maisie's three-surface rule. New plugin or new actions on the existing printer plugin:

| Action | Tier | Description |
|--------|------|-------------|
| `assess_print` | inform | Run thermal sim over a G-code/3MF; return TQI report + per-layer/region scores |
| `compare_print_telemetry` | inform | Compare a recent print's MQTT telemetry to its predicted thermal trajectory |
| `calibrate_thermal_model` | advise | Use observed-vs-predicted divergence to refine material/printer constants. Tier=advise because it mutates calibration state. |
| `enhance_print` | advise | *(Phase 5+)* Generate modified G-code with optimized speeds; return new .3mf. Tier=advise because the output is destined for the printer. |

### Events

| Event | Topic | Payload |
|-------|-------|---------|
| `thermal.assess.complete` | `stella/thermal/assess/{print_id}` | `{tqi_summary, risk_verdict, hot_regions[], cold_regions[]}` |
| `thermal.divergence_detected` | `stella/thermal/divergence/{print_id}` | `{predicted, observed, magnitude, layer}` — fires post-print if observed temps differ materially from prediction |

### UI

A Stella card on the printer dashboard:

- **Pre-print**: drag-drop a .3mf, see TQI heatmap + verdict before sending to printer
- **Mid-print**: live overlay of predicted vs observed nozzle/chamber temp
- **Post-print**: historical view per print job, with divergence highlights

Heatmap renderer: reuse `ModelViewerPage` infrastructure; render toolpath as colored line segments (TQI → color via the same -100/0/+100 mapping Helio uses).

---

## The physics (v1, lumped per-bead)

Full 3D transient FEA on the voxelized part is the gold standard but overkill for v1. Start with a **lumped per-bead thermal model** that captures 80% of the signal at <1% of the cost.

### Per-bead state

Each bead `b` has:
- `pos`: 3D position (centroid)
- `t_deposit`: time of deposition
- `T(t)`: temperature trajectory
- `mass`, `surface_area`, `neighbors[]`
- `material_id`, `extruder_temp` (at deposit)

### Cooling model

Between events, each bead cools exponentially toward ambient:

```
T(t) = T_∞ + (T_0 − T_∞) · exp(−(t − t_0) / τ)
```

where the time constant `τ` is:

```
τ = (ρ · c_p · V) / (h_eff · A_exposed)
```

- `ρ`, `c_p` from material database
- `h_eff = h_conv + h_fan_coeff · fan_speed` (printer-dependent; calibrated)
- `A_exposed` from neighbor graph — beads with neighbors on all 6 sides have ~0 exposed area; surface beads have full exposure

### Heat input events

A bead receives heat input when:
1. **Deposition** (t = t_deposit): `T_0 = T_nozzle` (material-specific extrusion temp)
2. **Adjacent extrusion**: when a neighbor is deposited, this bead's surface gets a transient bump. Model as a Dirac impulse: `T += ΔT_neighbor · weight(neighbor_distance, neighbor_temp)`. Calibrated weight.
3. **Layer above deposited**: when the bead-above is laid down, contact area conducts heat back. Model as exponential approach to the new bead's temp during its initial cooling phase.

### Aggregate quantities for TQI

Per bead, derive:
- `T_min`: minimum sustained temperature during its first 10s post-deposition (bonding risk if too low)
- `T_max_sustained`: peak temperature sustained > 1s after deposition (sag/sustained-hot risk)
- `time_above_T_g`: total time spent above glass transition (warp/creep risk)
- `cooling_rate`: dT/dt during first second (interlayer bond quality)

### TQI scoring

Per bead, map physical quantities to the Helio TQI scale via piecewise-linear functions calibrated against the material's workable window:

```
score_cold  = +linear(T_min vs T_workable_min) → 0 to -100 if too cold
score_hot   = -linear(T_max_sustained vs T_workable_max) → 0 to +100 if too hot
TQI(bead)   = sign-of-larger-magnitude(score_cold, score_hot)
```

Aggregate per layer (worst-bead and average) and per print (worst-region and overall).

### Why this is enough for v1

The thing Helio is really measuring under all the marketing is **layer time** — how long between when a bead is deposited and when the bead above it covers it. That's the dominant signal. Our lumped model captures layer time exactly (it falls out of the neighbor graph) and adds first-order corrections (mass, fan, neighbor heating) without needing a true FEM solve. A full 3D voxel sim is Phase 4 if v1 isn't accurate enough.

---

## Calibration loop (the unique advantage)

This is what nobody else can do, because they don't have the printer feed.

### What we observe

The X1C publishes via MQTT every ~1s:
- Nozzle temperature
- Bed temperature
- Chamber temperature (X1E only — X1C has no chamber temp, but ambient inside enclosure)
- Fan speeds (part cooling, aux, chamber)
- Current layer / progress

We log this stream during every print (`bambu-client.ts` already speaks the topic).

### What we can compare

The forward sim predicts:
- Total heat input rate (∝ extrusion volume × c_p × ΔT)
- Heat in part / heat lost to ambient — gives a predicted chamber-temp drift curve
- Per-region thermal trajectory (we don't observe this directly, but we can spot-check against IR snapshots if we ever add a thermal camera)

### What we fit

By minimizing observed-vs-predicted chamber drift across N calibration prints, we fit:
- `h_conv` (free convection coefficient at chamber air temp)
- `h_fan_coeff` (per-unit-fan-speed contribution)
- `T_ambient_drift_rate` (how chamber air heats up over a print)
- Per-material: `T_workable_min`, `T_workable_max`, effective `τ` correction

These constants live in a SQLite-backed config that updates over time. Eventually we have an X1C-and-room-specific model that should outperform Helio's generic one *for our prints*.

### When recalibration fires

- After every print (passive): log divergence; if mean error > threshold, flag for review
- Manual (`calibrate_thermal_model` action): run the optimizer over last N prints
- New material introduced: prompt for a calibration print

---

## Phases

### Phase 1 — G-code parser + toolpath model

- Parse Bambu G-code (or extract from `.3mf` Metadata/plate_N.gcode)
- Build ordered bead stream with positions, times, extrusion volumes, fan/temp at each line
- Build neighbor graph (voxel-bin O(N) approach: hash beads into 0.5mm cells, query 27-neighbor cells)
- Compute layer times per bead (time until covered)
- Test: index a known print, validate layer count, total time, total filament — these all match Bambu Studio's reports

### Phase 2 — Lumped thermal sim + TQI

- Implement per-bead exponential cooling with neighbor-event impulses
- Bootstrap material constants from Bambu profile DB + datasheet values
- Implement TQI scoring with the piecewise mapping
- Output: per-bead TQI array + per-layer summary + overall verdict
- Test: synthetic G-code (single tower, single thin wall) produces expected shape — tip of tower stays hot, base stays cool

### Phase 3 — Dashboard surface

- New Stella card: drag-drop a 3MF/G-code → TQI heatmap render
- 3D viewer: toolpath rendered as line segments, colored by TQI
- Verdict panel: pass / warning / risk + per-region breakdown
- Test: real prints from print history render correctly

### Phase 4 — Telemetry calibration

- During-print: subscribe to MQTT, log temperature stream to per-print log
- Post-print: run divergence analysis; surface as event
- `calibrate_thermal_model` action: optimizer over recent prints fits constants
- Test: a calibrated run shows lower divergence than an uncalibrated one on the same dataset

### Phase 5 (optional, deferred) — Enhance equivalent

- Inverse problem: given a TQI map with red/blue regions, find slicer setting adjustments that bring it in-window
- Parameter space: per-region speed override, per-region fan override
- Output: modified `.3mf` with embedded G-code overrides
- This is the real product — keep it gated on Phase 4 being demonstrably correct

### Phase 6 (optional, much later) — 3D voxel FEM

- Replace lumped per-bead with sparse-voxel transient heat equation
- Only justified if v1 calibration consistently misses by > 5% TQI on real prints
- The lumped model probably wins on cost-benefit for our scale

---

## Open questions

1. **TS vs Python for the inner loop.** Bead counts on a thunderhawk plate are ~10⁵–10⁶. TS is fine if we vectorize via typed arrays. Python+numpy is faster to write and easier to debug. Lean Python via subprocess (same pattern as `mesh-repair.ts` → Blender/pymeshfix).
2. **Where do material constants come from initially?** Bambu Studio ships per-filament profiles with `T_nozzle`, `T_bed`, fan rules. Those don't include `k`, `c_p`, `ρ`. Bootstrapping: hardcode literature values for the 5–6 filaments we actually use (Bambu PLA, PETG, PA, the Polymaker stuff). Refine via calibration.
3. **How do we ground-truth without a thermal camera?** Chamber drift curve from MQTT is our only direct observation. A FLIR Lepton on a Pi would be a force multiplier but is out of scope; should be reserved as a Phase 6+ option.
4. **Do we publish the calibration data?** If we get the model accurate, the calibrated constants for X1C + common materials are useful to others. Could ship them with Maisie as defaults, or as a separate dataset.
5. **Does this become its own OSS project?** Same calculation as Callimachus — if the thermal sim is good enough to stand on its own, extract it. Until then, keep it inside Maisie where the X1C feed and 3MF tooling already live.

---

## Success criteria

v1 ships when:

1. Can take any `.3mf` from Bambu Studio (any size, any layer height, multi-part), parse its G-code, and produce a TQI heatmap in under 60 seconds on this Mac.
2. The TQI verdict on a known-good print (e.g. a benchy that printed perfectly) reads as "pass" with all regions near 0.
3. The TQI verdict on a known-failed print (one we have in history with bad layer adhesion) flags the actual failure region as cold.
4. Post-print divergence between predicted chamber drift and observed MQTT chamber drift is under 10% on the calibration print set.
5. We can print at 0.08 mm — the case Helio explicitly does not support — and get meaningful output.
6. Stella surfaces all of this in the dashboard without leaving Maisie.

---

## Why this fits Stella

Stella already owns: the X1C, the MQTT feed, 3MF parsing, mesh analysis, mesh repair. Thermal simulation is a natural fifth capability on the same domain. The pinakes pattern from the STL PoC ports directly — G-code is just another corpus, layers are chunks, the thermal trajectory is the semantic layer, TQI is the summary. Same epistemology, different physics.

It's also the thing Helio's pricing and limits put outside our reach for our actual use case. Building it ourselves removes those constraints and gives us a calibration loop nobody selling SaaS can offer.
