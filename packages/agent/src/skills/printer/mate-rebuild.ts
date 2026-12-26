/**
 * mate-rebuild.ts — rebuild a 3MF assembly's part placements from scratch using
 * the assembly-discovery tool (solveAssembly), then write the discovered
 * transforms back into the file.
 *
 * This is the write-back counterpart to mate-analysis.ts/solveAssembly: rather
 * than manually patching a transform, every part's assembled position is
 * (re)determined by the contact-based seat finder, anchored on the most stable
 * part, and the result is persisted into the 3MF's assemble_item (and matching
 * build item) transforms.
 *
 * The original file is archived before any in-place write.
 */

import { join } from "path";
import { readFile, writeFile, mkdir, copyFile, rm } from "fs/promises";
import { existsSync } from "fs";
import {
  loadPartsFromThreeMf,
  solveAssembly,
  type SolveAssemblyOptions,
  type AssemblySolution,
} from "./mate-analysis";

export interface RebuildResult {
  solution: AssemblySolution;
  outputPath: string;
  /** Part names whose transform was written (those that moved). */
  written: string[];
  archivedTo?: string;
}

/**
 * Map each part NAME to the top-level build-item objectId that positions it.
 * This is the id used by both <item objectid="…"> (build/plate) and
 * <assemble_item object_id="…"> (assembled pose).
 */
async function mapNamesToObjectIds(filePath: string): Promise<Map<string, number>> {
  const tmpDir = join("/tmp", `maisie-rebuild-map-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });
  await Bun.spawn(["unzip", "-o", "-q", filePath, "-d", tmpDir]).exited;

  const rootXml = new TextDecoder().decode(await readFile(join(tmpDir, "3D/3dmodel.model")));
  let settingsXml = "";
  try {
    settingsXml = new TextDecoder().decode(await readFile(join(tmpDir, "Metadata/model_settings.config")));
  } catch { /* no settings */ }

  // Build items in order: objectId
  const buildObjectIds: number[] = [];
  const itemRe = /<item\s+objectid="(\d+)"/g;
  let im;
  while ((im = itemRe.exec(rootXml)) !== null) buildObjectIds.push(parseInt(im[1]));

  // objectId → first component leaf path
  const componentLeaf = new Map<number, string>();
  const objectRe = /<object\s+id="(\d+)"[^>]*>([\s\S]*?)<\/object>/g;
  let om;
  while ((om = objectRe.exec(rootXml)) !== null) {
    const oid = parseInt(om[1]);
    const pm = om[2].match(/p:path="([^"]+)"/);
    if (pm) componentLeaf.set(oid, pm[1].replace(/^\//, ""));
  }

  // leaf part id → name (from settings)
  const partNames = new Map<string, string>();
  const settingsObjRe = /<object\s+id="(\d+)">([\s\S]*?)<\/object>/g;
  let sm;
  while ((sm = settingsObjRe.exec(settingsXml)) !== null) {
    const nameM = sm[2].match(/<metadata\s+key="name"\s+value="([^"]+)"/);
    const partM = sm[2].match(/<part\s+id="(\d+)"/);
    if (nameM && partM) partNames.set(partM[1], nameM[1]);
  }

  const nameToId = new Map<string, number>();
  for (const objectId of buildObjectIds) {
    const leafPath = componentLeaf.get(objectId);
    if (!leafPath) continue;
    let name = leafPath.split("/").pop()?.replace(".model", "") ?? "";
    try {
      const leafXml = new TextDecoder().decode(await readFile(join(tmpDir, leafPath)));
      const leafIdM = leafXml.match(/<(?:\w+:)?object[^>]+id="(\d+)"/);
      if (leafIdM) name = partNames.get(leafIdM[1]) ?? name;
    } catch { /* keep stem name */ }
    nameToId.set(name, objectId);
  }

  await rm(tmpDir, { recursive: true, force: true });
  return nameToId;
}

/** Format a 12-float transform for the 3MF attribute. */
function formatTransform(t: number[]): string {
  return t.map((v) => {
    // Keep integers clean, otherwise full double precision.
    if (Number.isInteger(v)) return String(v);
    return String(v);
  }).join(" ");
}

/**
 * Write assembled transforms back into a 3MF for the given parts.
 * Updates both <assemble_item> (assembled pose) and <item> (build/plate) for each
 * objectId so the two stay consistent, matching this file's original convention.
 */
async function writeTransforms(
  srcPath: string,
  transformsByName: Record<string, number[]>,
  nameToId: Map<string, number>,
  outPath: string,
): Promise<string[]> {
  const tmpDir = join("/tmp", `maisie-rebuild-write-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });
  await Bun.spawn(["unzip", "-o", "-q", srcPath, "-d", tmpDir]).exited;

  const rootPath = join(tmpDir, "3D/3dmodel.model");
  const settingsPath = join(tmpDir, "Metadata/model_settings.config");
  let rootXml = new TextDecoder().decode(await readFile(rootPath));
  let settingsXml = existsSync(settingsPath)
    ? new TextDecoder().decode(await readFile(settingsPath))
    : "";

  const written: string[] = [];
  for (const [name, transform] of Object.entries(transformsByName)) {
    const oid = nameToId.get(name);
    if (oid === undefined) continue;
    const tStr = formatTransform(transform);

    // Build item: <item objectid="OID" ... transform="...">
    rootXml = rootXml.replace(
      new RegExp(`(<item\\s+objectid="${oid}"[^>]*?transform=")([^"]*)(")`),
      (_m, a, _t, c) => `${a}${tStr}${c}`,
    );
    // Assemble item: <assemble_item object_id="OID" ... transform="...">
    if (settingsXml) {
      settingsXml = settingsXml.replace(
        new RegExp(`(<assemble_item\\s+object_id="${oid}"[^>]*?transform=")([^"]*)(")`),
        (_m, a, _t, c) => `${a}${tStr}${c}`,
      );
    }
    written.push(name);
  }

  await writeFile(rootPath, rootXml);
  if (settingsXml) await writeFile(settingsPath, settingsXml);

  if (existsSync(outPath)) await rm(outPath);
  await Bun.spawn(["zip", "-r", outPath, "."], { cwd: tmpDir }).exited;
  await rm(tmpDir, { recursive: true, force: true });

  return written;
}

