/**
 * mate-fix.ts — apply a Blender-headless geometry extension to close a
 * coverage-mismatch gap identified by mate-analysis.ts.
 *
 * Flow:
 *   1. Load the 3MF and locate the two parts.
 *   2. Write each part as a world-space STL (transform baked in) for Blender.
 *   3. Run blender-close-mate-gap.py — it extends the recessed part's boundary.
 *   4. The fixed STL comes back in world space. Invert the original transform to
 *      recover local-space coordinates, then write a corrected object .model file
 *      back into the 3MF zip.
 *   5. Archive the original before any in-place write.
 *
 * Coordinate note: 3MF object files store vertices in LOCAL space; the build-item
 * transform positions the part in the assembled scene. Since the thunderhawk
 * transforms are pure translations (rotation ≈ identity), local ↔ world is
 * just add/subtract the translation vector. For meshes with non-trivial
 * rotations a proper matrix inverse is needed — that is left as a TODO.
 */

import { join } from "path";
import { readFile, writeFile, mkdir, copyFile, rm } from "fs/promises";
import { existsSync } from "fs";
import { loadPartsFromThreeMf, applyTransform, type PartGeometry } from "./mate-analysis";

const BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender";
// Resolved relative to this file at runtime so it works in both dev and Docker
const SCRIPT = new URL("../../../../scripts/blender-close-mate-gap.py", import.meta.url).pathname;

// ── Types ─────────────────────────────────────────────────────────────────────

export interface MateFixSpec {
  /** Source 3MF (NAS path or local path) */
  threeMfPath: string;
  /** Name of the part that needs its geometry extended */
  fixPartName: string;
  /** Name of the reference part whose boundary we're trying to match */
  refPartName: string;
  interfaceAxis: "x" | "y" | "z";
  /** World-space interface plane position (mm) */
  interfacePosition: number;
  /** Start of uncovered zone on perp-axis-2 (where fix part currently ends) */
  gapMin: number;
  /** End of uncovered zone on perp-axis-2 (where ref part ends — our target) */
  gapMax: number;
  /** Write output here; omit to overwrite source in-place (original archived first) */
  outputPath?: string;
}

export interface FixResult {
  success: boolean;
  fixPartName: string;
  inputPath: string;
  outputPath: string;
  /** How much geometry was added (gapMax - gapMin in mm) */
  extendedMm: number;
  blenderLog: string;
  error?: string;
}

// ── STL helpers ───────────────────────────────────────────────────────────────

/** Write a part's geometry as binary STL in WORLD space (transform baked in). */
async function writeWorldStl(part: PartGeometry, outPath: string): Promise<void> {
  const worldVerts = part.vertices.map((v) => applyTransform(v, part.transform));
  const nf = part.faces.length;
  const buf = new ArrayBuffer(80 + 4 + nf * 50);
  const dv = new DataView(buf);

  // Header: embed part name for traceability
  const hdr = `mate-fix world-stl: ${part.name}`;
  for (let i = 0; i < Math.min(hdr.length, 80); i++) dv.setUint8(i, hdr.charCodeAt(i));
  dv.setUint32(80, nf, true);

  let off = 84;
  for (const f of part.faces) {
    const v0 = worldVerts[f.v1], v1 = worldVerts[f.v2], v2 = worldVerts[f.v3];
    if (!v0 || !v1 || !v2) { off += 50; continue; }

    const e1x = v1.x - v0.x, e1y = v1.y - v0.y, e1z = v1.z - v0.z;
    const e2x = v2.x - v0.x, e2y = v2.y - v0.y, e2z = v2.z - v0.z;
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= len; ny /= len; nz /= len;

    dv.setFloat32(off, nx, true); off += 4;
    dv.setFloat32(off, ny, true); off += 4;
    dv.setFloat32(off, nz, true); off += 4;
    for (const v of [v0, v1, v2]) {
      dv.setFloat32(off, v.x, true); off += 4;
      dv.setFloat32(off, v.y, true); off += 4;
      dv.setFloat32(off, v.z, true); off += 4;
    }
    dv.setUint16(off, 0, true); off += 2;
  }

  await writeFile(outPath, new Uint8Array(buf));
}

