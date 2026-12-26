/**
 * mate-analysis.ts — Assembly mate (interface fit) analysis for 3MF models.
 *
 * For each pair of adjacent parts in a 3MF assembly, finds the interface plane,
 * projects the mating faces onto a 2D coverage grid, and identifies uncovered
 * zones (gaps). Returns structured reports suitable for fix prescription and
 * regression testing.
 *
 * Usage:
 *   const report = await analyzeAssemblyMates("/path/to/model.3mf");
 *   for (const gap of report.openGaps) logger.info(gap.fixPrescription);
 *
 * Stella domain. Thunderhawk is the primary calibration corpus.
 */

import { join } from "path";
import { readFile } from "fs/promises";

// ── Primitive types ───────────────────────────────────────────────────────────

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Tri {
  v1: number;
  v2: number;
  v3: number;
}

export interface PartGeometry {
  /** Display name (from model_settings or file stem) */
  name: string;
  /** 3MF local-space vertices (Z-up) */
  vertices: Vec3[];
  faces: Tri[];
  /**
   * 12-float assembled transform: [m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz]
   * Row-major 3×3 rotation + translation. Apply with applyTransform().
   */
  transform: number[];
}

// ── Public output types ───────────────────────────────────────────────────────

export interface BBox3 {
  min: Vec3;
  max: Vec3;
}

export interface BBox2 {
  min: [number, number];
  max: [number, number];
}

/**
 * A contiguous region in the perpendicular plane where one part has interface
 * faces but the adjacent part does not — i.e., an open gap.
 */
export interface UncoveredZone {
  /** Bounding box in the perpendicular plane (mm), [axis1, axis2] */
  bbox: BBox2;
  /** Largest single dimension of this zone (mm) */
  extent: number;
  /** Approximate area (mm²) based on occupied grid cells */
  area: number;
}

export interface InterfaceReport {
  partA: string;
  partB: string;
  /** Axis along which the two parts are primarily separated */
  interfaceAxis: "x" | "y" | "z";
  /** Position of the interface plane along that axis (mm) */
  interfacePosition: number;
  /**
   * Distance between A's extremum and B's extremum along the interface axis (mm).
   * ~0  = touching (normal).  Positive = axial gap.  Negative = overlap.
   */
  axialGap: number;
  faceCountA: number;
  faceCountB: number;
  /** Bounding box of A's interface faces in the perpendicular 2D plane (null if none found) */
  coverageBboxA: BBox2 | null;
  coverageBboxB: BBox2 | null;
  /** Regions where A is exposed (A has faces, B has none) */
  uncoveredByB: UncoveredZone[];
  /** Regions where B is exposed (B has faces, A has none) */
  uncoveredByA: UncoveredZone[];
  gapType: "closed" | "axial-gap" | "coverage-mismatch" | "no-interface";
  /** Largest uncovered zone extent in mm (0 = closed) */
  maxGapMm: number;
  /** Human-readable description of what needs to be done to close the gap */
  fixPrescription: string;
}

export interface MateAnalysis {
  filePath: string;
  analyzedAt: string;
  partCount: number;
  parts: Array<{ name: string; bboxWorld: BBox3 }>;
  interfaces: InterfaceReport[];
  /** Only reports with maxGapMm > closedThresholdMm */
  openGaps: InterfaceReport[];
  /** One-line summary for logging */
  summary: string;
}

// ── Analysis options ──────────────────────────────────────────────────────────

export interface AnalyzeOptions {
  /**
   * Epsilon for classifying a face as "at the interface" — faces whose centroid
   * is within this distance of the part's extremum in the interface axis are
   * included. Default: 4.0 mm.
   */
  interfaceEpsilonMm?: number;
  /**
   * Minimum absolute value of the face normal component along the interface axis
   * for the face to be considered "facing" the interface. Filters out side-walls
   * that happen to be at the same X position as the interface. Default: 0.3.
   */
  normalThreshold?: number;
  /**
   * Skip a pair whose axial gap exceeds this value — they are not adjacent.
   * Default: 8.0 mm.
   */
  maxAxialGapMm?: number;
  /**
   * Gap below which an interface is reported as "closed". Default: 1.0 mm.
   */
  closedThresholdMm?: number;
  /**
   * Grid cell size for coverage analysis (mm). Smaller = more accurate but slower.
   * Default: 1.0 mm.
   */
  gridResolutionMm?: number;
}

const DEFAULTS: Required<AnalyzeOptions> = {
  interfaceEpsilonMm: 4.0,
  normalThreshold: 0.3,
  maxAxialGapMm: 8.0,
  closedThresholdMm: 1.0,
  gridResolutionMm: 1.0,
};

// ── Transform helpers ─────────────────────────────────────────────────────────

/**
 * Apply a 3MF 12-float assembled transform to a single vertex.
 * The format is row-major: m00 m01 m02 m10 m11 m12 m20 m21 m22 tx ty tz.
 */
export function applyTransform(v: Vec3, t: number[]): Vec3 {
  return {
    x: t[0] * v.x + t[1] * v.y + t[2] * v.z + t[9],
    y: t[3] * v.x + t[4] * v.y + t[5] * v.z + t[10],
    z: t[6] * v.x + t[7] * v.y + t[8] * v.z + t[11],
  };
}

function worldVerts(part: PartGeometry): Vec3[] {
  return part.vertices.map((v) => applyTransform(v, part.transform));
}

function computeBBox3(verts: Vec3[]): BBox3 {
  const min: Vec3 = { x: Infinity, y: Infinity, z: Infinity };
  const max: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const v of verts) {
    if (v.x < min.x) min.x = v.x;
    if (v.y < min.y) min.y = v.y;
    if (v.z < min.z) min.z = v.z;
    if (v.x > max.x) max.x = v.x;
    if (v.y > max.y) max.y = v.y;
    if (v.z > max.z) max.z = v.z;
  }
  return { min, max };
}

// ── Interface face detection ──────────────────────────────────────────────────

type Axis = "x" | "y" | "z";
const PERP: Record<Axis, [Axis, Axis]> = {
  x: ["y", "z"],
  y: ["x", "z"],
  z: ["x", "y"],
};
const AXIS_IDX: Record<Axis, 0 | 1 | 2> = { x: 0, y: 1, z: 2 };

interface FaceInfo {
  centroid: Vec3;
  normal: Vec3;
  /** Bounding box of this face's three vertices in the perpendicular 2D plane */
  perpMin: [number, number];
  perpMax: [number, number];
}

function faceCentroidAndNormal(verts: Vec3[], face: Tri): FaceInfo {
  const v0 = verts[face.v1];
  const v1 = verts[face.v2];
  const v2 = verts[face.v3];

  const centroid: Vec3 = {
    x: (v0.x + v1.x + v2.x) / 3,
    y: (v0.y + v1.y + v2.y) / 3,
    z: (v0.z + v1.z + v2.z) / 3,
  };

  const e1x = v1.x - v0.x, e1y = v1.y - v0.y, e1z = v1.z - v0.z;
  const e2x = v2.x - v0.x, e2y = v2.y - v0.y, e2z = v2.z - v0.z;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  const normal: Vec3 = { x: nx / len, y: ny / len, z: nz / len };

  return { centroid, normal, perpMin: [0, 0], perpMax: [0, 0] };
}

