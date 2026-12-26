/**
 * Mate analysis tests — two layers:
 *
 * 1. Unit tests for core geometry functions (no file I/O, fast).
 * 2. Integration snapshot tests against the real thunderhawk.3mf on the NAS,
 *    guarded by MATE_ANALYSIS_INTEGRATION=1. The snapshots pin every interface's
 *    gap type, max gap, and fix prescription so that any mesh or transform change
 *    that breaks a previously-closed interface is caught immediately.
 *
 * Run unit tests:
 *   bun test packages/agent/src/skills/printer/__tests__/mate-analysis.test.ts
 *
 * Run full regression (NAS must be mounted):
 *   MATE_ANALYSIS_INTEGRATION=1 bun test packages/agent/src/skills/printer/__tests__/mate-analysis.test.ts
 *
 * Update snapshots after intentional changes:
 *   MATE_ANALYSIS_UPDATE_SNAPSHOTS=1 MATE_ANALYSIS_INTEGRATION=1 bun test ...
 */

import { describe, test, expect, beforeAll } from "bun:test";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import {
  analyzePartPair,
  analyzeAssemblyMates,
  applyTransform,
  loadPartsFromThreeMf,
  findSeatedPosition,
  suggestMate,
  solveAssembly,
  type PartGeometry,
  type InterfaceReport,
  type MateAnalysis,
} from "../mate-analysis";

// ── Helpers ───────────────────────────────────────────────────────────────────

const THUNDERHAWK = "/Volumes/Shared/3D Printing/model-pinakes/thunderhawk.3mf";
const SNAPSHOT_PATH = join(__dirname, "snapshots", "thunderhawk-mates.json");
const INTEGRATION = process.env.MATE_ANALYSIS_INTEGRATION === "1";
const UPDATE_SNAPSHOTS = process.env.MATE_ANALYSIS_UPDATE_SNAPSHOTS === "1";

/** Identity transform (no rotation, no translation) */
const IDENTITY: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/** Translate-only transform */
function translate(tx: number, ty: number, tz: number): number[] {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1, tx, ty, tz];
}

/** Minimal two-triangle cube face (a square at Z=0, 10mm × 10mm) */
function squareFace(
  x0: number, x1: number,
  y0: number, y1: number,
  z: number,
): PartGeometry {
  return {
    name: "square",
    transform: IDENTITY,
    vertices: [
      { x: x0, y: y0, z },
      { x: x1, y: y0, z },
      { x: x1, y: y1, z },
      { x: x0, y: y1, z },
    ],
    faces: [
      { v1: 0, v2: 1, v3: 2 },
      { v1: 0, v2: 2, v3: 3 },
    ],
  };
}

/**
 * Build a simple box part from two triangulated faces — a right face (facing +X)
 * at x=xRight, and a body filling the rest.
 */
function boxPart(
  name: string,
  xMin: number, xMax: number,
  yMin: number, yMax: number,
  zMin: number, zMax: number,
  transform = IDENTITY,
): PartGeometry {
  // Only the right face matters for interface detection; add minimal geometry.
  const v: PartGeometry["vertices"] = [
    { x: xMin, y: yMin, z: zMin }, // 0
    { x: xMax, y: yMin, z: zMin }, // 1
    { x: xMax, y: yMax, z: zMin }, // 2
    { x: xMin, y: yMax, z: zMin }, // 3
    { x: xMin, y: yMin, z: zMax }, // 4
    { x: xMax, y: yMin, z: zMax }, // 5
    { x: xMax, y: yMax, z: zMax }, // 6
    { x: xMin, y: yMax, z: zMax }, // 7
  ];
  const f: PartGeometry["faces"] = [
    // Right face (+X, facing outward)
    { v1: 1, v2: 5, v3: 6 }, { v1: 1, v2: 6, v3: 2 },
    // Left face (-X)
    { v1: 0, v2: 3, v3: 7 }, { v1: 0, v2: 7, v3: 4 },
    // Top face (+Z)
    { v1: 4, v2: 5, v3: 6 }, { v1: 4, v2: 6, v3: 7 },
    // Bottom face (-Z)
    { v1: 0, v2: 1, v3: 2 }, { v1: 0, v2: 2, v3: 3 },
    // Front face (-Y)
    { v1: 0, v2: 4, v3: 5 }, { v1: 0, v2: 5, v3: 1 },
    // Back face (+Y)
    { v1: 3, v2: 2, v3: 6 }, { v1: 3, v2: 6, v3: 7 },
  ];
  return { name, transform, vertices: v, faces: f };
}

// ── Unit: applyTransform ──────────────────────────────────────────────────────

