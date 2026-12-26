"""
Gridfinity Cradle — Blender add-on for building controller-shaped Gridfinity
accessories.

Workflow:
  1. Import/select a reference mesh (e.g. an imported, simplified controller
     scan -- see the Game Controllers/*/Simplified/ folders on the NAS).
  2. Pose it with Blender's normal move/rotate tools: rotate it to lie the
     way you want it to sit, position it in X/Y wherever on the tray you
     want it. This is real, respected placement -- the add-on does not
     override your rotation or X/Y position.
  3. Click "Auto-Size Base to Reference": reads the reference's CURRENT
     world-space footprint (at whatever rotation you posed it), rounds up to
     whole Gridfinity units + margin, and generates a solid base block
     centered under it.
  4. Select the reference, shift-select the base last (so the base is
     active), click "Carve Cradle". This pads a copy of the reference
     outward by your clearance setting, keeps its rotation and X/Y position
     exactly as posed, and only moves it in Z so it sinks sink_depth_mm into
     the base's top surface -- then boolean-subtracts it, leaving a nest.

Base profile dimensions (unit=42mm pitch, 0.5mm total per-cell clearance,
corner radius 3.75mm, lip = 0.8mm vertical + 1.8mm 45-degree taper + 2.15mm
vertical = 4.75mm total) are the widely-published community-standard
Gridfinity values, not independently re-measured here. They matched the
footprint of the existing "Gridfinity Xbox Controller Stand" file on the NAS
to the millimeter (4x2 units => 167.5 x 83.5mm), but you should still print a
small calibration piece against your actual baseplate before committing a
big job to this.

Install: Edit > Preferences > Add-ons > Install... > select this folder's
__init__.py (or zip the gridfinity_cradle/ folder first). Panel lives in the
3D viewport sidebar (N-panel), "Stella" tab.
"""

import bpy
import bmesh
import math
from mathutils import Vector

bl_info = {
    "name": "Gridfinity Cradle",
    "author": "Stella (Maisie)",
    "version": (0, 2, 0),
    "blender": (4, 3, 0),
    "location": "View3D > Sidebar > Stella",
    "description": "Auto-size a Gridfinity base to a posed reference mesh and carve a cradle from it",
    "category": "Object",
}

UNIT = 42.0
CLEARANCE = 0.5          # total footprint shrink per grid cell (matches Xbox stand file)
CORNER_RADIUS = 3.75
LIP_H1 = 0.8              # bottom vertical section (seats into baseplate)
LIP_H2 = 1.8              # 45-degree taper
LIP_H3 = 2.15             # top vertical section, footprint reaches full size here
LIP_TOTAL = LIP_H1 + LIP_H2 + LIP_H3  # 4.75mm, matches published Gridfinity base height


def _rounded_rect_ring(cx, cy, w, h, r, z, segs=6):
    """Vertex ring (list of (x, y, z)) tracing a rounded rectangle, CCW."""
    r = max(0.05, min(r, w / 2 - 0.01, h / 2 - 0.01))
    hw, hh = w / 2, h / 2
    corners = [
        (hw - r, hh - r, 0),      # top-right center
        (-(hw - r), hh - r, 90),  # top-left
        (-(hw - r), -(hh - r), 180),  # bottom-left
        (hw - r, -(hh - r), 270),     # bottom-right
    ]
    verts = []
    for ccx, ccy, start_deg in corners:
        for i in range(segs + 1):
            ang = math.radians(start_deg + 90 * i / segs)
            verts.append((cx + ccx + r * math.cos(ang), cy + ccy + r * math.sin(ang), z))
    return verts