/**
 * Extract faces of `part` that lie at the interface plane.
 *
 * A face qualifies if:
 *   1. Its centroid is within `epsilon` of the part's extremum in `axis`.
 *   2. Its normal has an absolute component >= `normalThreshold` along `axis` —
 *      i.e., the face is broadly perpendicular to the interface axis.
 *
 * We use abs(normal) rather than a signed check so that meshes with inconsistent
 * winding (common in real STL files) are handled correctly. Proximity already
 * places us at the right extremum, so direction filtering is not needed.
 *
 * Returns face info in world space with perpendicular bounding boxes populated.
 */
function extractInterfaceFaces(
  wv: Vec3[],
  faces: Tri[],
  axis: Axis,
  extremum: number,
  _direction: 1 | -1,   // kept for API clarity; not used in check (see above)
  epsilon: number,
  normalThreshold: number,
): FaceInfo[] {
  const [p1, p2] = PERP[axis];
  const result: FaceInfo[] = [];

  for (const face of faces) {
    const fi = faceCentroidAndNormal(wv, face);

    // 1. Proximity to extremum
    if (Math.abs(fi.centroid[axis] - extremum) > epsilon) continue;

    // 2. Face is broadly perpendicular to the interface axis (abs normal check)
    if (Math.abs(fi.normal[axis]) < normalThreshold) continue;

    // Populate perpendicular bounding box from the three vertices
    const v0 = wv[face.v1], v1 = wv[face.v2], v2 = wv[face.v3];
    fi.perpMin = [
      Math.min(v0[p1], v1[p1], v2[p1]),
      Math.min(v0[p2], v1[p2], v2[p2]),
    ];
    fi.perpMax = [
      Math.max(v0[p1], v1[p1], v2[p1]),
      Math.max(v0[p2], v1[p2], v2[p2]),
    ];

    result.push(fi);
  }

  return result;
}

// ── Coverage grid ─────────────────────────────────────────────────────────────

interface Grid {
  /** Inclusive min of the grid in perpendicular space */
  origin: [number, number];
  /** mm per cell */
  resolution: number;
  /** [i][j] = true if covered */
  cells: boolean[][];
  nx: number;
  ny: number;
}

function makeGrid(
  faces: FaceInfo[],
  resolution: number,
  marginMm = 1,
): Grid | null {
  if (faces.length === 0) return null;

  let minP1 = Infinity, minP2 = Infinity;
  let maxP1 = -Infinity, maxP2 = -Infinity;
  for (const f of faces) {
    if (f.perpMin[0] < minP1) minP1 = f.perpMin[0];
    if (f.perpMin[1] < minP2) minP2 = f.perpMin[1];
    if (f.perpMax[0] > maxP1) maxP1 = f.perpMax[0];
    if (f.perpMax[1] > maxP2) maxP2 = f.perpMax[1];
  }

  const origin: [number, number] = [minP1 - marginMm, minP2 - marginMm];
  const nx = Math.ceil((maxP1 - origin[0] + marginMm) / resolution) + 1;
  const ny = Math.ceil((maxP2 - origin[1] + marginMm) / resolution) + 1;
  const cells: boolean[][] = Array.from({ length: nx }, () => new Array(ny).fill(false));

  for (const f of faces) {
    // Mark the bounding box of each face on the grid.
    // Slightly over-covers for non-axis-aligned faces, but is fast and conservative.
    const i0 = Math.max(0, Math.floor((f.perpMin[0] - origin[0]) / resolution));
    const i1 = Math.min(nx - 1, Math.ceil((f.perpMax[0] - origin[0]) / resolution));
    const j0 = Math.max(0, Math.floor((f.perpMin[1] - origin[1]) / resolution));
    const j1 = Math.min(ny - 1, Math.ceil((f.perpMax[1] - origin[1]) / resolution));
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        cells[i][j] = true;
      }
    }
  }

  return { origin, resolution, cells, nx, ny };
}

/**
 * Find cells covered in `primary` but NOT in `secondary`.
 * Both grids are expressed in the same perpendicular coordinate system.
 * Returns a list of uncovered zones (connected bounding boxes).
 */
function findUncoveredZones(
  primary: Grid,
  secondary: Grid | null,
  resolution: number,
): UncoveredZone[] {
  // Build a single boolean array in primary's coordinate space
  const { nx, ny, origin, cells } = primary;
  const uncovered: boolean[][] = Array.from({ length: nx }, (_, i) =>
    Array.from({ length: ny }, (__, j) => {
      if (!cells[i][j]) return false; // primary not covered here

      if (!secondary) return true; // no secondary at all → fully exposed

      // Map primary cell (i, j) to secondary grid coords
      const worldP1 = origin[0] + i * resolution;
      const worldP2 = origin[1] + j * resolution;
      const si = Math.round((worldP1 - secondary.origin[0]) / resolution);
      const sj = Math.round((worldP2 - secondary.origin[1]) / resolution);

      if (si < 0 || si >= secondary.nx || sj < 0 || sj >= secondary.ny) return true;
      return !secondary.cells[si][sj];
    }),
  );

  // Simple connected-component labeling (4-connectivity) to group contiguous gaps
  const visited: boolean[][] = Array.from({ length: nx }, () => new Array(ny).fill(false));
  const zones: UncoveredZone[] = [];

  for (let si = 0; si < nx; si++) {
    for (let sj = 0; sj < ny; sj++) {
      if (!uncovered[si][sj] || visited[si][sj]) continue;

      // BFS flood-fill this connected component
      const queue: [number, number][] = [[si, sj]];
      let minI = si, maxI = si, minJ = sj, maxJ = sj;
      let cellCount = 0;

      while (queue.length > 0) {
        const [ci, cj] = queue.pop()!;
        if (ci < 0 || ci >= nx || cj < 0 || cj >= ny) continue;
        if (visited[ci][cj] || !uncovered[ci][cj]) continue;
        visited[ci][cj] = true;
        cellCount++;
        if (ci < minI) minI = ci;
        if (ci > maxI) maxI = ci;
        if (cj < minJ) minJ = cj;
        if (cj > maxJ) maxJ = cj;
        queue.push([ci + 1, cj], [ci - 1, cj], [ci, cj + 1], [ci, cj - 1]);
      }

      const bbox: BBox2 = {
        min: [origin[0] + minI * resolution, origin[1] + minJ * resolution],
        max: [origin[0] + (maxI + 1) * resolution, origin[1] + (maxJ + 1) * resolution],
      };
      const extentP1 = bbox.max[0] - bbox.min[0];
      const extentP2 = bbox.max[1] - bbox.min[1];
      zones.push({
        bbox,
        extent: Math.max(extentP1, extentP2),
        area: cellCount * resolution * resolution,
      });
    }
  }

  // Sort largest first
  zones.sort((a, b) => b.extent - a.extent);
  return zones;
}