/**
 * Parse a binary STL buffer into vertex+triangle arrays.
 * Returns world-space vertex coords (as stored in the STL).
 */
function parseStl(buf: Uint8Array): { verts: [number, number, number][]; tris: [number, number, number][] } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 80;
  const n = dv.getUint32(off, true); off += 4;

  const verts: [number, number, number][] = [];
  const tris: [number, number, number][] = [];
  const vmap = new Map<string, number>();

  const addV = (x: number, y: number, z: number) => {
    const k = `${x.toFixed(5)},${y.toFixed(5)},${z.toFixed(5)}`;
    const existing = vmap.get(k);
    if (existing !== undefined) return existing;
    const idx = verts.length;
    verts.push([x, y, z]);
    vmap.set(k, idx);
    return idx;
  };

  for (let i = 0; i < n; i++) {
    off += 12; // skip normal
    const ax = dv.getFloat32(off, true), ay = dv.getFloat32(off + 4, true), az = dv.getFloat32(off + 8, true); off += 12;
    const bx = dv.getFloat32(off, true), by = dv.getFloat32(off + 4, true), bz = dv.getFloat32(off + 8, true); off += 12;
    const cx = dv.getFloat32(off, true), cy = dv.getFloat32(off + 4, true), cz = dv.getFloat32(off + 8, true); off += 12;
    off += 2;
    tris.push([addV(ax, ay, az), addV(bx, by, bz), addV(cx, cy, cz)]);
  }
  return { verts, tris };
}

/** Invert a 12-float 3MF transform (row-major 3x3 + translation). */
function invertTransform(t: number[]): number[] {
  // Rotation part R (row-major 3×3) and translation T.
  // Inverse: R^T (transpose) and -R^T * T.
  const R = [
    [t[0], t[1], t[2]],
    [t[3], t[4], t[5]],
    [t[6], t[7], t[8]],
  ] as const;
  const T = [t[9], t[10], t[11]];

  // R^T
  const Rt = [
    R[0][0], R[1][0], R[2][0],
    R[0][1], R[1][1], R[2][1],
    R[0][2], R[1][2], R[2][2],
  ];

  // -R^T * T
  const tx = -(Rt[0] * T[0] + Rt[1] * T[1] + Rt[2] * T[2]);
  const ty = -(Rt[3] * T[0] + Rt[4] * T[1] + Rt[5] * T[2]);
  const tz = -(Rt[6] * T[0] + Rt[7] * T[1] + Rt[8] * T[2]);

  return [...Rt, tx, ty, tz];
}

/**
 * Convert a world-space STL (Blender output) back to local space by applying
 * the inverse of the part's assembled transform, then emit 3MF object XML.
 */
function worldStlToObjectXml(
  stlBuf: Uint8Array,
  partName: string,
  worldTransform: number[],
): string {
  const { verts: worldVerts, tris } = parseStl(stlBuf);
  const inv = invertTransform(worldTransform);

  const localVerts = worldVerts.map(([x, y, z]) => {
    // applyTransform for a plain triple
    return [
      inv[0] * x + inv[1] * y + inv[2] * z + inv[9],
      inv[3] * x + inv[4] * y + inv[5] * z + inv[10],
      inv[6] * x + inv[7] * y + inv[8] * z + inv[11],
    ] as [number, number, number];
  });

  const vXml = localVerts.map(([x, y, z]) =>
    `      <vertex x="${x.toFixed(6)}" y="${y.toFixed(6)}" z="${z.toFixed(6)}"/>`
  ).join("\n");

  const tXml = tris.map(([a, b, c]) =>
    `      <triangle v1="${a}" v2="${b}" v3="${c}"/>`
  ).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US"
  xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" name="${partName}" type="model">
      <mesh>
        <vertices>
${vXml}
        </vertices>
        <triangles>
${tXml}
        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
  </build>
</model>`;
}

// ── 3MF re-packing ────────────────────────────────────────────────────────────

/**
 * Replace one object file inside a 3MF zip with new XML, writing the result to
 * outputPath. All other files in the archive are preserved unchanged.
 */
async function repatchThreeMf(
  sourcePath: string,
  objectFileName: string, // e.g. "object_7"
  newObjectXml: string,
  outputPath: string,
): Promise<void> {
  const tmpDir = join("/tmp", `maisie-repack-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });

  // Extract existing 3MF
  await Bun.spawn(["unzip", "-o", "-q", sourcePath, "-d", tmpDir]).exited;

  // Write replacement object file
  const objPath = join(tmpDir, `3D/Objects/${objectFileName}.model`);
  await writeFile(objPath, newObjectXml);

  // Repack (overwriting destination)
  if (existsSync(outputPath)) {
    await rm(outputPath);
  }
  const zipProc = Bun.spawn(["zip", "-r", outputPath, "."], { cwd: tmpDir });
  await zipProc.exited;

  await rm(tmpDir, { recursive: true });
}