def _build_base_solid(bm, units_x, units_y, block_height_mm, segs=6):
    """Loft the tapered Gridfinity lip, then a straight solid block up to
    block_height_mm above the lip. Returns the bmesh (caller supplies it)."""
    outer_w = units_x * UNIT - CLEARANCE
    outer_h = units_y * UNIT - CLEARANCE
    taper_r = max(0.5, CORNER_RADIUS - LIP_H2)

    # (z, inset_each_side, corner_radius)
    profile = [
        (0.0, LIP_H2, taper_r),
        (LIP_H1, LIP_H2, taper_r),
        (LIP_H1 + LIP_H2, 0.0, CORNER_RADIUS),
        (LIP_TOTAL, 0.0, CORNER_RADIUS),
        (LIP_TOTAL + block_height_mm, 0.0, CORNER_RADIUS),
    ]

    rings = []
    for z, inset, r in profile:
        verts = _rounded_rect_ring(0, 0, outer_w - 2 * inset, outer_h - 2 * inset, r, z, segs)
        rings.append([bm.verts.new(v) for v in verts])

    n = len(rings[0])
    for a, b in zip(rings[:-1], rings[1:]):
        for i in range(n):
            v1, v2 = a[i], a[(i + 1) % n]
            v3, v4 = b[(i + 1) % n], b[i]
            bm.faces.new((v1, v2, v3, v4))

    bm.faces.new(rings[0][::-1])   # bottom cap
    bm.faces.new(rings[-1])        # top cap
    return bm


def _world_bbox(obj):
    """(min, max) Vector of an object's bounding box in world space, respecting
    its current pose (rotation/position/scale)."""
    corners = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    mn = Vector((min(c.x for c in corners), min(c.y for c in corners), min(c.z for c in corners)))
    mx = Vector((max(c.x for c in corners), max(c.y for c in corners), max(c.z for c in corners)))
    return mn, mx


class GRIDFINITY_OT_generate_base(bpy.types.Operator):
    bl_idname = "gridfinity.generate_base"
    bl_label = "Generate Base Block (manual size)"
    bl_description = "Create a solid Gridfinity-footprint block using the Units X/Y fields directly"
    bl_options = {"REGISTER", "UNDO"}

    def execute(self, context):
        props = context.scene.gridfinity_cradle_props
        obj = _make_base_object(context, props.units_x, props.units_y, props.block_height_mm)
        self.report({"INFO"}, f"Base: {props.units_x}x{props.units_y} units, "
                               f"{props.units_x*UNIT-CLEARANCE:.1f} x {props.units_y*UNIT-CLEARANCE:.1f}mm footprint")
        return {"FINISHED"}


class GRIDFINITY_OT_autosize_base(bpy.types.Operator):
    bl_idname = "gridfinity.autosize_base"
    bl_label = "Auto-Size Base to Reference"
    bl_description = ("Select the (posed) reference mesh first, then run this: reads its current "
                       "world-space footprint and generates a base sized and centered to match")
    bl_options = {"REGISTER", "UNDO"}

    def execute(self, context):
        props = context.scene.gridfinity_cradle_props
        ref = context.active_object
        if ref is None or ref.type != "MESH":
            self.report({"ERROR"}, "Select the reference mesh first")
            return {"CANCELLED"}

        mn, mx = _world_bbox(ref)
        width = mx.x - mn.x + 2 * props.margin_mm
        depth = mx.y - mn.y + 2 * props.margin_mm
        units_x = max(1, math.ceil((width + CLEARANCE) / UNIT))
        units_y = max(1, math.ceil((depth + CLEARANCE) / UNIT))
        props.units_x = units_x
        props.units_y = units_y

        center_x = (mn.x + mx.x) / 2
        center_y = (mn.y + mx.y) / 2
        obj = _make_base_object(context, units_x, units_y, props.block_height_mm)
        obj.location.x = center_x
        obj.location.y = center_y

        self.report({"INFO"}, f"Auto-sized: {units_x}x{units_y} units "
                               f"({units_x*UNIT-CLEARANCE:.1f} x {units_y*UNIT-CLEARANCE:.1f}mm) "
                               f"for a {width - 2*props.margin_mm:.1f} x {depth - 2*props.margin_mm:.1f}mm reference "
                               f"+ {props.margin_mm}mm margin")
        return {"FINISHED"}