// ── Third-party coverage check ───────────────────────────────────────────────

/**
 * Return true if the given 2D uncovered zone is actually covered by some THIRD
 * PARTY part (not partA, not partB) in the assembly.
 *
 * The zone is in the perpendicular plane at the interface. We convert it to a
 * 3D box (extending ±axisTolerance mm along the interface axis) and check
 * whether any other part's world bounding box overlaps that 3D box. If so, the
 * "gap" is an artifact of pairwise analysis — another part fills that space and
 * there is no real open hole in the model.
 */
function isZoneCoveredByThirdParty(
  zone: UncoveredZone,
  interfaceAxis: Axis,
  interfacePosition: number,
  perpAxes: [Axis, Axis],
  allPartBboxes: Array<{ name: string; bbox: BBox3 }>,
  partAName: string,
  partBName: string,
  axisTolerance = 10,
): boolean {
  const [p1, p2] = perpAxes;

  for (const { name, bbox } of allPartBboxes) {
    if (name === partAName || name === partBName) continue;

    // Overlap along interface axis
    if (bbox.min[interfaceAxis] > interfacePosition + axisTolerance) continue;
    if (bbox.max[interfaceAxis] < interfacePosition - axisTolerance) continue;

    // Overlap in perpendicular plane
    if (bbox.max[p1] < zone.bbox.min[0] || bbox.min[p1] > zone.bbox.max[0]) continue;
    if (bbox.max[p2] < zone.bbox.min[1] || bbox.min[p2] > zone.bbox.max[1]) continue;

    return true; // another part covers this zone
  }
  return false;
}

// ── Gap classification & fix prescription ────────────────────────────────────

function bboxFromFaces(faces: FaceInfo[]): BBox2 | null {
  if (faces.length === 0) return null;
  let min0 = Infinity, min1 = Infinity, max0 = -Infinity, max1 = -Infinity;
  for (const f of faces) {
    if (f.perpMin[0] < min0) min0 = f.perpMin[0];
    if (f.perpMin[1] < min1) min1 = f.perpMin[1];
    if (f.perpMax[0] > max0) max0 = f.perpMax[0];
    if (f.perpMax[1] > max1) max1 = f.perpMax[1];
  }
  return { min: [min0, min1], max: [max0, max1] };
}

function classifyAndPrescribe(
  report: Omit<InterfaceReport, "gapType" | "maxGapMm" | "fixPrescription">,
  opts: Required<AnalyzeOptions>,
): Pick<InterfaceReport, "gapType" | "maxGapMm" | "fixPrescription"> {
  const { partA, partB, axialGap, uncoveredByB, uncoveredByA, interfaceAxis, faceCountA, faceCountB } = report;
  const [p1, p2] = PERP[interfaceAxis];

  // 1. Axial gap — parts not touching along the separation axis.
  //    Check this before face count: even with no faces detected, a measurable
  //    axial gap is actionable information.
  if (Math.abs(axialGap) > opts.closedThresholdMm) {
    return {
      gapType: "axial-gap",
      maxGapMm: axialGap,
      fixPrescription:
        `${partB} sits ${axialGap.toFixed(2)} mm away from ${partA} along the ${interfaceAxis.toUpperCase()} axis. ` +
        `Translate ${partB} by ${(-axialGap).toFixed(2)} mm in the ${interfaceAxis.toUpperCase()} direction to close.`,
    };
  }

  // 2. No interface faces found (and axial gap is negligible)
  if (faceCountA === 0 && faceCountB === 0) {
    return { gapType: "no-interface", maxGapMm: 0, fixPrescription: "No interface faces found between these parts." };
  }

  // 3. Coverage mismatch
  const allUncovered = [...uncoveredByB, ...uncoveredByA];
  const maxGapMm = allUncovered.reduce((m, z) => Math.max(m, z.extent), 0);

  if (maxGapMm <= opts.closedThresholdMm) {
    return { gapType: "closed", maxGapMm, fixPrescription: "Interface is closed — no action needed." };
  }

  // Determine which part needs the fix
  const exposedByB = uncoveredByB.reduce((s, z) => s + z.area, 0);
  const exposedByA = uncoveredByA.reduce((s, z) => s + z.area, 0);

  const prescription: string[] = [];
  if (uncoveredByB.length > 0) {
    const largest = uncoveredByB[0];
    const axis1range = `${p1.toUpperCase()}=[${largest.bbox.min[0].toFixed(1)}, ${largest.bbox.max[0].toFixed(1)}]`;
    const axis2range = `${p2.toUpperCase()}=[${largest.bbox.min[1].toFixed(1)}, ${largest.bbox.max[1].toFixed(1)}]`;
    prescription.push(
      `${partB}'s left face doesn't cover ${partA}'s right face in zone ${axis1range} × ${axis2range} ` +
      `(${largest.extent.toFixed(1)} mm gap, ${largest.area.toFixed(0)} mm²). ` +
      `Extend ${partB}'s mating surface to fill this zone.`
    );
  }
  if (uncoveredByA.length > 0) {
    const largest = uncoveredByA[0];
    const axis1range = `${p1.toUpperCase()}=[${largest.bbox.min[0].toFixed(1)}, ${largest.bbox.max[0].toFixed(1)}]`;
    const axis2range = `${p2.toUpperCase()}=[${largest.bbox.min[1].toFixed(1)}, ${largest.bbox.max[1].toFixed(1)}]`;
    prescription.push(
      `${partA}'s right face doesn't cover ${partB}'s left face in zone ${axis1range} × ${axis2range} ` +
      `(${largest.extent.toFixed(1)} mm gap, ${largest.area.toFixed(0)} mm²). ` +
      `Extend ${partA}'s mating surface to fill this zone.`
    );
  }

  return {
    gapType: "coverage-mismatch",
    maxGapMm,
    fixPrescription: prescription.join(" | "),
  };
}

// ── Public analysis API ───────────────────────────────────────────────────────

/**
 * Analyze the mating interface between two parts in their assembled positions.
 *
 * Both parts should have world-space transforms applied (or pass them with
 * the correct `transform` field). Works in 3MF coordinate space (Z-up mm).
 */
