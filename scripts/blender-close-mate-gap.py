"""
blender-close-mate-gap.py — close a coverage-mismatch gap between two mating
parts of a 3MF assembly by extending the facing geometry of the recessed part.

The script takes two STLs (partA and partB, both in their world/assembled
coordinates), identifies the interface plane, finds the exposed boundary edges
on partB's interface face that are not matched by partA, and extrudes the
boundary loop to close the gap.

Usage (headless):
  /Applications/Blender.app/Contents/MacOS/Blender \
    --background --python scripts/blender-close-mate-gap.py -- \
    --part-a   <path/to/partA.stl>  \
    --part-b   <path/to/partB.stl>  \
    --output   <path/to/partB_fixed.stl> \
    --axis     x                    \    # interface axis (x/y/z)
    --position 184.75               \    # interface plane position in world coords (mm)
    --gap-min  20.63                \    # min of gap zone along perpendicular axis 2
    --gap-max  28.35                     # max of gap zone along perpendicular axis 2
    [--epsilon  2.0]                     # face-selection tolerance (mm, default 2.0)
    [--dry-run]                          # analyse only; do not write output

The script operates on partB (the recessed part that needs extending).
It locates boundary edges on partB's interface face inside the gap zone,
then extrudes those edges to the target position (gap-max along axis 2).

Coordinate convention: world-space millimetres, 3MF Z-up.
"""

import bpy
import bmesh
import sys
import os
import math
import json
import argparse


# ── Argument parsing ──────────────────────────────────────────────────────────

def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1:]
    else:
        argv = []

    p = argparse.ArgumentParser()
    p.add_argument("--part-a",   required=True)
    p.add_argument("--part-b",   required=True)
    p.add_argument("--output",   required=True)
    p.add_argument("--axis",     required=True, choices=["x", "y", "z"])
    p.add_argument("--position", required=True, type=float,
                   help="Interface plane position in world mm along --axis")
    p.add_argument("--gap-min",  required=True, type=float,
                   help="Start of gap zone on perp-axis-2 (the one to extend toward)")
    p.add_argument("--gap-max",  required=True, type=float,
                   help="End of gap zone on perp-axis-2 (target position for extrusion)")
    p.add_argument("--epsilon",  type=float, default=2.0,
                   help="Tolerance for selecting interface faces (mm)")
    p.add_argument("--dry-run",  action="store_true")
    return p.parse_args(argv)


# ── Blender helpers ───────────────────────────────────────────────────────────

AXIS_IDX = {"x": 0, "y": 1, "z": 2}
PERP = {
    "x": ("y", "z"),
    "y": ("x", "z"),
    "z": ("x", "y"),
}


def import_stl(path: str):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.stl_import(filepath=path)
    obj = bpy.context.selected_objects[0]
    bpy.context.view_layer.objects.active = obj
    return obj


def export_stl(obj, path: str):
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.wm.stl_export(
        filepath=path,
        export_selected_objects=True,
        ascii_format=False,
    )


# ── Geometry analysis ─────────────────────────────────────────────────────────

def get_vertex_coords(obj):
    """Return world-space coordinates of all mesh vertices as a list of tuples."""
    mat = obj.matrix_world
    return [mat @ v.co for v in obj.data.vertices]


def analyze_interface(obj, axis: str, position: float, epsilon: float) -> dict:
    """
    Find interface faces of `obj` at `position` ± epsilon along `axis`.
    Returns a dict with coverage info.
    """
    axis_i = AXIS_IDX[axis]
    p1, p2 = PERP[axis]
    p1_i, p2_i = AXIS_IDX[p1], AXIS_IDX[p2]

    wcoords = get_vertex_coords(obj)

    # Find faces whose centroid is within epsilon of the interface position
    # AND whose normal has a significant component along the axis
    interface_faces = []
    for poly in obj.data.polygons:
        centroid = sum((wcoords[vi] for vi in poly.vertices),
                       start=type(wcoords[0])((0, 0, 0))) / len(poly.vertices)
        if abs(centroid[axis_i] - position) > epsilon:
            continue
        # normal in object space → world space
        world_normal = obj.matrix_world.to_3x3() @ poly.normal
        if abs(world_normal[axis_i]) < 0.25:
            continue
        interface_faces.append(poly.index)

    if not interface_faces:
        return {"face_count": 0, "p2_min": None, "p2_max": None}

    p2_vals = []
    for fi in interface_faces:
        poly = obj.data.polygons[fi]
        for vi in poly.vertices:
            p2_vals.append(wcoords[vi][p2_i])

    return {
        "face_count": len(interface_faces),
        "p2_min": min(p2_vals),
        "p2_max": max(p2_vals),
        "face_indices": interface_faces,
    }