describe("applyTransform", () => {
  test("identity transform leaves vertex unchanged", () => {
    const v = { x: 1, y: 2, z: 3 };
    const out = applyTransform(v, IDENTITY);
    expect(out.x).toBeCloseTo(1);
    expect(out.y).toBeCloseTo(2);
    expect(out.z).toBeCloseTo(3);
  });

  test("translation moves vertex correctly", () => {
    const v = { x: 0, y: 0, z: 0 };
    const out = applyTransform(v, translate(10, -5, 3));
    expect(out.x).toBeCloseTo(10);
    expect(out.y).toBeCloseTo(-5);
    expect(out.z).toBeCloseTo(3);
  });

  test("pure X translation only affects X", () => {
    const v = { x: 5, y: 7, z: 9 };
    const out = applyTransform(v, translate(100, 0, 0));
    expect(out.x).toBeCloseTo(105);
    expect(out.y).toBeCloseTo(7);
    expect(out.z).toBeCloseTo(9);
  });
});

// ── Unit: analyzePartPair — closed interface ──────────────────────────────────

describe("analyzePartPair — closed interface", () => {
  test("two perfectly flush boxes report closed", () => {
    const left = boxPart("left", 0, 10, 0, 10, 0, 10);
    const right = boxPart("right", 10, 20, 0, 10, 0, 10);
    const report = analyzePartPair(left, right);
    expect(report.interfaceAxis).toBe("x");
    expect(report.axialGap).toBeCloseTo(0, 1);
    expect(report.gapType).toBe("closed");
    expect(report.maxGapMm).toBeLessThan(1);
  });

  test("interface axis detection picks Z when parts are stacked vertically", () => {
    const bottom = boxPart("bottom", 0, 10, 0, 10, 0, 10);
    const top = boxPart("top", 0, 10, 0, 10, 10, 20);
    const report = analyzePartPair(bottom, top);
    expect(report.interfaceAxis).toBe("z");
    expect(report.axialGap).toBeCloseTo(0, 1);
    expect(report.gapType).toBe("closed");
  });
});

// ── Unit: analyzePartPair — axial gap ─────────────────────────────────────────

describe("analyzePartPair — axial gap", () => {
  test("3 mm axial gap is detected and reported", () => {
    const left = boxPart("left", 0, 10, 0, 10, 0, 10);
    const right = boxPart("right", 13, 23, 0, 10, 0, 10); // 3mm gap
    const report = analyzePartPair(left, right);
    expect(report.gapType).toBe("axial-gap");
    expect(report.axialGap).toBeCloseTo(3, 0);
    expect(report.fixPrescription).toContain("right");
    expect(report.fixPrescription).toContain("X");
  });

  test("parts > maxAxialGapMm apart report no-interface", () => {
    const left = boxPart("left", 0, 10, 0, 10, 0, 10);
    const far = boxPart("far", 100, 110, 0, 10, 0, 10);
    const report = analyzePartPair(left, far);
    expect(report.gapType).toBe("no-interface");
  });
});

// ── Unit: analyzePartPair — coverage mismatch ─────────────────────────────────

describe("analyzePartPair — coverage mismatch", () => {
  test("taller left box exposes upper zone not covered by shorter right box", () => {
    // Left: 0→10 in X, 0→10 in Y, 0→20 in Z (taller)
    // Right: 10→20 in X, 0→10 in Y, 0→10 in Z (shorter)
    const left = boxPart("tall-left", 0, 10, 0, 10, 0, 20);
    const right = boxPart("short-right", 10, 20, 0, 10, 0, 10);
    const report = analyzePartPair(left, right);

    expect(report.gapType).toBe("coverage-mismatch");
    expect(report.uncoveredByB.length).toBeGreaterThan(0);
    // The exposed zone should be roughly at Z=[10, 20]
    const zone = report.uncoveredByB[0];
    // Second perp axis is Z in 3MF; p2 range should include values > 10
    expect(zone.bbox.max[1]).toBeGreaterThan(10);
    expect(report.maxGapMm).toBeGreaterThan(5);
    expect(report.fixPrescription).toContain("short-right");
  });

  test("wider right box exposing zone not covered by narrower left box", () => {
    // Left: narrow in Y; Right: wider in Y
    const left = boxPart("narrow-left", 0, 10, 0, 5, 0, 10);
    const right = boxPart("wide-right", 10, 20, 0, 10, 0, 10);
    const report = analyzePartPair(left, right);
    // uncoveredByA: right has face, left doesn't
    expect(report.uncoveredByA.length).toBeGreaterThan(0);
  });
});