export function analyzePartPair(
  a: PartGeometry,
  b: PartGeometry,
  opts: AnalyzeOptions = {},
): InterfaceReport {
  const o = { ...DEFAULTS, ...opts };

  const wvA = worldVerts(a);
  const wvB = worldVerts(b);
  const bboxA = computeBBox3(wvA);
  const bboxB = computeBBox3(wvB);

  // ── Find the dominant interface axis ──────────────────────────────────────
  // For each axis, compute the signed separation: positive = gap, negative = overlap.
  // The interface axis is the one with the smallest *non-negative* gap (i.e. the
  // axis where the parts are touching or nearest). We exclude overlap axes (negative
  // gap) because two parts that share extent in all axes have no clear interface.
  const sepGap = (axis: Axis) =>
    Math.max(bboxB.min[axis] - bboxA.max[axis], bboxA.min[axis] - bboxB.max[axis]);

  const axisSeps: [Axis, number][] = (["x", "y", "z"] as Axis[])
    .map((ax): [Axis, number] => [ax, sepGap(ax)])
    // Keep only axes where the parts are not deeply overlapping on that axis.
    // A small negative value is tolerated to handle touching-at-zero cases.
    .filter(([, g]) => g > -1);

  // Sort by gap ascending; the axis with smallest (nearest-zero) gap is the
  // primary separation axis.
  axisSeps.sort(([, a], [, b]) => a - b);

  if (axisSeps.length === 0 || axisSeps[0][1] > o.maxAxialGapMm) {
    const bestGap = axisSeps[0]?.[1] ?? Infinity;
    return {
      partA: a.name, partB: b.name,
      interfaceAxis: axisSeps[0]?.[0] ?? "x",
      interfacePosition: 0,
      axialGap: bestGap,
      faceCountA: 0, faceCountB: 0,
      coverageBboxA: null, coverageBboxB: null,
      uncoveredByB: [], uncoveredByA: [],
      gapType: "no-interface", maxGapMm: 0,
      fixPrescription: `Parts are ${bestGap === Infinity ? "fully overlapping" : `${bestGap.toFixed(1)} mm apart`} — not adjacent.`,
    };
  }

  const interfaceAxis = axisSeps[0][0];

  // Determine which part is "left" (lower axis value) and which is "right"
  const aIsLeft = bboxA.max[interfaceAxis] <= bboxB.max[interfaceAxis];
  const leftPart = aIsLeft ? { geo: a, wv: wvA, bbox: bboxA } : { geo: b, wv: wvB, bbox: bboxB };
  const rightPart = aIsLeft ? { geo: b, wv: wvB, bbox: bboxB } : { geo: a, wv: wvA, bbox: bboxA };

  const axialGapSigned = rightPart.bbox.min[interfaceAxis] - leftPart.bbox.max[interfaceAxis];

  const interfacePosition = leftPart.bbox.max[interfaceAxis];

  // ── Extract interface faces ────────────────────────────────────────────────
  // Left part: faces near its max, normal pointing +axis (toward right part)
  const facesLeft = extractInterfaceFaces(
    leftPart.wv, leftPart.geo.faces,
    interfaceAxis, interfacePosition, +1, o.interfaceEpsilonMm, o.normalThreshold,
  );
  // Right part: faces near its min, normal pointing -axis (toward left part)
  const rightExtremum = rightPart.bbox.min[interfaceAxis];
  const facesRight = extractInterfaceFaces(
    rightPart.wv, rightPart.geo.faces,
    interfaceAxis, rightExtremum, -1, o.interfaceEpsilonMm, o.normalThreshold,
  );

  // Remap back to A/B labels
  const facesA = aIsLeft ? facesLeft : facesRight;
  const facesB = aIsLeft ? facesRight : facesLeft;

  // ── Coverage grids ────────────────────────────────────────────────────────
  const allFaces = [...facesA, ...facesB];
  const combinedGrid = makeGrid(allFaces, o.gridResolutionMm);

  // Build individual grids in the same coordinate origin as the combined grid
  const gridA = combinedGrid ? buildAlignedGrid(facesA, combinedGrid, o.gridResolutionMm) : null;
  const gridB = combinedGrid ? buildAlignedGrid(facesB, combinedGrid, o.gridResolutionMm) : null;

  // ── Uncovered zones ───────────────────────────────────────────────────────
  const uncoveredByB = gridA ? findUncoveredZones(gridA, gridB, o.gridResolutionMm) : [];
  const uncoveredByA = gridB ? findUncoveredZones(gridB, gridA, o.gridResolutionMm) : [];

  // ── Assemble report ───────────────────────────────────────────────────────
  const partial: Omit<InterfaceReport, "gapType" | "maxGapMm" | "fixPrescription"> = {
    partA: a.name,
    partB: b.name,
    interfaceAxis,
    interfacePosition,
    axialGap: axialGapSigned,
    faceCountA: facesA.length,
    faceCountB: facesB.length,
    coverageBboxA: bboxFromFaces(facesA),
    coverageBboxB: bboxFromFaces(facesB),
    uncoveredByB,
    uncoveredByA,
  };

  return { ...partial, ...classifyAndPrescribe(partial, o) };
}

/** Build a coverage grid aligned to an existing grid's origin and resolution */
function buildAlignedGrid(faces: FaceInfo[], ref: Grid, resolution: number): Grid {
  const cells: boolean[][] = Array.from({ length: ref.nx }, () => new Array(ref.ny).fill(false));

  for (const f of faces) {
    const i0 = Math.max(0, Math.floor((f.perpMin[0] - ref.origin[0]) / resolution));
    const i1 = Math.min(ref.nx - 1, Math.ceil((f.perpMax[0] - ref.origin[0]) / resolution));
    const j0 = Math.max(0, Math.floor((f.perpMin[1] - ref.origin[1]) / resolution));
    const j1 = Math.min(ref.ny - 1, Math.ceil((f.perpMax[1] - ref.origin[1]) / resolution));
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        cells[i][j] = true;
      }
    }
  }

  return { origin: ref.origin, resolution, cells, nx: ref.nx, ny: ref.ny };
}

// ── Mate-position search (contact / seat finding) ─────────────────────────────
//
// The coverage-grid analysis above answers "does this interface have holes?". It
// assumes the parts are already correctly positioned. But a common real failure
// is that a part is simply MISPLACED — e.g. a tab not fully seated in its slot.
// Coverage analysis mis-reports that as a hole, because it only inspects the
// outermost interface plane and never sees that the true mating surface is
// recessed (the defining trait of a tab-in-slot joint).
//
// findSeatedPosition() solves the positioning problem directly. It voxelizes the
// fixed part(s) into a solid occupancy grid (surface shell + filled interior),
// then slides the moving part along a candidate axis. At each offset it counts
// how many of the moving part's vertices are:
//   - CONTACT:     sitting on the fixed surface shell, and
//   - PENETRATION: buried in the fixed solid interior.
// The seated position is the offset with maximum contact and no penetration —
// i.e. pushed together as far as possible without overlapping.

const VOX_EMPTY = 0;
const VOX_SURFACE = 1;
const VOX_OUTSIDE = 2;
const VOX_INSIDE = 3;

interface VoxelGrid {
  origin: [number, number, number];
  voxel: number;
  nx: number;
  ny: number;
  nz: number;
  data: Uint8Array;
}

export interface SeatSearchOptions {
  /** Voxel edge length (mm). Smaller = more accurate, slower/more memory. Default 1.0. */
  voxelSizeMm?: number;
  /** ± sweep range along the axis (mm). Default 6. */
  searchRangeMm?: number;
  /** Sweep step (mm). Default 0.5. */
  searchStepMm?: number;
  /** Max interior-vertex count tolerated as "no penetration". Default 8. */
  penetrationTol?: number;
  /** Padding around the fixed bbox when voxelizing (mm). Default 3. */
  marginMm?: number;
}