// ── Archive ───────────────────────────────────────────────────────────────────

async function archiveOriginal(filePath: string): Promise<void> {
  const archiveDir = join(
    "/Volumes/Shared/3D Printing/_Repair Archive",
    new Date().toISOString().slice(0, 10),
  );
  await mkdir(archiveDir, { recursive: true });
  const fname = filePath.split("/").pop()!;
  await copyFile(filePath, join(archiveDir, `${fname}.bak-${Date.now()}`));
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Apply the Blender-headless gap-closing fix to a single mating interface.
 *
 * The original 3MF is archived before any in-place write.
 * Run analyzeAssemblyMates() on the output path to confirm the gap is closed.
 */
export async function applyMateFix(spec: MateFixSpec): Promise<FixResult> {
  const outputPath = spec.outputPath ?? spec.threeMfPath;
  const tmpDir = join("/tmp", `maisie-mate-fix-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });

  let blenderLog = "";

  try {
    // 1. Load parts and extract world-space STLs
    const parts = await loadPartsFromThreeMf(spec.threeMfPath);
    const fixPart = parts.find((p) => p.name === spec.fixPartName);
    const refPart = parts.find((p) => p.name === spec.refPartName);

    if (!fixPart) throw new Error(`Fix part "${spec.fixPartName}" not found`);
    if (!refPart) throw new Error(`Ref part "${spec.refPartName}" not found`);

    const stlFix = join(tmpDir, `${spec.fixPartName}.stl`);
    const stlRef = join(tmpDir, `${spec.refPartName}.stl`);
    const stlOut = join(tmpDir, `${spec.fixPartName}_fixed.stl`);

    await writeWorldStl(fixPart, stlFix);
    await writeWorldStl(refPart, stlRef);

    // 2. Run Blender
    const args = [
      "--background", "--python", SCRIPT, "--",
      "--part-a", stlRef,    // partA = reference (the one we're matching)
      "--part-b", stlFix,    // partB = the one to extend
      "--output", stlOut,
      "--axis", spec.interfaceAxis,
      "--position", String(spec.interfacePosition),
      "--gap-min", String(spec.gapMin),
      "--gap-max", String(spec.gapMax),
    ];

    const proc = Bun.spawn([BLENDER, ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    blenderLog = out + err;

    if (!existsSync(stlOut)) {
      return { success: false, fixPartName: spec.fixPartName, inputPath: spec.threeMfPath,
               outputPath, extendedMm: 0, blenderLog, error: "Blender produced no output STL" };
    }

    // 3. Convert fixed world-space STL back to local-space 3MF object XML
    const fixedStlBuf = new Uint8Array(await readFile(stlOut));
    const objectXml = worldStlToObjectXml(fixedStlBuf, spec.fixPartName, fixPart.transform);

    // 4. Archive original if writing in-place, then repack
    if (outputPath === spec.threeMfPath) {
      await archiveOriginal(spec.threeMfPath);
    }

    await repatchThreeMf(spec.threeMfPath, spec.fixPartName, objectXml, outputPath);

    return {
      success: true,
      fixPartName: spec.fixPartName,
      inputPath: spec.threeMfPath,
      outputPath,
      extendedMm: spec.gapMax - spec.gapMin,
      blenderLog,
    };
  } catch (err) {
    return {
      success: false,
      fixPartName: spec.fixPartName,
      inputPath: spec.threeMfPath,
      outputPath,
      extendedMm: 0,
      blenderLog,
      error: String(err),
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}