# ── Gap-closing operation ─────────────────────────────────────────────────────

def close_gap(obj, axis: str, position: float,
              gap_min: float, gap_max: float, epsilon: float) -> dict:
    """
    Extend partB's interface face to fill the gap_min → gap_max zone.

    The part is a CLOSED solid — there are no boundary (open) edges at the
    interface. Instead we find the TOP SEAM edges of the interface face region:
    edges that belong to at least one interface face AND whose perp-axis-2
    midpoint is at approximately gap_min. These are the transition edges between
    the interface face and whatever geometry is above it. Extruding them along
    perp-axis-2 toward gap_max creates a new face that closes the visual gap.

    Strategy:
      1. Identify all faces on the interface (axis ≈ position, |normal[axis]| ≥ 0.25).
      2. Among all edges of those faces, select ones whose p2 midpoint ≈ gap_min
         (top seam of the current interface extent).
      3. Extrude those edges toward gap_max along perp-axis-2.
      4. Merge doubles, recalculate normals.
    """
    axis_i = AXIS_IDX[axis]
    p1, p2 = PERP[axis]
    p2_i = AXIS_IDX[p2]
    extrude_delta = gap_max - gap_min

    bpy.ops.object.mode_set(mode="EDIT")
    bm = bmesh.from_edit_mesh(obj.data)
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    wmat = obj.matrix_world

    # ── Step 1: Identify interface face indices ────────────────────────────────
    interface_face_ids = set()
    for face in bm.faces:
        wc = wmat @ face.calc_center_median()
        if abs(wc[axis_i] - position) > epsilon:
            continue
        wn = (wmat.to_3x3() @ face.normal).normalized()
        if abs(wn[axis_i]) < 0.25:
            continue
        interface_face_ids.add(face.index)

    if not interface_face_ids:
        bpy.ops.object.mode_set(mode="OBJECT")
        return {"gap_edges_found": 0, "extended": False,
                "message": f"No interface faces found at {axis}={position:.2f} ± {epsilon:.1f} mm."}

    print(f"[mate-gap]   interface faces on partB: {len(interface_face_ids)}")

    # ── Step 2: Find top-seam edges ────────────────────────────────────────────
    # An edge is a top-seam edge if:
    #   a) Both verts are within epsilon of the interface plane (axis ≈ position).
    #   b) The edge's p2 midpoint is within 2×epsilon of gap_min
    #      (i.e. it sits at the top of the current interface face region).
    #   c) At least one adjacent face is an interface face.
    seam_edges = []
    for edge in bm.edges:
        v0w = wmat @ edge.verts[0].co
        v1w = wmat @ edge.verts[1].co

        # a) Both verts near the interface plane
        if abs(v0w[axis_i] - position) > epsilon * 2.0:
            continue
        if abs(v1w[axis_i] - position) > epsilon * 2.0:
            continue

        # b) Edge p2 midpoint near gap_min
        mid_p2 = (v0w[p2_i] + v1w[p2_i]) / 2.0
        if abs(mid_p2 - gap_min) > epsilon * 2.0:
            continue

        # c) Adjacent to at least one interface face
        if not any(f.index in interface_face_ids for f in edge.link_faces):
            continue

        seam_edges.append(edge)

    bpy.ops.mesh.select_all(action="DESELECT")

    if not seam_edges:
        bpy.ops.object.mode_set(mode="OBJECT")
        return {"gap_edges_found": 0, "extended": False,
                "message": f"No top-seam edges found at p2≈{gap_min:.2f} on interface faces."}

    print(f"[mate-gap]   top-seam edges: {len(seam_edges)}")

    # ── Step 3: Select seam edges and extrude toward gap_max ──────────────────
    for edge in seam_edges:
        edge.select = True
    bmesh.update_edit_mesh(obj.data)
    bpy.ops.mesh.select_mode(type='EDGE')

    bpy.ops.mesh.extrude_edges_move(
        TRANSFORM_OT_translate={
            "value": (
                extrude_delta if p2 == "x" else 0,
                extrude_delta if p2 == "y" else 0,
                extrude_delta if p2 == "z" else 0,
            )
        }
    )

    # ── Step 4: Clean up ───────────────────────────────────────────────────────
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.remove_doubles(threshold=0.01)
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")

    return {
        "gap_edges_found": len(seam_edges),
        "extended": True,
        "extrude_delta_mm": round(extrude_delta, 3),
        "message": f"Extruded {len(seam_edges)} seam edge(s) by {extrude_delta:.2f} mm along +{p2.upper()}.",
    }


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    args = parse_args()

    print(f"\n[mate-gap] part_a={args.part_a}")
    print(f"[mate-gap] part_b={args.part_b}")
    print(f"[mate-gap] axis={args.axis}  position={args.position}  gap=[{args.gap_min}, {args.gap_max}]")
    print(f"[mate-gap] epsilon={args.epsilon}  dry_run={args.dry_run}\n")

    # ── Analyse partA (reference — what we need to match) ──────────────────────
    obj_a = import_stl(args.part_a)
    info_a = analyze_interface(obj_a, args.axis, args.position, args.epsilon)
    print(f"[mate-gap] partA interface: {info_a['face_count']} faces, "
          f"p2=[{info_a.get('p2_min'):.2f}, {info_a.get('p2_max'):.2f}]")

    # ── Analyse partB (the one to fix) ─────────────────────────────────────────
    obj_b = import_stl(args.part_b)
    info_b = analyze_interface(obj_b, args.axis, args.position, args.epsilon)
    print(f"[mate-gap] partB interface: {info_b['face_count']} faces, "
          f"p2=[{info_b.get('p2_min'):.2f}, {info_b.get('p2_max'):.2f}]")

    actual_gap = (info_a.get("p2_max") or 0) - (info_b.get("p2_max") or 0)
    print(f"[mate-gap] gap to close: {actual_gap:.2f} mm")

    if args.dry_run:
        report = {
            "dry_run": True,
            "partA_interface": info_a,
            "partB_interface": info_b,
            "gap_mm": round(actual_gap, 3),
        }
        print(json.dumps(report, indent=2))
        return

    if actual_gap <= 0.5:
        print("[mate-gap] gap <= 0.5 mm — already closed, no action taken.")
        import shutil
        shutil.copy(args.part_b, args.output)
        return

    # ── Apply fix to partB ──────────────────────────────────────────────────────
    result = close_gap(
        obj_b,
        axis=args.axis,
        position=args.position,
        gap_min=args.gap_min,
        gap_max=args.gap_max,
        epsilon=args.epsilon,
    )
    print(f"[mate-gap] fix result: {result}")

    if result["extended"]:
        os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
        export_stl(obj_b, args.output)
        print(f"[mate-gap] wrote fixed STL → {args.output}")
    else:
        print(f"[mate-gap] WARN: no edges found to extrude. {result['message']}")
        print("[mate-gap] Copying input unchanged as fallback.")
        import shutil
        shutil.copy(args.part_b, args.output)

    report = {
        "input": args.part_b,
        "output": args.output,
        "axis": args.axis,
        "interface_position": args.position,
        "gap_range": [args.gap_min, args.gap_max],
        "fix": result,
    }
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