const SEAT_DEFAULTS: Required<SeatSearchOptions> = {
  voxelSizeMm: 0.75,   // fine enough to resolve print-tolerance clearances (~0.15 mm)
  searchRangeMm: 6,
  searchStepMm: 0.25,
  penetrationTol: 8,
  marginMm: 3,
};

export interface SeatProfilePoint {
  delta: number;
  contact: number;
  penetration: number;
}

export interface SeatSearchResult {
  axis: Axis;
  /** Translation along +axis (mm) to move movePart into its seated position. */
  recommendedDelta: number;
  contactAtSeat: number;
  penetrationAtSeat: number;
  /** Contact / penetration at the current position (delta = 0). */
  contactAtCurrent: number;
  penetrationAtCurrent: number;
  /** True if a clear seat (positive contact, no penetration) was found. */
  seated: boolean;
  profile: SeatProfilePoint[];
  notes: string;
}

/** Build a solid occupancy grid from one or more fixed parts (world space). */
function voxelizeSolid(parts: PartGeometry[], voxel: number, margin: number): VoxelGrid {
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;

  const partsWV = parts.map(worldVerts);
  for (const wv of partsWV) {
    for (const v of wv) {
      if (v.x < minx) minx = v.x;
      if (v.y < miny) miny = v.y;
      if (v.z < minz) minz = v.z;
      if (v.x > maxx) maxx = v.x;
      if (v.y > maxy) maxy = v.y;
      if (v.z > maxz) maxz = v.z;
    }
  }
  minx -= margin; miny -= margin; minz -= margin;
  maxx += margin; maxy += margin; maxz += margin;

  const origin: [number, number, number] = [minx, miny, minz];
  const nx = Math.ceil((maxx - minx) / voxel) + 1;
  const ny = Math.ceil((maxy - miny) / voxel) + 1;
  const nz = Math.ceil((maxz - minz) / voxel) + 1;
  const data = new Uint8Array(nx * ny * nz);
  const idx = (i: number, j: number, k: number) => (k * ny + j) * nx + i;

  const markVox = (x: number, y: number, z: number) => {
    const i = Math.floor((x - minx) / voxel);
    const j = Math.floor((y - miny) / voxel);
    const k = Math.floor((z - minz) / voxel);
    if (i < 0 || i >= nx || j < 0 || j >= ny || k < 0 || k >= nz) return;
    data[idx(i, j, k)] = VOX_SURFACE;
  };

  // Rasterize every triangle into surface voxels via barycentric point sampling.
  for (let pi = 0; pi < parts.length; pi++) {
    const wv = partsWV[pi];
    for (const f of parts[pi].faces) {
      const v0 = wv[f.v1], v1 = wv[f.v2], v2 = wv[f.v3];
      if (!v0 || !v1 || !v2) continue;
      const e1x = v1.x - v0.x, e1y = v1.y - v0.y, e1z = v1.z - v0.z;
      const e2x = v2.x - v0.x, e2y = v2.y - v0.y, e2z = v2.z - v0.z;
      const len1 = Math.hypot(e1x, e1y, e1z);
      const len2 = Math.hypot(e2x, e2y, e2z);
      const n = Math.max(1, Math.ceil(Math.max(len1, len2) / (voxel * 0.5)));
      for (let i = 0; i <= n; i++) {
        for (let j = 0; j <= n - i; j++) {
          const a = i / n, b = j / n;
          markVox(v0.x + a * e1x + b * e2x, v0.y + a * e1y + b * e2y, v0.z + a * e1z + b * e2z);
        }
      }
    }
  }

  // Flood-fill OUTSIDE from all boundary empty voxels (6-connectivity).
  const stack: number[] = [];
  const pushIf = (i: number, j: number, k: number) => {
    const id = idx(i, j, k);
    if (data[id] === VOX_EMPTY) { data[id] = VOX_OUTSIDE; stack.push(id); }
  };
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) { pushIf(i, j, 0); pushIf(i, j, nz - 1); }
  for (let i = 0; i < nx; i++) for (let k = 0; k < nz; k++) { pushIf(i, 0, k); pushIf(i, ny - 1, k); }
  for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) { pushIf(0, j, k); pushIf(nx - 1, j, k); }
  while (stack.length) {
    const id = stack.pop()!;
    const i = id % nx;
    const rem = Math.floor(id / nx);
    const j = rem % ny;
    const k = Math.floor(rem / ny);
    if (i > 0) pushIf(i - 1, j, k);
    if (i < nx - 1) pushIf(i + 1, j, k);
    if (j > 0) pushIf(i, j - 1, k);
    if (j < ny - 1) pushIf(i, j + 1, k);
    if (k > 0) pushIf(i, j, k - 1);
    if (k < nz - 1) pushIf(i, j, k + 1);
  }

  // Anything still empty is enclosed → interior.
  for (let id = 0; id < data.length; id++) if (data[id] === VOX_EMPTY) data[id] = VOX_INSIDE;

  return { origin, voxel, nx, ny, nz, data };
}

function classifyPoint(g: VoxelGrid, x: number, y: number, z: number): number {
  const i = Math.floor((x - g.origin[0]) / g.voxel);
  const j = Math.floor((y - g.origin[1]) / g.voxel);
  const k = Math.floor((z - g.origin[2]) / g.voxel);
  if (i < 0 || i >= g.nx || j < 0 || j >= g.ny || k < 0 || k >= g.nz) return VOX_OUTSIDE;
  return g.data[(k * g.ny + j) * g.nx + i];
}

/**
 * True if a point is on the fixed surface OR immediately adjacent to it (within
 * one voxel on any of the 6 axis directions), but not buried inside the solid.
 *
 * The one-voxel dilation makes coincident flat-face (butt) joints register
 * contact robustly: a vertex sitting exactly on the shared plane may quantize
 * just outside the fixed part's surface shell, and would otherwise read zero
 * contact until shifted. Without this, the seat search would recommend a
 * spurious sub-voxel nudge for parts that are in fact already correctly placed.
 */
function isContactPoint(g: VoxelGrid, x: number, y: number, z: number): boolean {
  const self = classifyPoint(g, x, y, z);
  if (self === VOX_SURFACE) return true;
  if (self === VOX_INSIDE) return false; // buried = penetration, not contact
  const v = g.voxel;
  return (
    classifyPoint(g, x + v, y, z) === VOX_SURFACE ||
    classifyPoint(g, x - v, y, z) === VOX_SURFACE ||
    classifyPoint(g, x, y + v, z) === VOX_SURFACE ||
    classifyPoint(g, x, y - v, z) === VOX_SURFACE ||
    classifyPoint(g, x, y, z + v) === VOX_SURFACE ||
    classifyPoint(g, x, y, z - v) === VOX_SURFACE
  );
}