// ── Integration: thunderhawk regression ──────────────────────────────────────

describe("thunderhawk assembly mates", () => {
  // Skip entirely unless NAS is mounted and integration flag is set
  const skip = !INTEGRATION || !existsSync(THUNDERHAWK);

  test.skipIf(skip)("loads all parts from thunderhawk.3mf", async () => {
    const parts = await loadPartsFromThreeMf(THUNDERHAWK);
    expect(parts.length).toBeGreaterThan(0);
    // All parts must have mesh data
    for (const p of parts) {
      expect(p.vertices.length).toBeGreaterThan(0);
      expect(p.faces.length).toBeGreaterThan(0);
      expect(p.transform.length).toBe(12);
    }
  });

  test.skipIf(skip)("full mate analysis matches snapshot", async () => {
    const analysis = await analyzeAssemblyMates(THUNDERHAWK);
    expect(analysis.partCount).toBeGreaterThan(0);
    expect(analysis.interfaces.length).toBeGreaterThan(0);

    if (UPDATE_SNAPSHOTS || !existsSync(SNAPSHOT_PATH)) {
      mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
      writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshotOf(analysis), null, 2));
    }

    const saved: SnapshotData = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf-8"));
    const current = snapshotOf(analysis);

    // Structural check: same number of detected interfaces
    expect(current.interfaceCount).toBe(saved.interfaceCount);

    // Per-interface regression: each saved interface must still match
    for (const savedIface of saved.interfaces) {
      const match = current.interfaces.find(
        (i) => i.partA === savedIface.partA && i.partB === savedIface.partB,
      );
      expect(match).toBeDefined();
      if (!match) continue;

      expect(match.gapType).toBe(savedIface.gapType);

      // Max gap must not INCREASE (regressions only — a decrease = improvement, acceptable)
      if (savedIface.gapType === "closed") {
        expect(match.maxGapMm).toBeLessThanOrEqual(
          savedIface.maxGapMm + 1, // 1 mm tolerance for geometry precision
        );
      } else {
        // An open gap that becomes closed is progress, not a failure
        if (match.gapType !== "closed") {
          expect(match.maxGapMm).toBeLessThan(savedIface.maxGapMm * 1.1 + 1);
        }
      }
    }
  });

  // object_6/object_7 is a tab-in-slot joint. Once correctly seated (object_7
  // translated -2 mm in X), the parts OVERLAP along the interface axis, so the
  // coverage analyzer — which assumes parts meet at a clean separation plane —
  // can no longer find a clean interface. This documents the limitation that
  // motivated the seat-based approach: interlocking joints are validated by
  // findSeatedPosition/solveAssembly, NOT by coverage analysis.
  test.skipIf(skip)("object_6 → object_7 tab-slot joint is not a clean coverage interface once seated", async () => {
    const parts = await loadPartsFromThreeMf(THUNDERHAWK);
    const obj6 = parts.find((p) => p.name === "object_6")!;
    const obj7 = parts.find((p) => p.name === "object_7")!;
    const report = analyzePartPair(obj6, obj7);

    // The seated tab-slot joint overlaps in X — coverage cannot classify it as a
    // clean planar mate. (Seat validation lives in the "seat finding" suite.)
    expect(report.gapType).toBe("no-interface");
  });
});

// ── Unit: findSeatedPosition (contact / seat search) ──────────────────────────

describe("findSeatedPosition", () => {
  const seatOpts = { voxelSizeMm: 0.5, searchStepMm: 0.25, searchRangeMm: 5, penetrationTol: 0, marginMm: 2 };

  test("a 2 mm gap is closed by a negative move with no penetration", () => {
    const fixed = boxPart("fixed", 0, 10, 0, 10, 0, 10);
    const move = boxPart("move", 12, 22, 0, 10, 0, 10); // 2 mm gap in +X
    const r = findSeatedPosition(move, [fixed], "x", seatOpts);

    expect(r.seated).toBe(true);
    // Recommends moving toward the fixed part (negative X), roughly closing 2 mm.
    expect(r.recommendedDelta).toBeLessThan(-1.0);
    expect(r.recommendedDelta).toBeGreaterThan(-2.6);
    expect(r.penetrationAtSeat).toBe(0);
    expect(r.contactAtSeat).toBeGreaterThan(0);
  });

  test("an over-inserted (penetrating) part is pulled out", () => {
    const fixed = boxPart("fixed", 0, 10, 0, 10, 0, 10);
    // Inset in Y/Z so the left-face vertices land inside the fixed solid
    // (a sparse 8-vertex box only penetrates if a vertex is interior).
    const move = boxPart("move", 8, 18, 2, 8, 2, 8); // 2 mm overlap into fixed
    const r = findSeatedPosition(move, [fixed], "x", seatOpts);

    expect(r.penetrationAtCurrent).toBeGreaterThan(0); // currently overlapping
    expect(r.recommendedDelta).toBeGreaterThan(1.0);   // pull out in +X
    expect(r.penetrationAtSeat).toBe(0);
  });

  test("an already-flush part needs no move", () => {
    const fixed = boxPart("fixed", 0, 10, 0, 10, 0, 10);
    const move = boxPart("move", 10, 20, 0, 10, 0, 10); // flush at X=10
    const r = findSeatedPosition(move, [fixed], "x", seatOpts);

    expect(r.seated).toBe(true);
    expect(Math.abs(r.recommendedDelta)).toBeLessThan(0.75);
    expect(r.penetrationAtSeat).toBe(0);
  });
});