class GRIDFINITY_OT_detect_cradle_depth(bpy.types.Operator):
    bl_idname = "gridfinity.detect_cradle_depth"
    bl_label = "Detect Sink Depth From Downward Surfaces"
    bl_description = ("Select the (posed) reference mesh, then run this: finds every face whose "
                       "world-space normal points downward (within Downward Angle of straight down) "
                       "and sets Sink Depth to reach the highest of them, so the cradle fully cups "
                       "the object's natural underside instead of an arbitrary guessed depth")
    bl_options = {"REGISTER", "UNDO"}

    def execute(self, context):
        props = context.scene.gridfinity_cradle_props
        ref = context.active_object
        if ref is None or ref.type != "MESH":
            self.report({"ERROR"}, "Select the reference mesh first")
            return {"CANCELLED"}

        bm = bmesh.new()
        bm.from_mesh(ref.data)
        bm.normal_update()
        nmat = ref.matrix_world.to_3x3()
        wmat = ref.matrix_world

        cos_thresh = math.cos(math.radians(180 - props.downward_angle_deg))
        # a face pointing exactly straight down has normal.z == -1; allow
        # anything within `downward_angle_deg` of that.
        down_z_thresh = -math.cos(math.radians(props.downward_angle_deg))

        all_z = [(wmat @ v.co).z for v in bm.verts]
        global_min_z = min(all_z)
        global_max_z = max(all_z)
        qualifying_z = []
        for f in bm.faces:
            n_world = (nmat @ f.normal).normalized()
            if n_world.z <= down_z_thresh:
                qualifying_z.extend((wmat @ v.co).z for v in f.verts)
        bm.free()

        if not qualifying_z:
            self.report({"WARNING"}, f"No faces found within {props.downward_angle_deg} deg of "
                                      f"straight down -- try a larger Downward Angle, or check the "
                                      f"reference's current rotation")
            return {"CANCELLED"}

        highest_downward_z = max(qualifying_z)
        depth = (highest_downward_z - global_min_z) + props.depth_margin_mm
        props.sink_depth_mm = round(depth, 2)

        # If the detected depth exceeds the block's own height, the padded
        # reference's lowest point would land BELOW the block's floor (z<0),
        # meaning it also pokes out the bottom, not just the top. That
        # degenerate double-sided overlap was observed to break the boolean
        # (FAST solver produced a sealed internal void instead of an open
        # cavity, not watertight). Grow the block instead of allowing that.
        available = LIP_TOTAL + props.block_height_mm
        if depth > available:
            needed_block_height = props.block_height_mm + (depth - available) + 1.0  # +1mm floor margin
            self.report({"WARNING"}, f"Detected depth {depth:.2f}mm exceeds current block height "
                                      f"({available:.2f}mm) -- raised Block Height from "
                                      f"{props.block_height_mm:.2f} to {needed_block_height:.2f}mm so the "
                                      f"cradle doesn't poke through the floor. Regenerate the base "
                                      f"(Auto-Size or Generate) before carving.")
            props.block_height_mm = round(needed_block_height, 2)
            return {"FINISHED"}

        # Breakthrough check: the object needs to protrude comfortably above
        # the cut plane -- not just the downward-facing region, the whole
        # object -- or the boolean carves a SEALED pocket (or, worse, tiny
        # pinhole breakthroughs at isolated high points) instead of a mouth
        # open across the full silhouette. This is a real geometric
        # constraint, not something margin tuning can fix: for a thin shell
        # whose downward-facing surfaces already reach close to its own
        # highest point (e.g. a curved controller shell lying on its
        # concave side), there just isn't much "extra" object left above the
        # depth needed to cup those surfaces. Confirmed by direct testing:
        # increasing the margin here made the seal WORSE, not better, because
        # it also pushes the required cut deeper via the floor-safety grow
        # step above -- the two constraints trade off in the wrong direction.
        BREAKTHROUGH_BUFFER_MM = 3.0
        natural_headroom = global_max_z - highest_downward_z
        excess_above_cut = natural_headroom - props.depth_margin_mm
        if excess_above_cut < BREAKTHROUGH_BUFFER_MM:
            self.report({"WARNING"},
                f"{len(qualifying_z)} downward-facing vertices found, sink depth set to "
                f"{props.sink_depth_mm}mm -- BUT the object only has {natural_headroom:.1f}mm of its "
                f"own height above that region, so after a {props.depth_margin_mm}mm margin there's "
                f"only ~{excess_above_cut:.1f}mm left to poke through the top surface (want >="
                f"{BREAKTHROUGH_BUFFER_MM}mm). This will likely carve a SEALED pocket or only tiny "
                f"pinhole openings, not a full mouth. This part's downward-facing surfaces reach "
                f"nearly to its own top in this pose -- try a stricter Downward Angle (more selective, "
                f"lower depth), a smaller Depth Margin, or re-pose the object with more height above "
                f"its resting surfaces.")
            return {"FINISHED"}

        self.report({"INFO"}, f"{len(qualifying_z)} downward-facing vertices found "
                               f"(<= {props.downward_angle_deg} deg from straight down). "
                               f"Sink depth set to {props.sink_depth_mm}mm "
                               f"(covers up to {highest_downward_z - global_min_z:.2f}mm above the "
                               f"lowest point + {props.depth_margin_mm}mm margin, "
                               f"~{excess_above_cut:.1f}mm headroom for breakthrough)")
        return {"FINISHED"}