function gridSizeAlong(g: VoxelGrid, axis: Axis): number {
  const n = axis === "x" ? g.nx : axis === "y" ? g.ny : g.nz;
  return (n - 1) * g.voxel;
}

/**
 * Find the offset along `axis` that seats `movePart` against `fixedParts`.
 *
 * Returns recommendedDelta = translation (mm) along +axis to apply to movePart.
 * delta = 0 means it is already correctly seated.
 */
export function findSeatedPosition(
  movePart: PartGeometry,
  fixedParts: PartGeometry[],
  axis: Axis,
  opts: SeatSearchOptions = {},
): SeatSearchResult {
  const o = { ...SEAT_DEFAULTS, ...opts };
  const grid = voxelizeSolid(fixedParts, o.voxelSizeMm, o.marginMm);
  const wv = worldVerts(movePart);

  // Prefilter to verts that can ever enter the grid region across the sweep.
  const ai = AXIS_IDX[axis];
  const lo = grid.origin[ai] - o.searchRangeMm;
  const hi = grid.origin[ai] + gridSizeAlong(grid, axis) + o.searchRangeMm;
  const relevant = wv.filter((v) => {
    const c = axis === "x" ? v.x : axis === "y" ? v.y : v.z;
    return c >= lo && c <= hi;
  });

  const ux = axis === "x" ? 1 : 0;
  const uy = axis === "y" ? 1 : 0;
  const uz = axis === "z" ? 1 : 0;

  const profile: SeatProfilePoint[] = [];
  const steps = Math.round((2 * o.searchRangeMm) / o.searchStepMm);
  for (let s = 0; s <= steps; s++) {
    const delta = -o.searchRangeMm + s * o.searchStepMm;
    const dx = ux * delta, dy = uy * delta, dz = uz * delta;
    let contact = 0, penetration = 0;
    for (const v of relevant) {
      const px = v.x + dx, py = v.y + dy, pz = v.z + dz;
      if (classifyPoint(grid, px, py, pz) === VOX_INSIDE) penetration++;
      else if (isContactPoint(grid, px, py, pz)) contact++;
    }
    profile.push({ delta: Math.round(delta * 1000) / 1000, contact, penetration });
  }

  const cur = profile.reduce((best, p) =>
    Math.abs(p.delta) < Math.abs(best.delta) ? p : best, profile[0]);

  // Pick: max contact among penetration-free offsets; tie-break toward delta=0.
  let best = profile[0];
  let found = false;
  for (const p of profile) {
    if (p.penetration > o.penetrationTol) continue;
    if (!found ||
        p.contact > best.contact ||
        (p.contact === best.contact && Math.abs(p.delta) < Math.abs(best.delta))) {
      best = p;
      found = true;
    }
  }
  if (!found) {
    best = profile.reduce((a, b) => (b.penetration < a.penetration ? b : a), profile[0]);
  }

  const seated = found && best.contact > 0;
  const notes = seated
    ? `Seat at Δ${best.delta.toFixed(2)} mm along ${axis.toUpperCase()} ` +
      `(contact ${best.contact}, penetration ${best.penetration}). ` +
      `Current: contact ${cur.contact}, penetration ${cur.penetration}.`
    : `No clear seat found along ${axis.toUpperCase()}.`;

  return {
    axis,
    recommendedDelta: best.delta,
    contactAtSeat: best.contact,
    penetrationAtSeat: best.penetration,
    contactAtCurrent: cur.contact,
    penetrationAtCurrent: cur.penetration,
    seated,
    profile,
    notes,
  };
}

/** True if two bounding boxes are within `thresh` mm of each other on every axis. */
function bboxesNear(a: BBox3, b: BBox3, thresh: number): boolean {
  const gap = (axis: Axis) =>
    Math.max(b.min[axis] - a.max[axis], a.min[axis] - b.max[axis]);
  return gap("x") <= thresh && gap("y") <= thresh && gap("z") <= thresh;
}

/**
 * Suggest the correct seated position for a named part within an assembly.
 *
 * Treats every adjacent part as fixed, voxelizes them, and searches for the
 * translation that seats `movePartName`. If `axis` is omitted, tries all three
 * and returns the result with the strongest seat.
 */
export function suggestMate(
  parts: PartGeometry[],
  movePartName: string,
  opts: SeatSearchOptions & { axis?: Axis; minContactRatio?: number } = {},
): SeatSearchResult {
  const move = parts.find((p) => p.name === movePartName);
  if (!move) throw new Error(`Part "${movePartName}" not found`);

  const moveBox = computeBBox3(worldVerts(move));
  const reach = (opts.searchRangeMm ?? SEAT_DEFAULTS.searchRangeMm) +
                (opts.marginMm ?? SEAT_DEFAULTS.marginMm) + 1;
  const fixed = parts.filter((p) =>
    p.name !== movePartName && bboxesNear(moveBox, computeBBox3(worldVerts(p)), reach));

  if (fixed.length === 0) {
    return {
      axis: opts.axis ?? "x", recommendedDelta: 0,
      contactAtSeat: 0, penetrationAtSeat: 0,
      contactAtCurrent: 0, penetrationAtCurrent: 0,
      seated: false, profile: [],
      notes: `No adjacent parts found near "${movePartName}".`,
    };
  }

  if (opts.axis) return findSeatedPosition(move, fixed, opts.axis, opts);

  // A correctly-seated part shows no large contact jump on any axis; a misplaced
  // one shows a dramatic jump on its mating axis (tab slots fully into slot). We
  // only treat an axis as "actionable" when its seat needs a real move AND yields
  // a strong contact increase, which avoids recommending spurious sub-mm nudges.
  const minRatio = opts.minContactRatio ?? 1.5;
  const step = opts.searchStepMm ?? SEAT_DEFAULTS.searchStepMm;
  const results = (["x", "y", "z"] as Axis[]).map((ax) => findSeatedPosition(move, fixed, ax, opts));

  const actionable = results.filter((r) =>
    r.seated &&
    Math.abs(r.recommendedDelta) >= step * 1.5 &&
    r.contactAtSeat >= Math.max(1, r.contactAtCurrent) * minRatio);

  if (actionable.length > 0) {
    const ratio = (r: SeatSearchResult) => r.contactAtSeat / Math.max(1, r.contactAtCurrent);
    actionable.sort((a, b) => ratio(b) - ratio(a));
    return actionable[0];
  }

  // Already seated: report the axis with the strongest current contact, delta 0.
  results.sort((a, b) => b.contactAtCurrent - a.contactAtCurrent);
  const r = results[0];
  return {
    ...r,
    recommendedDelta: 0,
    seated: true,
    notes: `Already seated — no axis shows a stronger fit. ` +
           `Best current contact ${r.contactAtCurrent} on ${r.axis.toUpperCase()}.`,
  };
}

// ── Assembly walk (reconstruct the assembly from an anchor) ───────────────────
//
// Starting from a single anchor part, place every other part one at a time by
// seating it against the parts already placed. This "walks" the whole assembly
// from scratch and reports, per part, the translation needed to seat it. If the
// input is already correct, every applied delta is ~0; a misplaced part surfaces
// as a non-zero delta. Used as a full-model regression check: re-run after any
// mesh or transform change and confirm the same seated configuration is reached.

