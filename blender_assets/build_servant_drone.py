import json
import math
import os
import bpy
import bmesh
from mathutils import Vector, Quaternion, Matrix


# ---------------------------------------------------------------------------
# Color & Brand Token Utilities (Aurora Field + OpenBot Plush Specialist Heads)
# ---------------------------------------------------------------------------
def srgb_channel_to_linear(c: float) -> float:
    if c <= 0.04045:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


def hex_to_srgb(hex_str: str):
    h = hex_str.lstrip("#")
    return tuple(int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))


def srgb_to_linear_rgba(srgb, alpha: float = 1.0):
    return (
        srgb_channel_to_linear(srgb[0]),
        srgb_channel_to_linear(srgb[1]),
        srgb_channel_to_linear(srgb[2]),
        alpha,
    )


def mix_srgb(fg_hex: str, fg_weight: float, bg_hex: str):
    fg = hex_to_srgb(fg_hex)
    bg = hex_to_srgb(bg_hex)
    return tuple(fg[i] * fg_weight + bg[i] * (1.0 - fg_weight) for i in range(3))


HEX_SAGE = "#9BC79F"
HEX_WHITE = "#FFFFFF"
SRGB_LIGHT_SURFACE = mix_srgb(HEX_SAGE, 0.12, HEX_WHITE)  # #9BC79F at 12% over white
SRGB_SAGE = hex_to_srgb(HEX_SAGE)
SRGB_WHITE = hex_to_srgb(HEX_WHITE)

# Aligned 1:1 with SPECIALIST_TEAMS in frontend/lib/site.ts
SPECIALIST_TEAM_PRESETS = {
    "web-development": {
        "name": "Web Development",
        "head_hex": "#9BC79F",
        "eye_hex": "#FFFFFF",
        "glow_hex": "#F3F8F3",
        "default_shape": "Basis",
    },
    "app-development": {
        "name": "App Development",
        "head_hex": "#2DD4BF",
        "eye_hex": "#FFFFFF",
        "glow_hex": "#CCFBF1",
        "default_shape": "Shape_Orb",
    },
    "research": {
        "name": "Research",
        "head_hex": "#A78BFA",
        "eye_hex": "#FFFFFF",
        "glow_hex": "#EDE9FE",
        "default_shape": "Shape_Cloud",
    },
    "marketing-strategy": {
        "name": "Marketing Strategy",
        "head_hex": "#F59E0B",
        "eye_hex": "#FFFFFF",
        "glow_hex": "#FEF3C7",
        "default_shape": "Shape_Drop",
    },
    "video-production": {
        "name": "Video Production",
        "head_hex": "#F87171",
        "eye_hex": "#FFFFFF",
        "glow_hex": "#FEE2E2",
        "default_shape": "Shape_Hex",
    },
}

BODY_CENTER = Vector((0.0, 0.0, 0.45))


# ---------------------------------------------------------------------------
# Scene Helpers
# ---------------------------------------------------------------------------
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    col = bpy.data.collections.new("SpecialistHead")
    scene.collection.children.link(col)
    return scene, col


def link_obj(obj, collection):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    collection.objects.link(obj)
    return obj


def convert_curve_to_mesh(obj):
    if obj.type != "CURVE":
        return obj
    bpy.ops.object.select_all(action="DESELECT")
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.convert(target="MESH")
    for poly in obj.data.polygons:
        poly.use_smooth = True
    return obj