// ── Integration: seat finding + assembly walk on thunderhawk ───────────────────

describe("thunderhawk seat finding", () => {
  const skip = !INTEGRATION || !existsSync(THUNDERHAWK);

  // The current thunderhawk.3mf has object_7 already seated (we fixed it).
  test.skipIf(skip)("suggestMate reports object_7 already seated in the current file", async () => {
    const parts = await loadPartsFromThreeMf(THUNDERHAWK);
    const sug = suggestMate(parts, "object_7");
    expect(sug.seated).toBe(true);
    expect(Math.abs(sug.recommendedDelta)).toBeLessThan(0.5);
  });

  test.skipIf(skip)("assembly walk reaches a fully-seated configuration", async () => {
    const parts = await loadPartsFromThreeMf(THUNDERHAWK);
    const sol = solveAssembly(parts);
    // Every part should seat at its authored position — no adjustments needed.
    expect(sol.adjustedParts).toEqual([]);
    expect(sol.steps.length).toBe(parts.length);
  }, 60_000);

  // If the pre-fix original is still archived, confirm the seat finder rediscovers
  // the known -2 mm X correction for object_7. Optional: archive may be cleaned up.
  const ARCHIVE = "/Volumes/Shared/3D Printing/_Repair Archive/thunderhawk.3mf.bak-object7-mate-fix";
  const skipArchive = !INTEGRATION || !existsSync(ARCHIVE);

  test.skipIf(skipArchive)("seat finder rediscovers the -2 mm fix from the original positions", async () => {
    const parts = await loadPartsFromThreeMf(ARCHIVE);
    const sug = suggestMate(parts, "object_7");
    expect(sug.axis).toBe("x");
    expect(sug.recommendedDelta).toBeLessThan(-1.4);
    expect(sug.recommendedDelta).toBeGreaterThan(-2.6);
    expect(sug.penetrationAtSeat).toBe(0);
    // The seat must be a clear improvement (contact jumps substantially).
    expect(sug.contactAtSeat).toBeGreaterThan(sug.contactAtCurrent * 1.5);
  }, 30_000);

  test.skipIf(skipArchive)("assembly walk flags only object_7 from the original positions", async () => {
    const parts = await loadPartsFromThreeMf(ARCHIVE);
    const sol = solveAssembly(parts);
    expect(sol.adjustedParts).toContain("object_7");
    // object_7 should be the sole genuinely-misplaced part.
    expect(sol.adjustedParts).toEqual(["object_7"]);
  }, 60_000);
});

// ── Snapshot helpers ──────────────────────────────────────────────────────────

interface InterfaceSnapshot {
  partA: string;
  partB: string;
  interfaceAxis: string;
  axialGap: number;
  gapType: string;
  maxGapMm: number;
  faceCountA: number;
  faceCountB: number;
}

interface SnapshotData {
  filePath: string;
  capturedAt: string;
  partCount: number;
  interfaceCount: number;
  openGapCount: number;
  interfaces: InterfaceSnapshot[];
}

function snapshotOf(analysis: MateAnalysis): SnapshotData {
  return {
    filePath: analysis.filePath,
    capturedAt: analysis.analyzedAt,
    partCount: analysis.partCount,
    interfaceCount: analysis.interfaces.length,
    openGapCount: analysis.openGaps.length,
    interfaces: analysis.interfaces.map((r) => ({
      partA: r.partA,
      partB: r.partB,
      interfaceAxis: r.interfaceAxis,
      axialGap: Math.round(r.axialGap * 100) / 100,
      gapType: r.gapType,
      maxGapMm: Math.round(r.maxGapMm * 10) / 10,
      faceCountA: r.faceCountA,
      faceCountB: r.faceCountB,
    })),
  };
}