export interface AssemblyStep {
  part: string;
  /** Order in which this part was placed (anchor = 0). */
  order: number;
  axis: Axis;
  appliedDelta: number;
  contactBefore: number;
  contactAfter: number;
  seated: boolean;
  notes: string;
}

export interface AssemblySolution {
  anchor: string;
  steps: AssemblyStep[];
  /** Parts whose seat required a real move (input was misplaced). */
  adjustedParts: string[];
  /** Final 12-float transform per part name, after seating. */
  finalTransforms: Record<string, number[]>;
  summary: string;
}

export interface SolveAssemblyOptions extends SeatSearchOptions {
  /** Force a specific anchor part by name. Default: the part with the most vertices. */
  anchorName?: string;
  /** |delta| above this (mm) marks a part as "adjusted". Default 0.5. */
  adjustThresholdMm?: number;
}

/** Apply a world-axis translation to a copy of a 12-float transform. */
function translateTransform(t: number[], axis: Axis, delta: number): number[] {
  const out = [...t];
  out[9 + AXIS_IDX[axis]] += delta;
  return out;
}

/**
 * Reconstruct an assembly by seating each part against those already placed.
 *
 * Does NOT mutate the input parts. Returns the per-step deltas and the final
 * transforms. Voxelizes only the placed-and-adjacent parts at each step.
 */
export function solveAssembly(
  parts: PartGeometry[],
  opts: SolveAssemblyOptions = {},
): AssemblySolution {
  const adjustThresh = opts.adjustThresholdMm ?? 0.5;
  const reach = (opts.searchRangeMm ?? SEAT_DEFAULTS.searchRangeMm) +
                (opts.marginMm ?? SEAT_DEFAULTS.marginMm) + 1;

  // Working copies with independent, mutable transforms.
  const work: PartGeometry[] = parts.map((p) => ({ ...p, transform: [...p.transform] }));
  const byName = new Map(work.map((p) => [p.name, p]));

  // Anchor: explicit, or the largest part (most stable reference).
  const anchor = opts.anchorName
    ? byName.get(opts.anchorName)
    : [...work].sort((a, b) => b.vertices.length - a.vertices.length)[0];
  if (!anchor) throw new Error(`Anchor part not found`);

  // Cheap adjacency graph from bounding-box proximity (no voxelization).
  const boxes = new Map(work.map((p) => [p.name, computeBBox3(worldVerts(p))]));
  const adjacent = (a: string, b: string) =>
    bboxesNear(boxes.get(a)!, boxes.get(b)!, reach);

  // BFS placement order from the anchor.
  const placed = new Set<string>([anchor.name]);
  const order: string[] = [anchor.name];
  const queue: string[] = [anchor.name];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const p of work) {
      if (placed.has(p.name)) continue;
      if (adjacent(cur, p.name)) {
        placed.add(p.name);
        order.push(p.name);
        queue.push(p.name);
      }
    }
  }
  // Any disconnected parts get appended (placed last, against everything).
  for (const p of work) if (!placed.has(p.name)) order.push(p.name);

  const steps: AssemblyStep[] = [];
  const settled = new Set<string>([anchor.name]);
  steps.push({
    part: anchor.name, order: 0, axis: "x", appliedDelta: 0,
    contactBefore: 0, contactAfter: 0, seated: true,
    notes: `Anchor part — placed at its authored position.`,
  });

  for (let i = 1; i < order.length; i++) {
    const name = order[i];
    const part = byName.get(name)!;
    const fixedPlaced = [...settled].map((n) => byName.get(n)!);
    const subset = [...fixedPlaced, part];

    const sug = suggestMate(subset, name, opts);
    const delta = sug.recommendedDelta;

    // Apply the seat translation to this part's working transform.
    if (Math.abs(delta) > 1e-9) {
      part.transform = translateTransform(part.transform, sug.axis, delta);
      boxes.set(name, computeBBox3(worldVerts(part)));
    }

    steps.push({
      part: name, order: i, axis: sug.axis, appliedDelta: delta,
      contactBefore: sug.contactAtCurrent, contactAfter: sug.contactAtSeat,
      seated: sug.seated, notes: sug.notes,
    });
    settled.add(name);
  }

  const adjustedParts = steps
    .filter((s) => Math.abs(s.appliedDelta) >= adjustThresh)
    .map((s) => s.part);

  const finalTransforms: Record<string, number[]> = {};
  for (const p of work) finalTransforms[p.name] = p.transform;

  const summary = adjustedParts.length === 0
    ? `Assembly walk complete — all ${order.length} parts seated at their authored positions (no adjustment needed).`
    : `Assembly walk complete — ${adjustedParts.length} part(s) needed adjustment: ` +
      adjustedParts.map((n) => {
        const s = steps.find((x) => x.part === n)!;
        return `${n} (${s.axis.toUpperCase()} ${s.appliedDelta > 0 ? "+" : ""}${s.appliedDelta.toFixed(2)}mm)`;
      }).join(", ") + ".";

  return { anchor: anchor.name, steps, adjustedParts, finalTransforms, summary };
}

// ── 3MF loading ───────────────────────────────────────────────────────────────