# ---------------------------------------------------------------------------
# Plush Felt & Friendly Eye Materials
# ---------------------------------------------------------------------------
def make_plush_material(name: str, head_srgb, fake_user: bool = False):
    mat = bpy.data.materials.new(name=name)
    mat.use_fake_user = fake_user
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = srgb_to_linear_rgba(head_srgb, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.84
    bsdf.inputs["Specular IOR Level"].default_value = 0.25
    bsdf.inputs["Sheen Weight"].default_value = 1.0
    bsdf.inputs["Sheen Roughness"].default_value = 0.48
    bsdf.inputs["Sheen Tint"].default_value = (1.0, 1.0, 1.0, 1.0)
    bsdf.inputs["Subsurface Weight"].default_value = 0.08
    bsdf.inputs["Subsurface Scale"].default_value = 0.025
    return mat


def make_eye_material(name: str, eye_srgb, glow_srgb, fake_user: bool = False):
    mat = bpy.data.materials.new(name=name)
    mat.use_fake_user = fake_user
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = srgb_to_linear_rgba(eye_srgb, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.16
    bsdf.inputs["Emission Color"].default_value = srgb_to_linear_rgba(glow_srgb, 1.0)
    bsdf.inputs["Emission Strength"].default_value = 2.4
    return mat


def create_materials():
    mats = {}
    default_cfg = SPECIALIST_TEAM_PRESETS["web-development"]

    mats["head"] = make_plush_material(
        "Mat_Specialist_Head",
        hex_to_srgb(default_cfg["head_hex"]),
    )
    mats["eye"] = make_eye_material(
        "Mat_Specialist_Eye",
        hex_to_srgb(default_cfg["eye_hex"]),
        hex_to_srgb(default_cfg["glow_hex"]),
    )

    for team_id, cfg in SPECIALIST_TEAM_PRESETS.items():
        slug = team_id.replace("-", "_")
        make_plush_material(
            f"Mat_Head_{slug}",
            hex_to_srgb(cfg["head_hex"]),
            fake_user=True,
        )
        make_eye_material(
            f"Mat_Eye_{slug}",
            hex_to_srgb(cfg["eye_hex"]),
            hex_to_srgb(cfg["glow_hex"]),
            fake_user=True,
        )

    return mats


def apply_team_color_preset(mats, scene, team_id: str):
    cfg = SPECIALIST_TEAM_PRESETS[team_id]
    head_bsdf = mats["head"].node_tree.nodes.get("Principled BSDF")
    head_bsdf.inputs["Base Color"].default_value = srgb_to_linear_rgba(
        hex_to_srgb(cfg["head_hex"]), 1.0
    )

    eye_bsdf = mats["eye"].node_tree.nodes.get("Principled BSDF")
    eye_bsdf.inputs["Base Color"].default_value = srgb_to_linear_rgba(
        hex_to_srgb(cfg["eye_hex"]), 1.0
    )
    eye_bsdf.inputs["Emission Color"].default_value = srgb_to_linear_rgba(
        hex_to_srgb(cfg["glow_hex"]), 1.0
    )

    if scene.compositing_node_group:
        for node in scene.compositing_node_group.nodes:
            if node.type == "GLARE":
                node.inputs["Tint"].default_value = srgb_to_linear_rgba(
                    hex_to_srgb(cfg["glow_hex"]), 1.0
                )


# ---------------------------------------------------------------------------
# 5 OpenBot-Inspired Plush Shape Formulas
# (Squircle=Basis, Orb, Cloud, Drop, Hex)
# ---------------------------------------------------------------------------
def eval_body_shape(d: Vector, shape_name: str) -> Vector:
    dx, dy, dz = d.x, d.y, d.z

    if shape_name == "Basis":
        # OpenBot forme-squircle: pillowed rounded square cushion
        denom = (abs(dx) ** 4.2 + abs(dy) ** 3.0 + abs(dz) ** 4.2) ** (1.0 / 3.9)
        q = d / max(denom, 1e-6)
        return Vector((q.x * 0.39, q.y * 0.30, q.z * 0.39))

    if shape_name == "Shape_Orb":
        # OpenBot ball-mint / forme-cercle: plump sphere
        return d * 0.40

    if shape_name == "Shape_Cloud":
        # OpenBot forme-nuage: 5-lobe fluffy pillowy cloud
        r_xz = math.hypot(dx, dz)
        if r_xz > 1e-5:
            ang = math.atan2(dz, dx)
            lobe = 1.0 + 0.145 * math.cos(5.0 * (ang - math.pi / 2.0)) + 0.055 * math.cos(2.0 * ang)
        else:
            lobe = 1.0
        return Vector((
            dx * 0.41 * lobe,
            dy * 0.29 * (0.94 + 0.06 * lobe),
            dz * 0.35 * lobe,
        ))

    if shape_name == "Shape_Drop":
        # OpenBot forme-goutte: plump lower teardrop tapering smoothly to soft top point
        t = (dz + 1.0) * 0.5  # 0 at bottom, 1 at top
        belly = 0.43 * (1.0 - 0.88 * (t ** 1.65))
        return Vector((
            dx * belly,
            dy * belly * 0.88,
            dz * 0.41 + 0.05 * (t * t),
        ))

    if shape_name == "Shape_Hex":
        # OpenBot forme-hexagone: rounded pillowy hexagon with flat top/bottom
        r_xz = math.hypot(dx, dz)
        if r_xz > 1e-5:
            ang = math.atan2(dz, dx)
            a_loc = ((ang + 2.0 * math.pi) % (math.pi / 3.0)) - (math.pi / 6.0)
            r_hex = math.cos(math.pi / 6.0) / math.sqrt(math.cos(a_loc) ** 2 + 0.018)
        else:
            r_hex = 1.0
        # Soften slightly as |dy| approaches front/back pole for pillowy bevel
        pillow = 1.0 - 0.14 * (dy * dy)
        return Vector((
            dx * 0.40 * r_hex * pillow,
            dy * 0.30,
            dz * 0.40 * r_hex * pillow,
        ))

    raise ValueError(f"Unknown shape {shape_name}")


def front_surface_point(x_target: float, z_rel_target: float, shape_name: str, outward_offset: float = 0.014) -> Vector:
    """Finds the front (-Y) surface point at (x_target, z_rel_target) for any morph shape."""
    dx = max(-0.8, min(0.8, x_target / 0.38))
    dz = max(-0.8, min(0.8, z_rel_target / 0.38))
    for _ in range(18):
        dy = -math.sqrt(max(0.02, 1.0 - dx * dx - dz * dz))
        d = Vector((dx, dy, dz)).normalized()
        p = eval_body_shape(d, shape_name)
        dx = max(-0.88, min(0.88, dx + (x_target - p.x) * 1.45))
        dz = max(-0.88, min(0.88, dz + (z_rel_target - p.z) * 1.45))
    dy = -math.sqrt(max(0.02, 1.0 - dx * dx - dz * dz))
    p = eval_body_shape(Vector((dx, dy, dz)).normalized(), shape_name)
    return BODY_CENTER + Vector((x_target, p.y - outward_offset, z_rel_target))


# ---------------------------------------------------------------------------
# Geometry Builders (Specialist_Head + Plush Fur + Twin AI-Twin Crescent Eyes)
# ---------------------------------------------------------------------------
def build_specialist_head(col, mats):
    """Builds quad-sphere Specialist_Head with 5 OpenBot shape keys and plush felt fur."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=20, use_grid_fill=True)

    unit_dirs = []
    for v in bm.verts:
        d = v.co.normalized()
        unit_dirs.append(d)
        v.co = BODY_CENTER + eval_body_shape(d, "Basis")

    mesh = bpy.data.meshes.new("Specialist_Head_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new("Specialist_Head", mesh)
    link_obj(obj, col)
    obj.data.materials.append(mats["head"])
    for poly in obj.data.polygons:
        poly.use_smooth = True

    # Shape Keys (5 OpenBot shapes)
    obj.shape_key_add(name="Basis", from_mix=False)
    for shape_name in ("Shape_Orb", "Shape_Cloud", "Shape_Drop", "Shape_Hex"):
        sk = obj.shape_key_add(name=shape_name, from_mix=False)
        for i, d in enumerate(unit_dirs):
            sk.data[i].co = BODY_CENTER + eval_body_shape(d, shape_name)

    # Vertex group controlling fur length: full plush everywhere, slightly trimmed directly behind eyes
    # so fuzzy felt never obscures the happy crescent eyes
    fur_vg = obj.vertex_groups.new(name="Fur_Length")
    for v in obj.data.vertices:
        p = v.co - BODY_CENTER
        weight = 1.0
        if p.y < -0.10:
            # Check proximity to left/right crescent eye centers (±0.125, z_rel ~ 0.01)
            d_l = math.hypot((p.x - 0.125) / 0.11, (p.z - 0.01) / 0.065)
            d_r = math.hypot((p.x + 0.125) / 0.11, (p.z - 0.01) / 0.065)
            d_eye = min(d_l, d_r)
            if d_eye < 1.0:
                weight = 0.12 + 0.88 * (d_eye * d_eye)
        fur_vg.add([v.index], weight, "REPLACE")

    return obj


def attach_plush_fur(head_obj):
    """Adds OpenBot-inspired soft fuzzy felt Hair particle system after Armature."""
    mod = head_obj.modifiers.new(name="PlushFur", type="PARTICLE_SYSTEM")
    psys = mod.particle_system
    psys.vertex_group_length = "Fur_Length"

    pset = psys.settings
    pset.type = "HAIR"
    pset.count = 1600
    pset.hair_length = 0.052
    pset.hair_step = 4
    pset.use_modifier_stack = True

    pset.child_type = "INTERPOLATED"
    pset.rendered_child_count = 18
    pset.child_length = 0.92
    pset.roughness_1 = 0.024
    pset.roughness_1_size = 0.45
    pset.roughness_2 = 0.020
    pset.roughness_endpoint = 0.032
    pset.kink = "CURL"
    pset.kink_amplitude = 0.012
    pset.kink_frequency = 2.4

    pset.root_radius = 0.0022
    pset.tip_radius = 0.0005
    return mod


def build_twin_happy_eyes(col, mats):
    """
    Twin friendly glowing crescent eyes (◠ ◠) matching the AI Twin's exact expression,
    converted to meshes with synchronized Shape Keys across all 5 OpenBot shapes.
    """
    eyes = {}
    shape_names = ("Basis", "Shape_Orb", "Shape_Cloud", "Shape_Drop", "Shape_Hex")

    for side_name, sign in [("Right", -1.0), ("Left", 1.0)]:
        # Build clean tube/crescent mesh per shape directly from the same NURBS curve recipe
        # so vertex counts and topology are 100% identical across all 5 shapes!
        shape_vert_coords = {}

        base_obj = None
        for s_name in shape_names:
            c_data = bpy.data.curves.new(f"_tmp_{side_name}_{s_name}", type="CURVE")
            c_data.dimensions = "3D"
            c_data.bevel_depth = 0.0145
            c_data.bevel_resolution = 6
            c_data.use_fill_caps = True

            n_pts = 15
            spline = c_data.splines.new("NURBS")
            spline.points.add(n_pts - 1)

            # Lower slightly on Drop so eyes sit in the plump belly center
            z_bias = -0.045 if s_name == "Shape_Drop" else 0.005
            cx = sign * (0.118 if s_name == "Shape_Drop" else 0.128)
            arc_w = 0.068
            arc_h = 0.034

            for i in range(n_pts):
                t = -1.0 + 2.0 * i / (n_pts - 1)
                x = cx + t * arc_w
                z_rel = z_bias + arc_h * (1.0 - t * t) - 0.010
                pt = front_surface_point(x, z_rel, s_name, outward_offset=0.016)
                spline.points[i].co = (pt.x, pt.y, pt.z, 1.0)
                spline.points[i].radius = 0.72 + 0.34 * (1.0 - t * t)

            spline.use_endpoint_u = True
            spline.order_u = 4

            tmp_obj = bpy.data.objects.new(f"_tmp_eye_{side_name}_{s_name}", c_data)
            link_obj(tmp_obj, col)
            tmp_obj = convert_curve_to_mesh(tmp_obj)

            shape_vert_coords[s_name] = [v.co.copy() for v in tmp_obj.data.vertices]
            if s_name == "Basis":
                base_obj = tmp_obj
                base_obj.name = f"Eye_{side_name}"
                base_obj.data.name = f"Eye_{side_name}_Mesh"
                base_obj.data.materials.append(mats["eye"])
            else:
                tmp_mesh = tmp_obj.data
                bpy.data.objects.remove(tmp_obj, do_unlink=True)
                bpy.data.meshes.remove(tmp_mesh)

        base_obj.shape_key_add(name="Basis", from_mix=False)
        for s_name in shape_names[1:]:
            sk = base_obj.shape_key_add(name=s_name, from_mix=False)
            for idx, co in enumerate(shape_vert_coords[s_name]):
                sk.data[idx].co = co

        eyes[side_name] = base_obj

    return eyes


# ---------------------------------------------------------------------------
# Rigging & Skinning (Armature Specialist_Rig)
# ---------------------------------------------------------------------------
def build_rig_and_bind(col, part_bone_map):
    arm_data = bpy.data.armatures.new("Specialist_Armature")
    arm_data.display_type = "STICK"
    rig_obj = bpy.data.objects.new("Specialist_Rig", arm_data)
    link_obj(rig_obj, col)

    bpy.ops.object.select_all(action="DESELECT")
    bpy.context.view_layer.objects.active = rig_obj
    rig_obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")

    eb = arm_data.edit_bones

    def add_bone(name, head, tail, parent=None):
        b = eb.new(name)
        b.head = Vector(head)
        b.tail = Vector(tail)
        b.parent = parent
        b.use_connect = False
        return b

    b_root = add_bone("Root", (0.0, 0.0, 0.0), (0.0, 0.0, 0.18))
    b_head = add_bone("Head", (0.0, 0.0, 0.18), (0.0, 0.0, 0.55), b_root)

    eye_l_cen = front_surface_point(0.128, 0.008, "Basis", outward_offset=0.016)
    eye_r_cen = front_surface_point(-0.128, 0.008, "Basis", outward_offset=0.016)
    add_bone("Eye.L", eye_l_cen, eye_l_cen + Vector((0.0, 0.0, 0.07)), b_head)
    add_bone("Eye.R", eye_r_cen, eye_r_cen + Vector((0.0, 0.0, 0.07)), b_head)

    bpy.ops.object.mode_set(mode="OBJECT")

    for obj, bone_name in part_bone_map.items():
        world_mat = obj.matrix_world.copy()
        obj.parent = rig_obj
        obj.matrix_parent_inverse = rig_obj.matrix_world.inverted()
        obj.matrix_world = world_mat

        vg = obj.vertex_groups.new(name=bone_name)
        vg.add([v.index for v in obj.data.vertices], 1.0, "REPLACE")

        arm_mod = obj.modifiers.new(name="Armature", type="ARMATURE")
        arm_mod.object = rig_obj
        arm_mod.use_vertex_groups = True

    return rig_obj


# ---------------------------------------------------------------------------
# Animation: 5-Shape Morph + Twin Eye Blinks + Gentle Hover Bob
# ---------------------------------------------------------------------------
def set_fcurve_interpolation(action, interp="BEZIER"):
    if getattr(action, "layers", None):
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        for kp in fc.keyframe_points:
                            kp.interpolation = interp
                            if interp == "BEZIER":
                                kp.handle_left_type = "AUTO_CLAMPED"
                                kp.handle_right_type = "AUTO_CLAMPED"


def animate_specialist(scene, rig_obj, morph_objs):
    scene.frame_start = 1
    scene.frame_end = 120
    scene.render.fps = 24

    bpy.ops.object.select_all(action="DESELECT")
    bpy.context.view_layer.objects.active = rig_obj
    rig_obj.select_set(True)
    bpy.ops.object.mode_set(mode="POSE")

    rig_obj.animation_data_create()
    rig_action = bpy.data.actions.new("MorphAndBlink")
    rig_obj.animation_data.action = rig_action

    pb = rig_obj.pose.bones
    head = pb["Head"]
    eye_l = pb["Eye.L"]
    eye_r = pb["Eye.R"]

    # Gentle playful hover bob & slight tilt
    for f in range(1, 121, 15):
        phase = 2.0 * math.pi * (f - 1) / 60.0
        head.location = (0.0, 0.0, 0.032 * math.sin(phase))
        head.rotation_mode = "XYZ"
        head.rotation_euler = (0.0, 0.045 * math.sin(phase * 0.5), 0.025 * math.cos(phase * 0.5))
        head.keyframe_insert(data_path="location", frame=f)
        head.keyframe_insert(data_path="rotation_euler", frame=f)
    head.location = (0.0, 0.0, 0.0)
    head.rotation_euler = (0.0, 0.0, 0.0)
    head.keyframe_insert(data_path="location", frame=120)
    head.keyframe_insert(data_path="rotation_euler", frame=120)

    # Synchronized twin eye blinks at frames 38-40 and 96-98
    blink_keys = [
        (1,   (1.0, 1.0, 1.0)),
        (35,  (1.0, 1.0, 1.0)),
        (38,  (1.08, 0.06, 1.0)),
        (40,  (1.08, 0.06, 1.0)),
        (43,  (1.0, 1.0, 1.0)),
        (93,  (1.0, 1.0, 1.0)),
        (96,  (1.08, 0.06, 1.0)),
        (98,  (1.08, 0.06, 1.0)),
        (101, (1.0, 1.0, 1.0)),
        (120, (1.0, 1.0, 1.0)),
    ]
    for f, sc in blink_keys:
        eye_l.scale = sc
        eye_r.scale = sc
        eye_l.keyframe_insert(data_path="scale", frame=f)
        eye_r.keyframe_insert(data_path="scale", frame=f)

    set_fcurve_interpolation(rig_action, "BEZIER")
    bpy.ops.object.mode_set(mode="OBJECT")

    # Synchronized 5-Shape Morphing (Squircle -> Orb -> Cloud -> Drop -> Hex -> Squircle)
    morph_timeline = [
        # (frame, Orb, Cloud, Drop, Hex)
        (1,   0.0, 0.0, 0.0, 0.0),   # Squircle (Web Development)
        (14,  0.0, 0.0, 0.0, 0.0),
        (26,  1.0, 0.0, 0.0, 0.0),   # Orb (App Development)
        (38,  1.0, 0.0, 0.0, 0.0),
        (50,  0.0, 1.0, 0.0, 0.0),   # Cloud (Research)
        (62,  0.0, 1.0, 0.0, 0.0),
        (74,  0.0, 0.0, 1.0, 0.0),   # Drop (Marketing Strategy)
        (86,  0.0, 0.0, 1.0, 0.0),
        (98,  0.0, 0.0, 0.0, 1.0),   # Hex (Video Production)
        (108, 0.0, 0.0, 0.0, 1.0),
        (120, 0.0, 0.0, 0.0, 0.0),   # Back to Squircle
    ]

    for obj in morph_objs:
        kb = obj.data.shape_keys
        kb.animation_data_create()
        sk_action = bpy.data.actions.new(f"{obj.name}_MorphAction")
        kb.animation_data.action = sk_action
        for f, v_orb, v_cloud, v_drop, v_hex in morph_timeline:
            kb.key_blocks["Shape_Orb"].value = v_orb
            kb.key_blocks["Shape_Cloud"].value = v_cloud
            kb.key_blocks["Shape_Drop"].value = v_drop
            kb.key_blocks["Shape_Hex"].value = v_hex
            kb.key_blocks["Shape_Orb"].keyframe_insert(data_path="value", frame=f)
            kb.key_blocks["Shape_Cloud"].keyframe_insert(data_path="value", frame=f)
            kb.key_blocks["Shape_Drop"].keyframe_insert(data_path="value", frame=f)
            kb.key_blocks["Shape_Hex"].keyframe_insert(data_path="value", frame=f)
        set_fcurve_interpolation(sk_action, "BEZIER")

    scene.frame_set(1)


def animate_head_colors_for_showcase(mats):
    head_bsdf = mats["head"].node_tree.nodes.get("Principled BSDF")
    eye_bsdf = mats["eye"].node_tree.nodes.get("Principled BSDF")

    color_timeline = [
        (1,   "web-development"),
        (14,  "web-development"),
        (26,  "app-development"),
        (38,  "app-development"),
        (50,  "research"),
        (62,  "research"),
        (74,  "marketing-strategy"),
        (86,  "marketing-strategy"),
        (98,  "video-production"),
        (108, "video-production"),
        (120, "web-development"),
    ]

    for frame, team_id in color_timeline:
        cfg = SPECIALIST_TEAM_PRESETS[team_id]
        head_bsdf.inputs["Base Color"].default_value = srgb_to_linear_rgba(hex_to_srgb(cfg["head_hex"]), 1.0)
        head_bsdf.inputs["Base Color"].keyframe_insert("default_value", frame=frame)
        eye_bsdf.inputs["Emission Color"].default_value = srgb_to_linear_rgba(hex_to_srgb(cfg["glow_hex"]), 1.0)
        eye_bsdf.inputs["Emission Color"].keyframe_insert("default_value", frame=frame)


# ---------------------------------------------------------------------------
# Studio Lighting, Compositor & Camera
# ---------------------------------------------------------------------------
def setup_world_and_lighting(scene, col):
    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    nt = world.node_tree
    nt.nodes.clear()

    lp = nt.nodes.new("ShaderNodeLightPath")
    bg_cam = nt.nodes.new("ShaderNodeBackground")
    bg_cam.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    bg_cam.inputs["Strength"].default_value = 1.0

    bg_env = nt.nodes.new("ShaderNodeBackground")
    bg_env.inputs["Color"].default_value = srgb_to_linear_rgba(SRGB_LIGHT_SURFACE, 1.0)
    bg_env.inputs["Strength"].default_value = 0.58

    mix_sh = nt.nodes.new("ShaderNodeMixShader")
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(lp.outputs["Is Camera Ray"], mix_sh.inputs["Fac"])
    nt.links.new(bg_env.outputs["Background"], mix_sh.inputs[1])
    nt.links.new(bg_cam.outputs["Background"], mix_sh.inputs[2])
    nt.links.new(mix_sh.outputs["Shader"], out.inputs["Surface"])

    def add_area_light(name, loc, target, energy, size, color_srgb=(1.0, 1.0, 1.0)):
        ldata = bpy.data.lights.new(name=name, type="AREA")
        ldata.energy = energy
        ldata.shape = "DISK"
        ldata.size = size
        ldata.color = srgb_to_linear_rgba(color_srgb, 1.0)[:3]
        lobj = bpy.data.objects.new(name, ldata)
        lobj.location = Vector(loc)
        direction = Vector(target) - Vector(loc)
        lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        link_obj(lobj, col)
        return lobj

    add_area_light("Key_Light_UpperRight", (1.4, -2.3, 1.9), (0.0, 0.0, 0.45), 92.0, 1.4, (1.0, 1.0, 1.0))
    add_area_light("Fill_Light_Left", (-2.4, -1.8, 0.7), (0.0, 0.0, 0.45), 48.0, 2.2, SRGB_LIGHT_SURFACE)
    add_area_light("Rim_Light_Back", (0.0, 2.3, 1.7), (0.0, 0.0, 0.45), 76.0, 2.0, (1.0, 1.0, 1.0))
    add_area_light("Under_Bounce", (0.0, -1.2, -1.5), (0.0, 0.0, 0.45), 26.0, 2.0, (1.0, 1.0, 1.0))


def setup_compositor(scene):
    ng = bpy.data.node_groups.new("SpecialistCompositor", "CompositorNodeTree")
    scene.compositing_node_group = ng
    ng.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")

    rl = ng.nodes.new("CompositorNodeRLayers")
    glare = ng.nodes.new("CompositorNodeGlare")
    out = ng.nodes.new("NodeGroupOutput")

    glare.inputs["Type"].default_value = "Fog Glow"
    glare.inputs["Quality"].default_value = "High"
    glare.inputs["Threshold"].default_value = 1.40
    glare.inputs["Strength"].default_value = 0.55
    glare.inputs["Size"].default_value = 6
    glare.inputs["Tint"].default_value = srgb_to_linear_rgba(SRGB_SAGE, 1.0)

    ng.links.new(rl.outputs["Image"], glare.inputs["Image"])
    ng.links.new(glare.outputs["Image"], out.inputs["Image"])


def create_camera_looking_at(name, loc, target, lens=65.0, col=None):
    cam_data = bpy.data.cameras.new(name)
    cam_data.lens = lens
    cam_data.sensor_width = 36.0
    cam_obj = bpy.data.objects.new(name, cam_data)
    cam_obj.location = Vector(loc)
    direction = Vector(target) - Vector(loc)
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    if col:
        link_obj(cam_obj, col)
    return cam_obj


def configure_cycles_stills(scene, resolution=640, samples=32):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.max_bounces = 6
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 3
    scene.cycles.transmission_bounces = 2

    scene.render.resolution_x = resolution
    scene.render.resolution_y = resolution
    scene.render.resolution_percentage = 100
    scene.render.image_settings.media_type = "IMAGE"
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"

    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0


def render_mp4_animation(scene, cam, out_mp4_path, resolution=640, samples=16):
    scene.camera = cam
    scene.render.engine = "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = samples
    scene.render.resolution_x = resolution
    scene.render.resolution_y = resolution
    scene.render.resolution_percentage = 100
    scene.render.fps = 24
    scene.frame_start = 1
    scene.frame_end = 120

    scene.render.image_settings.media_type = "VIDEO"
    scene.render.image_settings.file_format = "FFMPEG"
    scene.render.ffmpeg.format = "MPEG4"
    scene.render.ffmpeg.codec = "H264"
    scene.render.ffmpeg.constant_rate_factor = "HIGH"
    scene.render.filepath = out_mp4_path

    scene.view_settings.view_transform = "Standard"
    scene.view_settings.look = "None"
    scene.view_settings.exposure = 0.0

    bpy.ops.render.render(animation=True)


# ---------------------------------------------------------------------------
# Main Build, Plush Fur, Morph/Rig & Export Pipeline
# ---------------------------------------------------------------------------
def main():
    out_dir = r"C:\Users\gigan\bot\blender_assets"
    render_dir = os.path.join(out_dir, "renders")
    os.makedirs(render_dir, exist_ok=True)

    scene, col = reset_scene()
    mats = create_materials()

    head = build_specialist_head(col, mats)
    eyes = build_twin_happy_eyes(col, mats)

    morph_objs = [head, eyes["Left"], eyes["Right"]]
    part_bone_map = {
        head: "Head",
        eyes["Left"]: "Eye.L",
        eyes["Right"]: "Eye.R",
    }

    rig_obj = build_rig_and_bind(col, part_bone_map)
    attach_plush_fur(head)
    animate_specialist(scene, rig_obj, morph_objs)

    setup_world_and_lighting(scene, col)
    setup_compositor(scene)

    cam_front = create_camera_looking_at(
        "Cam_Front",
        (0.0, -2.35, 0.45),
        Vector((0.0, 0.0, 0.45)),
        lens=65.0,
        col=col,
    )
    scene.camera = cam_front
    scene.frame_set(1)
    configure_cycles_stills(scene, resolution=640, samples=32)

    manifest = {
        "asset": "servant_drone.glb",
        "style": "OpenBot-inspired plush felt shapes + Noa AI Twin happy crescent eyes",
        "swappable_materials": {
            "head": "Mat_Specialist_Head",
            "eye": "Mat_Specialist_Eye",
        },
        "morph_targets": [
            "Basis (Squircle)",
            "Shape_Orb",
            "Shape_Cloud",
            "Shape_Drop",
            "Shape_Hex",
        ],
        "specialist_teams": SPECIALIST_TEAM_PRESETS,
    }
    manifest_path = os.path.join(out_dir, "servant_presets.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    blend_path = os.path.join(out_dir, "servant_drone.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)

    # Export clean character .glb (Armature + 5 Shape Keys + MorphAndBlink)
    bpy.ops.object.select_all(action="DESELECT")
    rig_obj.select_set(True)
    for obj in part_bone_map:
        obj.select_set(True)

    glb_path = os.path.join(out_dir, "servant_drone.glb")
    bpy.ops.export_scene.gltf(
        filepath=glb_path,
        export_format="GLB",
        use_selection=True,
        export_materials="EXPORT",
        export_morph=True,
        export_morph_normal=True,
        export_animations=True,
        export_apply=False,
    )

    # Render all 5 plush OpenBot-inspired specialist team head stills in Cycles
    still_specs = [
        ("web-development",    1,   "specialist_01_web_dev_sage_squircle.png"),
        ("app-development",    30,  "specialist_02_app_dev_teal_orb.png"),
        ("research",           56,  "specialist_03_research_violet_cloud.png"),
        ("marketing-strategy", 80,  "specialist_04_marketing_amber_drop.png"),
        ("video-production",   104, "specialist_05_video_coral_hex.png"),
    ]
    for team_id, frame, fname in still_specs:
        apply_team_color_preset(mats, scene, team_id)
        scene.frame_set(frame)
        scene.render.filepath = os.path.join(render_dir, fname)
        bpy.ops.render.render(write_still=True)

    # Animate head color + shape morphing together for showcase MP4
    animate_head_colors_for_showcase(mats)
    mp4_path = os.path.join(render_dir, "servant_morph_showcase.mp4")
    render_mp4_animation(scene, cam_front, mp4_path, resolution=640, samples=16)

    print("PLUSH_SPECIALIST_HEADS_COMPLETE", blend_path, glb_path, manifest_path, mp4_path)


if __name__ == "__main__":
    main()