def _make_base_object(context, units_x, units_y, block_height_mm):
    mesh = bpy.data.meshes.new("GridfinityBase")
    bm = bmesh.new()
    _build_base_solid(bm, units_x, units_y, block_height_mm)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new("GridfinityBase", mesh)
    context.collection.objects.link(obj)
    for o in context.selected_objects:
        o.select_set(False)
    obj.select_set(True)
    context.view_layer.objects.active = obj
    return obj


class GRIDFINITY_OT_carve_cradle(bpy.types.Operator):
    bl_idname = "gridfinity.carve_cradle"
    bl_label = "Carve Cradle From Reference Mesh"
    bl_description = ("Select the reference mesh, then shift-select the Gridfinity base block last "
                       "(so the block is active), then run this. Your reference's rotation and X/Y "
                       "position are kept exactly as posed -- only sink depth (Z) is computed.")
    bl_options = {"REGISTER", "UNDO"}

    def execute(self, context):
        props = context.scene.gridfinity_cradle_props
        base = context.active_object
        others = [o for o in context.selected_objects if o != base]
        if base is None or base.type != "MESH" or len(others) != 1:
            self.report({"ERROR"}, "Select the reference mesh, then shift-select the base block last")
            return {"CANCELLED"}
        ref = others[0]

        # Duplicate the reference and pad it outward by clearance along
        # vertex normals -- this is the ONLY geometric change made to it.
        # Rotation and X/Y position are whatever you posed on the original.
        pad = ref.copy()
        pad.data = ref.data.copy()
        context.collection.objects.link(pad)

        bm = bmesh.new()
        bm.from_mesh(pad.data)
        bm.normal_update()
        for v in bm.verts:
            v.co += v.normal * props.clearance_mm
        bm.to_mesh(pad.data)
        bm.free()
        pad.data.update()
        context.view_layer.update()  # bound_box is stale after a raw bmesh edit
                                      # without this -- caused the padded ref to be
                                      # positioned against its PRE-padding bounds,
                                      # silently producing a sealed/roofed-over
                                      # cavity instead of one open to the top surface

        # Sink the padded ref's LOWEST point sink_depth_mm below the block's
        # top surface. Anything above the block's top surface doesn't affect
        # the boolean (no material to subtract there), so the reference is
        # free to stick up above the print in open air -- only the bottom
        # sink_depth_mm of it actually carves the nest. This is the one
        # synthetic move the add-on makes; rotation/X/Y are untouched.
        base_top_z = LIP_TOTAL + props.block_height_mm
        pad_min, _ = _world_bbox(pad)
        target_min_z = base_top_z - props.sink_depth_mm

        # Refuse to let the padded reference's lowest point land below the
        # block's own floor (z=0) -- that means it pokes out both the top
        # AND the bottom, a degenerate double-sided overlap that was observed
        # to break the boolean (FAST solver silently produced a sealed
        # internal void, not watertight, instead of an open cavity).
        if target_min_z < 0:
            bpy.data.objects.remove(pad, do_unlink=True)
            self.report({"ERROR"}, f"Sink depth ({props.sink_depth_mm}mm) exceeds the block's own "
                                    f"height ({base_top_z:.2f}mm) -- the cradle would poke through the "
                                    f"floor. Increase Block Height (or run Detect Sink Depth, which "
                                    f"grows it automatically) before carving.")
            return {"CANCELLED"}

        pad.location.z += target_min_z - pad_min.z
        context.view_layer.update()  # bound_box/matrix_world must be refreshed after
                                      # changing .location before we read world bounds
                                      # again below, for the same reason as above

        # Breakthrough check (see the long comment in detect_cradle_depth --
        # same constraint applies here since sink_depth may have been set
        # manually rather than via that operator).
        _, pad_max = _world_bbox(pad)
        excess_above_cut = pad_max.z - base_top_z
        if excess_above_cut < 3.0:
            self.report({"WARNING"}, f"The reference only pokes {excess_above_cut:.1f}mm above the "
                                      f"block's top surface (want >=3mm) -- likely to carve a sealed "
                                      f"pocket or pinholes instead of a full opening. Reduce Sink Depth "
                                      f"or re-check the pose.")

        mod = base.modifiers.new("CradleCarve", "BOOLEAN")
        mod.operation = "DIFFERENCE"
        mod.object = pad
        # EXACT reliably returns an EMPTY mesh on this base geometry (large
        # n-gon cap faces appear to confuse it -- reproduced and confirmed
        # during development). FAST is the solver that actually works here.
        mod.solver = props.boolean_solver

        context.view_layer.objects.active = base
        bpy.ops.object.modifier_apply(modifier=mod.name)

        bpy.data.objects.remove(pad, do_unlink=True)

        self.report({"INFO"}, f"Carved cradle: sink depth {props.sink_depth_mm}mm, clearance {props.clearance_mm}mm")
        return {"FINISHED"}