/** Read all files from a 3MF zip into memory */
async function read3mfEntries(filePath: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  const tmpDir = join("/tmp", `maisie-mate-${Date.now()}`);
  await Bun.spawn(["mkdir", "-p", tmpDir]).exited;
  await Bun.spawn(["unzip", "-o", "-q", filePath, "-d", tmpDir]).exited;

  const findProc = Bun.spawn(["find", ".", "-type", "f"], { cwd: tmpDir, stdout: "pipe" });
  const findOut = await new Response(findProc.stdout).text();
  await findProc.exited;

  for (const rel of findOut.trim().split("\n").filter(Boolean)) {
    const clean = rel.replace(/^\.\//, "");
    try {
      const buf = await readFile(join(tmpDir, clean));
      entries.set(clean, new TextDecoder().decode(buf));
    } catch { /* skip */ }
  }

  await Bun.spawn(["rm", "-rf", tmpDir]).exited;
  return entries;
}

function parseVerticesAndFaces(xml: string): { vertices: Vec3[]; faces: Tri[] } | null {
  const vertices: Vec3[] = [];
  const vertexRe = /<(?:\w+:)?vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"/g;
  let m;
  while ((m = vertexRe.exec(xml)) !== null) {
    vertices.push({ x: parseFloat(m[1]), y: parseFloat(m[2]), z: parseFloat(m[3]) });
  }

  const faces: Tri[] = [];
  const triRe = /<(?:\w+:)?triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"/g;
  while ((m = triRe.exec(xml)) !== null) {
    faces.push({ v1: parseInt(m[1]), v2: parseInt(m[2]), v3: parseInt(m[3]) });
  }

  return vertices.length > 0 && faces.length > 0 ? { vertices, faces } : null;
}

/**
 * Load all parts from a 3MF file as PartGeometry objects, using the assembled
 * transforms from model_settings.config (falling back to build-item transforms).
 */
export async function loadPartsFromThreeMf(filePath: string): Promise<PartGeometry[]> {
  const entries = await read3mfEntries(filePath);

  const rootXml = entries.get("3D/3dmodel.model");
  if (!rootXml) throw new Error("No root 3D model found in 3MF");

  const settingsXml = entries.get("Metadata/model_settings.config") ?? "";

  // Parse build items: item index → { objectId, transform }
  const buildItems = new Map<number, { objectId: number; transform: number[] }>();
  const itemRe = /<item\s+objectid="(\d+)"[^>]*?(?:transform="([^"]*)")?[^>]*?\/>/g;
  let idx = 0, im;
  while ((im = itemRe.exec(rootXml)) !== null) {
    buildItems.set(idx++, {
      objectId: parseInt(im[1]),
      transform: (im[2] ?? "1 0 0 0 1 0 0 0 1 0 0 0").split(/\s+/).map(Number),
    });
  }

  // Parse assemble transforms
  const assembleItems = new Map<number, number[]>();
  const assembleBlock = settingsXml.match(/<assemble>([\s\S]*?)<\/assemble>/);
  if (assembleBlock) {
    const aiRe = /<assemble_item\s+object_id="(\d+)"[^>]*?transform="([^"]+)"/g;
    let am;
    while ((am = aiRe.exec(assembleBlock[1])) !== null) {
      assembleItems.set(parseInt(am[1]), am[2].split(/\s+/).map(Number));
    }
  }

  // Parse part names from settings
  const partNames = new Map<string, string>();
  const objSettingsRe = /<object\s+id="(\d+)">([\s\S]*?)<\/object>/g;
  let om;
  while ((om = objSettingsRe.exec(settingsXml)) !== null) {
    const nameM = om[2].match(/<metadata\s+key="name"\s+value="([^"]+)"/);
    const partM = om[2].match(/<part\s+id="(\d+)"/);
    if (nameM && partM) partNames.set(partM[1], nameM[1]);
  }

  // Parse component references (objectId → component files)
  const componentMap = new Map<number, { path: string; transform: number[] }[]>();
  const objectRe = /<object\s+id="(\d+)"[^>]*>([\s\S]*?)<\/object>/g;
  let xm;
  while ((xm = objectRe.exec(rootXml)) !== null) {
    const oid = parseInt(xm[1]);
    const body = xm[2];
    const comps: { path: string; transform: number[] }[] = [];
    const compRe = /p:path="([^"]+)"[^>]*?(?:transform="([^"]*)")?[^>]*?\/>/g;
    let cm;
    while ((cm = compRe.exec(body)) !== null) {
      comps.push({
        path: cm[1].replace(/^\//, ""),
        transform: (cm[2] ?? "1 0 0 0 1 0 0 0 1 0 0 0").split(/\s+/).map(Number),
      });
    }
    if (comps.length > 0) componentMap.set(oid, comps);
  }

  // Assemble PartGeometry list
  const parts: PartGeometry[] = [];
  for (const [, item] of buildItems) {
    const comps = componentMap.get(item.objectId);
    if (!comps) continue;

    for (const comp of comps) {
      const xml = entries.get(comp.path);
      if (!xml) continue;
      const mesh = parseVerticesAndFaces(xml);
      if (!mesh) continue;

      const leafIdM = xml.match(/<(?:\w+:)?object[^>]+id="(\d+)"/);
      const leafId = leafIdM?.[1] ?? "";
      const name =
        partNames.get(leafId) ??
        comp.path.split("/").pop()?.replace(".model", "") ??
        `part_${parts.length}`;

      const transform = assembleItems.get(item.objectId) ?? item.transform;

      parts.push({ name, vertices: mesh.vertices, faces: mesh.faces, transform });
    }
  }

  return parts;
}

/**
 * Full assembly mate analysis for a 3MF file.
 *
 * Checks every pair of parts for interface fit and returns a structured report
 * suitable for display, logging, and regression testing.
 */
export async function analyzeAssemblyMates(
  threeMfPath: string,
  opts: AnalyzeOptions = {},
): Promise<MateAnalysis> {
  const o = { ...DEFAULTS, ...opts };
  const parts = await loadPartsFromThreeMf(threeMfPath);

  // Pre-compute world bboxes for summary
  const partMeta = parts.map((p) => ({
    name: p.name,
    bboxWorld: computeBBox3(worldVerts(p)),
  }));

  // Analyze all pairs (pairwise, no assembly context yet)
  const rawInterfaces: InterfaceReport[] = [];
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const report = analyzePartPair(parts[i], parts[j], o);
      if (report.gapType !== "no-interface") {
        rawInterfaces.push(report);
      }
    }
  }

  // ── Context-aware filtering ───────────────────────────────────────────────
  // Pairwise analysis flags uncovered zones that are actually filled by a third
  // part — e.g., object_2 extends past object_6's right edge, but object_7 sits
  // there, so it is not a real open gap. Filter those out and reclassify.
  const interfaces: InterfaceReport[] = rawInterfaces.map((r) => {
    const [p1, p2] = PERP[r.interfaceAxis];
    const perpAxes: [Axis, Axis] = [p1, p2];

    const bboxes = partMeta.map((p) => ({ name: p.name, bbox: p.bboxWorld }));
    const filteredByB = r.uncoveredByB.filter(
      (z) => !isZoneCoveredByThirdParty(z, r.interfaceAxis, r.interfacePosition, perpAxes, bboxes, r.partA, r.partB),
    );
    const filteredByA = r.uncoveredByA.filter(
      (z) => !isZoneCoveredByThirdParty(z, r.interfaceAxis, r.interfacePosition, perpAxes, bboxes, r.partA, r.partB),
    );

    if (filteredByB.length === r.uncoveredByB.length && filteredByA.length === r.uncoveredByA.length) {
      return r; // nothing filtered — return as-is
    }

    // Reclassify with the filtered zone lists
    const updated = { ...r, uncoveredByB: filteredByB, uncoveredByA: filteredByA };
    const reclassified = classifyAndPrescribe(updated, o);
    return { ...updated, ...reclassified };
  });

  const openGaps = interfaces.filter((r) => r.maxGapMm > o.closedThresholdMm);

  const summary = openGaps.length === 0
    ? `All ${interfaces.length} interface(s) closed — model is mating correctly.`
    : `${openGaps.length} open gap(s) of ${interfaces.length} interface(s). ` +
      `Largest: ${Math.max(...openGaps.map((g) => g.maxGapMm)).toFixed(1)} mm ` +
      `between ${openGaps[0].partA} and ${openGaps[0].partB}.`;

  return {
    filePath: threeMfPath,
    analyzedAt: new Date().toISOString(),
    partCount: parts.length,
    parts: partMeta,
    interfaces,
    openGaps,
    summary,
  };
}