async function archiveOriginal(filePath: string): Promise<string> {
  const archiveDir = join(
    "/Volumes/Shared/3D Printing/_Repair Archive",
    new Date().toISOString().slice(0, 10),
  );
  await mkdir(archiveDir, { recursive: true });
  const dest = join(archiveDir, `${filePath.split("/").pop()!}.bak-rebuild-${Date.now()}`);
  await copyFile(filePath, dest);
  return dest;
}

/**
 * Rebuild a 3MF assembly's placements entirely via the discovery tool.
 *
 * Loads the parts, runs solveAssembly (anchor + contact-based seating of every
 * other part), and writes the discovered transforms back into the file. Only
 * parts that actually moved are rewritten — unchanged parts confirm the tool
 * agrees with their existing position.
 *
 * @param srcPath    Source 3MF (the positions to rebuild from).
 * @param outPath    Destination. Defaults to srcPath (archived first).
 */
export async function rebuildAssembly(
  srcPath: string,
  outPath?: string,
  opts: SolveAssemblyOptions = {},
): Promise<RebuildResult> {
  const dest = outPath ?? srcPath;

  const parts = await loadPartsFromThreeMf(srcPath);
  const solution = solveAssembly(parts, opts);

  // Only persist parts the tool actually repositioned (others keep exact strings).
  const moved: Record<string, number[]> = {};
  for (const step of solution.steps) {
    if (Math.abs(step.appliedDelta) > 1e-9) {
      moved[step.part] = solution.finalTransforms[step.part];
    }
  }

  const nameToId = await mapNamesToObjectIds(srcPath);

  let archivedTo: string | undefined;
  if (dest === srcPath) archivedTo = await archiveOriginal(srcPath);

  const written = await writeTransforms(srcPath, moved, nameToId, dest);

  return { solution, outputPath: dest, written, archivedTo };
}