class GridfinityCradleProps(bpy.types.PropertyGroup):
    units_x: bpy.props.IntProperty(name="Units X", default=2, min=1, max=20)
    units_y: bpy.props.IntProperty(name="Units Y", default=2, min=1, max=20)
    margin_mm: bpy.props.FloatProperty(name="Auto-Size Margin (mm)", default=5.0, min=0.0)
    block_height_mm: bpy.props.FloatProperty(name="Block Height (mm, above lip)", default=20.0, min=1.0)
    clearance_mm: bpy.props.FloatProperty(name="Cradle Clearance (mm)", default=0.4, min=0.0)
    sink_depth_mm: bpy.props.FloatProperty(name="Sink Depth (mm)", default=15.0, min=0.0)
    downward_angle_deg: bpy.props.FloatProperty(
        name="Downward Angle (deg)", default=45.0, min=1.0, max=90.0,
        description="A face counts as 'downward-facing' if its normal is within this many degrees of straight down")
    depth_margin_mm: bpy.props.FloatProperty(name="Depth Margin (mm)", default=2.0, min=0.0)
    boolean_solver: bpy.props.EnumProperty(
        name="Boolean Solver",
        items=[("FAST", "Fast", "Reliable on this base geometry"),
               ("EXACT", "Exact", "Observed to return an empty mesh on this base -- kept as an option in case future Blender versions fix it")],
        default="FAST",
    )


class GRIDFINITY_PT_panel(bpy.types.Panel):
    bl_label = "Gridfinity Cradle"
    bl_idname = "GRIDFINITY_PT_panel"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Stella"

    def draw(self, context):
        layout = self.layout
        props = context.scene.gridfinity_cradle_props

        box = layout.box()
        box.label(text="1. Pose your reference mesh")
        box.label(text="Use G / R to move & rotate it", icon="INFO")

        box = layout.box()
        box.label(text="2. Base block")
        box.prop(props, "margin_mm")
        box.operator("gridfinity.autosize_base", text="Auto-Size Base to Reference")
        row = box.row()
        row.prop(props, "units_x")
        row.prop(props, "units_y")
        box.prop(props, "block_height_mm")
        box.operator("gridfinity.generate_base")

        box = layout.box()
        box.label(text="3. Carve cradle")
        box.prop(props, "clearance_mm")
        box.prop(props, "downward_angle_deg")
        box.prop(props, "depth_margin_mm")
        box.operator("gridfinity.detect_cradle_depth")
        box.prop(props, "sink_depth_mm")
        box.prop(props, "boolean_solver")
        box.operator("gridfinity.carve_cradle")
        box.label(text="Select ref mesh, shift-select base last", icon="INFO")


classes = (
    GridfinityCradleProps,
    GRIDFINITY_OT_generate_base,
    GRIDFINITY_OT_autosize_base,
    GRIDFINITY_OT_detect_cradle_depth,
    GRIDFINITY_OT_carve_cradle,
    GRIDFINITY_PT_panel,
)


def register():
    for c in classes:
        bpy.utils.register_class(c)
    bpy.types.Scene.gridfinity_cradle_props = bpy.props.PointerProperty(type=GridfinityCradleProps)


def unregister():
    del bpy.types.Scene.gridfinity_cradle_props
    for c in reversed(classes):
        bpy.utils.unregister_class(c)


if __name__ == "__main__":
    register()
