import math
import os
import bpy
import bmesh
from mathutils import Vector, Quaternion, Matrix


# ---------------------------------------------------------------------------
# Color & Brand Token Utilities (Aurora Field Palette)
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


# Brand palette tokens requested by user
HEX_SAGE = "#9BC79F"
HEX_DEEP = "#0F271A"
HEX_OBSIDIAN = "#050807"
HEX_WHITE = "#FFFFFF"

SRGB_LIGHT_SURFACE = mix_srgb(HEX_SAGE, 0.12, HEX_WHITE)         # #9BC79F at 12% over white
SRGB_LIGHT_SURFACE_2 = mix_srgb(HEX_SAGE, 0.22, HEX_WHITE)       # #9BC79F at 22% over white
SRGB_LIGHT_SECONDARY = mix_srgb(HEX_SAGE, 0.24, HEX_WHITE)       # #9BC79F at 24% over white
SRGB_LIGHT_BORDERS = mix_srgb(HEX_DEEP, 0.16, HEX_WHITE)         # #0F271A at 16% over white
SRGB_DARK_SURFACE_2 = mix_srgb(HEX_DEEP, 0.70, HEX_OBSIDIAN)     # #0F271A at 70% with #050807
SRGB_SAGE = hex_to_srgb(HEX_SAGE)
SRGB_DEEP = hex_to_srgb(HEX_DEEP)
SRGB_OBSIDIAN = hex_to_srgb(HEX_OBSIDIAN)
SRGB_WHITE = hex_to_srgb(HEX_WHITE)


# ---------------------------------------------------------------------------
# Scene Reset & Collection Helpers
# ---------------------------------------------------------------------------
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    col = bpy.data.collections.new("BrandBot")
    scene.collection.children.link(col)
    return scene, col


def link_obj(obj, collection):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    collection.objects.link(obj)
    return obj


def set_smooth_and_subsurf(obj, levels=1, render_levels=2):
    if obj.type == "MESH":
        for poly in obj.data.polygons:
            poly.use_smooth = True
        if levels > 0:
            mod = obj.modifiers.new(name="Subsurf", type="SUBSURF")
            mod.levels = levels
            mod.render_levels = render_levels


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
# Material Creation
# ---------------------------------------------------------------------------
def make_principled_material(
    name: str,
    base_srgb,
    roughness: float = 0.3,
    metallic: float = 0.0,
    specular: float = 0.5,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.1,
    alpha: float = 1.0,
    emission_srgb=None,
    emission_strength: float = 0.0,
    subsurface_weight: float = 0.0,
):
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = srgb_to_linear_rgba(base_srgb, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Specular IOR Level"].default_value = specular
    bsdf.inputs["Coat Weight"].default_value = coat_weight
    bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    bsdf.inputs["Alpha"].default_value = alpha
    if subsurface_weight > 0.0:
        bsdf.inputs["Subsurface Weight"].default_value = subsurface_weight
        bsdf.inputs["Subsurface Scale"].default_value = 0.015
    if emission_srgb is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = srgb_to_linear_rgba(emission_srgb, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def create_materials():
    mats = {}

    mats["light_surface"] = make_principled_material(
        "Mat_LightSurface",
        SRGB_LIGHT_SURFACE,
        roughness=0.35,
        specular=0.42,
        coat_weight=0.10,
        coat_roughness=0.28,
        subsurface_weight=0.03,
    )

    mats["light_surface_2"] = make_principled_material(
        "Mat_LightSurface2",
        SRGB_LIGHT_SURFACE_2,
        roughness=0.35,
        specular=0.42,
        coat_weight=0.08,
        coat_roughness=0.30,
    )

    mats["light_secondary"] = make_principled_material(
        "Mat_LightSecondary",
        SRGB_LIGHT_SECONDARY,
        roughness=0.35,
        specular=0.42,
        coat_weight=0.08,
        coat_roughness=0.30,
    )

    mats["light_borders"] = make_principled_material(
        "Mat_LightBorders",
        SRGB_LIGHT_BORDERS,
        roughness=0.42,
        specular=0.38,
    )

    visor_mat = bpy.data.materials.new(name="Mat_DarkSurface2_Visor")
    nt = visor_mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Roughness"].default_value = 0.08
    bsdf.inputs["Metallic"].default_value = 0.02
    bsdf.inputs["Specular IOR Level"].default_value = 0.80
    bsdf.inputs["Coat Weight"].default_value = 0.90
    bsdf.inputs["Coat Roughness"].default_value = 0.08
    bsdf.inputs["Coat IOR"].default_value = 1.52

    lw = nt.nodes.new("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.35
    mix_col = nt.nodes.new("ShaderNodeMix")
    mix_col.data_type = "RGBA"
    mix_col.inputs[6].default_value = srgb_to_linear_rgba(SRGB_DARK_SURFACE_2, 1.0)
    mix_col.inputs[7].default_value = srgb_to_linear_rgba(SRGB_DEEP, 1.0)
    nt.links.new(lw.outputs["Facing"], mix_col.inputs[0])
    nt.links.new(mix_col.outputs[2], bsdf.inputs["Base Color"])
    mats["visor"] = visor_mat

    mats["dark_recess"] = make_principled_material(
        "Mat_DarkSurface2_Recess",
        SRGB_DARK_SURFACE_2,
        roughness=0.38,
        specular=0.35,
    )

    mats["dark_borders_glow"] = make_principled_material(
        "Mat_DarkBorders_VisorRim",
        SRGB_SAGE,
        roughness=0.22,
        emission_srgb=SRGB_SAGE,
        emission_strength=1.95,
    )
    mats["dark_borders_ear"] = make_principled_material(
        "Mat_DarkBorders_EarTrim",
        SRGB_SAGE,
        roughness=0.25,
        emission_srgb=SRGB_SAGE,
        emission_strength=0.90,
    )
    mats["dark_borders_translucent"] = make_principled_material(
        "Mat_DarkBorders",
        SRGB_SAGE,
        roughness=0.16,
        coat_weight=0.5,
        coat_roughness=0.08,
        alpha=0.18,
    )

    mats["dark_input_borders"] = make_principled_material(
        "Mat_DarkInputBorders",
        SRGB_SAGE,
        roughness=0.08,
        coat_weight=0.8,
        coat_roughness=0.04,
        alpha=0.22,
        emission_srgb=SRGB_SAGE,
        emission_strength=0.55,
    )

    mats["brand_sage"] = make_principled_material(
        "Mat_BrandSage",
        SRGB_SAGE,
        roughness=0.30,
        specular=0.45,
        coat_weight=0.16,
        coat_roughness=0.22,
    )

    mats["eye_core"] = make_principled_material(
        "Mat_EyeCore",
        SRGB_WHITE,
        roughness=0.1,
        emission_srgb=SRGB_LIGHT_SURFACE,
        emission_strength=6.5,
    )

    return mats


# ---------------------------------------------------------------------------
# Parametric Visor Bean/Goggles Contour Math
# ---------------------------------------------------------------------------
def visor_contour_sdf(x: float, z_rel: float) -> float:
    rx = 0.56
    rz = 0.355
    nx = x / rx
    bottom_lift = 0.145 * math.exp(-3.4 * nx * nx)
    nz = (z_rel - bottom_lift * 0.45) / (rz - bottom_lift * 0.55 if z_rel < 0 else rz)
    return (abs(nx) ** 2.45 + abs(nz) ** 2.35) ** (1.0 / 2.4)


def head_surface_point(x: float, z_rel: float, depth_offset: float = 0.0) -> Vector:
    rx, ry, rz = 0.78, 0.58, 0.59
    t = (x / rx) ** 2 + (z_rel / rz) ** 2
    t = min(t, 0.96)
    y = -ry * math.sqrt(max(0.0, 1.0 - t)) + depth_offset
    return Vector((x, y, 0.72 + z_rel))


def smoothstep(edge0: float, edge1: float, x: float) -> float:
    t = max(0.0, min(1.0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3.0 - 2.0 * t)


# ---------------------------------------------------------------------------
# Geometry Builders
# ---------------------------------------------------------------------------
def build_head_shell(col, mats):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=80, v_segments=56, radius=1.0)
    rx, ry, rz = 0.78, 0.58, 0.59
    z_center = 0.72

    for v in bm.verts:
        p = v.co.copy()
        x = p.x * rx
        y = p.y * ry
        z_rel = p.z * rz

        if y < 0.0:
            r_norm = visor_contour_sdf(x, z_rel - 0.01)
            inside = 1.0 - smoothstep(0.95, 1.06, r_norm)
            if inside > 0.0:
                y += 0.085 * inside

        v.co = Vector((x, y, z_center + z_rel))

    mesh = bpy.data.meshes.new("Head_Shell_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new("Head_Shell", mesh)
    link_obj(obj, col)
    obj.data.materials.append(mats["light_surface"])
    set_smooth_and_subsurf(obj, levels=1, render_levels=2)
    return obj


def build_visor_screen(col, mats):
    bm = bmesh.new()
    rings = 22
    segs = 80

    ring_verts = []
    for ir in range(1, rings + 1):
        frac = 0.04 + 0.96 * (ir - 1) / (rings - 1)
        row = []
        for iseg in range(segs):
            ang = 2.0 * math.pi * iseg / segs
            ca, sa = math.cos(ang), math.sin(ang)
            lo, hi = 0.05, 0.75
            for _ in range(20):
                mid = 0.5 * (lo + hi)
                if visor_contour_sdf(mid * ca, mid * sa) < 1.0:
                    lo = mid
                else:
                    hi = mid
            r_b = 0.5 * (lo + hi) * 1.01
            x = frac * r_b * ca
            z_rel = frac * r_b * sa + 0.01
            bulge = -0.020 * (1.0 - frac * frac)
            pt = head_surface_point(x, z_rel, depth_offset=0.058 + bulge)
            row.append(bm.verts.new(pt))
        ring_verts.append(row)

    bm.faces.new(ring_verts[0])
    for ir in range(rings - 1):
        for iseg in range(segs):
            nseg = (iseg + 1) % segs
            bm.faces.new((
                ring_verts[ir][iseg],
                ring_verts[ir + 1][iseg],
                ring_verts[ir + 1][nseg],
                ring_verts[ir][nseg],
            ))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    mesh = bpy.data.meshes.new("Visor_Screen_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new("Visor_Screen", mesh)
    link_obj(obj, col)
    obj.data.materials.append(mats["visor"])
    set_smooth_and_subsurf(obj, levels=1, render_levels=2)
    return obj


def build_visor_rim_and_border(col, mats):
    segs = 96
    pts = []
    for iseg in range(segs):
        ang = 2.0 * math.pi * iseg / segs
        ca, sa = math.cos(ang), math.sin(ang)
        lo, hi = 0.05, 0.75
        for _ in range(20):
            mid = 0.5 * (lo + hi)
            if visor_contour_sdf(mid * ca, mid * sa) < 1.0:
                lo = mid
            else:
                hi = mid
        r_b = 0.5 * (lo + hi) * 1.008
        pt = head_surface_point(r_b * ca, r_b * sa + 0.01, depth_offset=0.042)
        pts.append(pt)

    curve_data = bpy.data.curves.new("Visor_Rim_Curve", type="CURVE")
    curve_data.dimensions = "3D"
    curve_data.bevel_depth = 0.0068
    curve_data.bevel_resolution = 6
    spline = curve_data.splines.new("POLY")
    spline.points.add(len(pts) - 1)
    for i, p in enumerate(pts):
        spline.points[i].co = (p.x, p.y, p.z, 1.0)
    spline.use_cyclic_u = True

    rim_obj = bpy.data.objects.new("Visor_Rim_Glow", curve_data)
    link_obj(rim_obj, col)
    rim_obj.data.materials.append(mats["dark_borders_glow"])

    film_curve = curve_data.copy()
    film_curve.name = "Visor_InputBorder_Curve"
    film_curve.bevel_depth = 0.011
    film_obj = bpy.data.objects.new("Visor_Border_Overlay", film_curve)
    film_obj.location = (0.0, -0.003, 0.0)
    link_obj(film_obj, col)
    film_obj.data.materials.append(mats["dark_input_borders"])

    return convert_curve_to_mesh(rim_obj), convert_curve_to_mesh(film_obj)


def build_happy_eyes(col, mats):
    """Sleek upward-curving happy crescent eyes (◠ ◠) converted to mesh for rigging."""
    eyes = {}
    for side_name, sign in [("Right", -1.0), ("Left", 1.0)]:
        c_data = bpy.data.curves.new(f"Eye_{side_name}_Curve", type="CURVE")
        c_data.dimensions = "3D"
        c_data.bevel_depth = 0.016
        c_data.bevel_resolution = 8
        c_data.use_fill_caps = True

        n_pts = 17
        spline = c_data.splines.new("NURBS")
        spline.points.add(n_pts - 1)

        cx = sign * 0.235
        cz_rel = -0.005
        arc_w = 0.112
        arc_h = 0.056

        for i in range(n_pts):
            t = -1.0 + 2.0 * i / (n_pts - 1)
            x = cx + t * arc_w
            z_rel = cz_rel + arc_h * (1.0 - t * t) - 0.015
            pt = head_surface_point(x, z_rel, depth_offset=0.036)
            spline.points[i].co = (pt.x, pt.y, pt.z, 1.0)
            spline.points[i].radius = 0.72 + 0.34 * (1.0 - t * t)

        spline.use_endpoint_u = True
        spline.order_u = 4

        eye_obj = bpy.data.objects.new(f"Eye_{side_name}", c_data)
        link_obj(eye_obj, col)
        eye_obj.data.materials.append(mats["eye_core"])
        eyes[side_name] = convert_curve_to_mesh(eye_obj)

    return eyes


def build_head_crest(col, mats):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        x = v.co.x * 0.42
        y = v.co.y * 0.34
        z = v.co.z * 0.24
        top_t = v.co.z + 0.5
        x *= 1.0 - 0.18 * top_t
        y *= 1.0 - 0.16 * top_t
        z -= 0.03 * (x * x)
        v.co = Vector((x, y + 0.02, 1.33 + z))

    bmesh.ops.bevel(
        bm,
        geom=list(bm.edges),
        offset=0.045,
        segments=4,
        profile=0.5,
        affect="EDGES",
    )

    mesh = bpy.data.meshes.new("Head_Crest_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new("Head_Crest", mesh)
    link_obj(obj, col)
    obj.data.materials.append(mats["light_surface_2"])
    set_smooth_and_subsurf(obj, levels=1, render_levels=2)
    return obj


def build_ear_cups_and_antennas(col, mats):
    cups = {}
    rings_out = {}
    antennas = {}
    for side_name, sign in [("Right", -1.0), ("Left", 1.0)]:
        bm = bmesh.new()
        profile = [
            (0.00, 0.035),
            (0.088, 0.035),
            (0.110, 0.085),
            (0.120, 0.145),
            (0.160, 0.155),
            (0.212, 0.130),
            (0.238, 0.068),
            (0.236, -0.02),
            (0.205, -0.09),
            (0.00, -0.11),
        ]
        segs = 48
        rings = []
        for r_rad, x_out in profile:
            if r_rad == 0.0:
                rings.append([bm.verts.new((sign * x_out, 0.0, 0.0))])
            else:
                row = []
                for i in range(segs):
                    ang = 2.0 * math.pi * i / segs
                    y = r_rad * 0.92 * math.cos(ang)
                    z = r_rad * 1.08 * math.sin(ang)
                    row.append(bm.verts.new((sign * x_out, y, z)))
                rings.append(row)

        for idx in range(len(profile) - 1):
            r0, r1 = rings[idx], rings[idx + 1]
            if len(r0) == 1:
                for i in range(segs):
                    ni = (i + 1) % segs
                    tri = (r0[0], r1[i], r1[ni]) if sign > 0 else (r0[0], r1[ni], r1[i])
                    bm.faces.new(tri)
            elif len(r1) == 1:
                for i in range(segs):
                    ni = (i + 1) % segs
                    tri = (r0[i], r1[0], r0[ni]) if sign > 0 else (r0[ni], r1[0], r0[i])
                    bm.faces.new(tri)
            else:
                for i in range(segs):
                    ni = (i + 1) % segs
                    quad = (
                        (r0[i], r1[i], r1[ni], r0[ni])
                        if sign > 0
                        else (r0[ni], r1[ni], r1[i], r0[i])
                    )
                    bm.faces.new(quad)

        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

        for f in bm.faces:
            cen = f.calc_center_median()
            rad = math.hypot(cen.y, cen.z)
            x_out = cen.x * sign
            if rad < 0.116 and x_out > 0.02:
                f.material_index = 1
            elif rad < 0.138 and x_out > 0.11:
                f.material_index = 2
            else:
                f.material_index = 0

        mesh = bpy.data.meshes.new(f"EarCup_{side_name}_Mesh")
        bm.to_mesh(mesh)
        bm.free()

        cup_obj = bpy.data.objects.new(f"EarCup_{side_name}", mesh)
        cup_obj.location = (sign * 0.77, 0.00, 0.65)
        link_obj(cup_obj, col)
        cup_obj.data.materials.append(mats["light_surface_2"])
        cup_obj.data.materials.append(mats["dark_recess"])
        cup_obj.data.materials.append(mats["light_borders"])
        set_smooth_and_subsurf(cup_obj, levels=1, render_levels=2)
        cups[side_name] = cup_obj

        ring_curve = bpy.data.curves.new(f"EarRing_{side_name}_Curve", type="CURVE")
        ring_curve.dimensions = "3D"
        ring_curve.bevel_depth = 0.0045
        ring_curve.bevel_resolution = 4
        sp = ring_curve.splines.new("POLY")
        n_ring = 36
        sp.points.add(n_ring - 1)
        for i in range(n_ring):
            ang = 2.0 * math.pi * i / n_ring
            sp.points[i].co = (
                sign * 0.128,
                0.106 * 0.92 * math.cos(ang),
                0.106 * 1.08 * math.sin(ang),
                1.0,
            )
        sp.use_cyclic_u = True
        ring_obj = bpy.data.objects.new(f"EarRing_{side_name}", ring_curve)
        ring_obj.location = cup_obj.location
        link_obj(ring_obj, col)
        ring_obj.data.materials.append(mats["dark_borders_ear"])
        rings_out[side_name] = convert_curve_to_mesh(ring_obj)

        bm_ant = bmesh.new()
        bmesh.ops.create_cube(bm_ant, size=1.0)
        for v in bm_ant.verts:
            vx = v.co.x
            vy = v.co.y
            vz = v.co.z + 0.5
            x = vx * 0.105 * (1.0 - 0.20 * vz)
            y = vy * 0.160 * (1.0 - 0.18 * vz)
            is_outer = (vx * sign) > 0.0
            top_h = 0.29 if is_outer else 0.39
            z = vz * top_h
            x -= sign * 0.022 * vz
            v.co = Vector((x, y, z))

        bmesh.ops.bevel(
            bm_ant,
            geom=list(bm_ant.edges),
            offset=0.016,
            segments=3,
            profile=0.5,
            affect="EDGES",
        )

        ant_mesh = bpy.data.meshes.new(f"Antenna_{side_name}_Mesh")
        bm_ant.to_mesh(ant_mesh)
        bm_ant.free()

        ant_obj = bpy.data.objects.new(f"Antenna_{side_name}", ant_mesh)
        ant_obj.location = (sign * 0.77, 0.00, 0.83)
        link_obj(ant_obj, col)
        ant_obj.data.materials.append(mats["brand_sage"])
        set_smooth_and_subsurf(ant_obj, levels=1, render_levels=2)
        antennas[side_name] = ant_obj

    return cups, rings_out, antennas


def build_torso_and_waist(col, mats):
    bm = bmesh.new()
    profile = [
        (0.000, -0.74),
        (0.115, -0.71),
        (0.235, -0.61),
        (0.335, -0.45),
        (0.395, -0.28),
        (0.402, -0.228),
        (0.386, -0.223),
        (0.386, -0.213),
        (0.406, -0.208),
        (0.435, -0.05),
        (0.445, 0.08),
        (0.415, 0.19),
        (0.310, 0.25),
        (0.000, 0.27),
    ]
    segs = 56
    rings = []
    for r, z in profile:
        if r == 0.0:
            rings.append([bm.verts.new((0.0, 0.0, z))])
        else:
            row = []
            for i in range(segs):
                ang = 2.0 * math.pi * i / segs
                x = r * 1.04 * math.cos(ang)
                y = r * 0.90 * math.sin(ang)
                row.append(bm.verts.new((x, y, z)))
            rings.append(row)

    for idx in range(len(profile) - 1):
        r0, r1 = rings[idx], rings[idx + 1]
        if len(r0) == 1:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((r0[0], r1[ni], r1[i]))
        elif len(r1) == 1:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((r0[i], r0[ni], r1[0]))
        else:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    for f in bm.faces:
        cz = f.calc_center_median().z
        if -0.226 <= cz <= -0.210:
            f.material_index = 1
        elif cz < -0.226:
            f.material_index = 2
        elif cz > 0.215:
            f.material_index = 3
        else:
            f.material_index = 0

    mesh = bpy.data.meshes.new("Torso_Body_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new("Torso_Body", mesh)
    link_obj(obj, col)
    obj.data.materials.append(mats["light_surface"])
    obj.data.materials.append(mats["dark_recess"])
    obj.data.materials.append(mats["light_secondary"])
    obj.data.materials.append(mats["light_borders"])
    set_smooth_and_subsurf(obj, levels=1, render_levels=2)
    return obj


def build_chest_shield(col, mats):
    bm = bmesh.new()
    n_arc = 52
    n_rings = 6

    def shield_contour(theta):
        ct, st = math.cos(theta), math.sin(theta)
        if st >= 0.0:
            u = 0.268 * (abs(ct) ** 0.70) * (1.0 if ct >= 0 else -1.0)
            v = 0.145 * (st ** 0.45) + 0.025 * (1.0 - ct * ct)
        else:
            s_dn = -st
            u = 0.268 * (abs(ct) ** 0.90) * (1.0 - 0.18 * s_dn) * (1.0 if ct >= 0 else -1.0)
            v = -0.280 * (s_dn ** 0.85)
        return u, v

    def project_onto_torso(u, v, thickness_offset):
        z_torso = -0.220 + v
        t_z = (z_torso + 0.52) / 0.54
        r_tor = 0.32 + 0.12 * max(0.0, min(1.0, t_z))
        x = u
        inner = max(0.05, 1.0 - (x / (r_tor * 1.04)) ** 2)
        y_tor = -r_tor * 0.90 * math.sqrt(inner)
        nrm = Vector((x * 0.55, -1.0, -0.18 if v < 0 else 0.05)).normalized()
        return Vector((x, y_tor, z_torso)) + nrm * thickness_offset

    front_rings = []
    back_rings = []
    for ir in range(n_rings):
        frac = 0.08 + 0.92 * ir / (n_rings - 1)
        f_row = []
        b_row = []
        dome = 0.012 * (1.0 - frac * frac)
        for i in range(n_arc):
            th = 2.0 * math.pi * i / n_arc
            u, v = shield_contour(th)
            f_row.append(bm.verts.new(project_onto_torso(frac * u, frac * v, 0.050 + dome)))
            b_row.append(bm.verts.new(project_onto_torso(frac * u, frac * v, -0.012)))
        front_rings.append(f_row)
        back_rings.append(b_row)

    bm.faces.new(list(reversed(front_rings[0])))
    bm.faces.new(back_rings[0])

    for ir in range(n_rings - 1):
        for i in range(n_arc):
            ni = (i + 1) % n_arc
            bm.faces.new((
                front_rings[ir][ni],
                front_rings[ir][i],
                front_rings[ir + 1][i],
                front_rings[ir + 1][ni],
            ))
            bm.faces.new((
                back_rings[ir][i],
                back_rings[ir][ni],
                back_rings[ir + 1][ni],
                back_rings[ir + 1][i],
            ))

    f_outer = front_rings[-1]
    b_outer = back_rings[-1]
    for i in range(n_arc):
        ni = (i + 1) % n_arc
        bm.faces.new((f_outer[i], f_outer[ni], b_outer[ni], b_outer[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    rim_edges = [
        e for e in bm.edges
        if all(v in f_outer for v in e.verts) or all(v in b_outer for v in e.verts)
    ]
    bmesh.ops.bevel(
        bm,
        geom=rim_edges,
        offset=0.020,
        segments=3,
        profile=0.5,
        affect="EDGES",
    )

    mesh = bpy.data.meshes.new("Chest_Shield_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new("Chest_Shield", mesh)
    link_obj(obj, col)
    obj.data.materials.append(mats["brand_sage"])
    set_smooth_and_subsurf(obj, levels=1, render_levels=2)
    return obj


def build_arm(col, mats, name: str, shoulder_pos: Vector, aim_dir: Vector, length: float = 0.56):
    bm = bmesh.new()
    profile = [
        (0.000, 0.12),
        (0.115, 0.09),
        (0.158, 0.00),
        (0.168, -0.16),
        (0.162, -0.32),
        (0.134, -0.44),
        (0.078, -0.51),
        (0.000, -0.54),
    ]
    segs = 36
    rings = []
    scale_len = length / 0.54
    for r, z_loc in profile:
        z = z_loc * scale_len
        if r == 0.0:
            rings.append([bm.verts.new((0.0, 0.0, z))])
        else:
            row = []
            for i in range(segs):
                ang = 2.0 * math.pi * i / segs
                row.append(bm.verts.new((r * math.cos(ang), r * 0.90 * math.sin(ang), z)))
            rings.append(row)

    for idx in range(len(profile) - 1):
        r0, r1 = rings[idx], rings[idx + 1]
        if len(r0) == 1:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((r0[0], r1[ni], r1[i]))
        elif len(r1) == 1:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((r0[i], r0[ni], r1[0]))
        else:
            for i in range(segs):
                ni = (i + 1) % segs
                bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)

    mesh = bpy.data.meshes.new(f"{name}_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    obj.location = shoulder_pos
    obj.rotation_euler = aim_dir.normalized().to_track_quat("-Z", "Y").to_euler()
    link_obj(obj, col)
    obj.data.materials.append(mats["light_secondary"])
    set_smooth_and_subsurf(obj, levels=1, render_levels=2)
    return obj


# ---------------------------------------------------------------------------
# Rigging & Skinning (Armature BrandBot_Rig)
# ---------------------------------------------------------------------------
ARM_RIGHT_SHOULDER = Vector((-0.36, 0.01, 0.06))
ARM_RIGHT_REST_AIM = Vector((-0.52, -0.12, -0.84)).normalized()

ARM_LEFT_SHOULDER = Vector((0.36, 0.01, 0.06))
ARM_LEFT_REST_AIM = Vector((0.52, -0.12, -0.84)).normalized()


def build_rig_and_bind(col, part_bone_map):
    """Creates BrandBot_Rig armature and binds every robot mesh cleanly to its owning bone."""
    arm_data = bpy.data.armatures.new("BrandBot_Armature")
    arm_data.display_type = "STICK"
    rig_obj = bpy.data.objects.new("BrandBot_Rig", arm_data)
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

    b_root = add_bone("Root", (0.0, 0.0, 0.0), (0.0, 0.0, 0.25))
    b_body = add_bone("Body", (0.0, 0.0, -0.35), (0.0, 0.0, 0.22), b_root)
    b_head = add_bone("Head", (0.0, 0.0, 0.22), (0.0, 0.0, 1.32), b_body)

    add_bone("Antenna.L", (0.77, 0.00, 0.83), (0.75, 0.00, 1.22), b_head)
    add_bone("Antenna.R", (-0.77, 0.00, 0.83), (-0.75, 0.00, 1.22), b_head)

    # Eye bones point strictly along +Z with head centered on the crescent surface
    # so local Y scale squashes the crescent cleanly in place on the visor
    eye_l_cen = head_surface_point(0.235, 0.008, depth_offset=0.036)
    eye_r_cen = head_surface_point(-0.235, 0.008, depth_offset=0.036)
    add_bone("Eye.L", eye_l_cen, eye_l_cen + Vector((0.0, 0.0, 0.08)), b_head)
    add_bone("Eye.R", eye_r_cen, eye_r_cen + Vector((0.0, 0.0, 0.08)), b_head)

    add_bone("Arm.L", ARM_LEFT_SHOULDER, ARM_LEFT_SHOULDER + ARM_LEFT_REST_AIM * 0.56, b_body)
    add_bone("Arm.R", ARM_RIGHT_SHOULDER, ARM_RIGHT_SHOULDER + ARM_RIGHT_REST_AIM * 0.56, b_body)

    # Record each bone's rest 3x3 rotation matrix in world space for exact pose aiming
    bone_rest_rots = {b.name: b.matrix.to_3x3().copy() for b in eb}

    bpy.ops.object.mode_set(mode="OBJECT")

    # Bind every mesh to its owning bone with weight 1.0 and ARMATURE modifier before SUBSURF
    for obj, bone_name in part_bone_map.items():
        # Preserve world transform when parenting to rig_obj
        world_mat = obj.matrix_world.copy()
        obj.parent = rig_obj
        obj.matrix_parent_inverse = rig_obj.matrix_world.inverted()
        obj.matrix_world = world_mat

        vg = obj.vertex_groups.new(name=bone_name)
        all_verts = [v.index for v in obj.data.vertices]
        vg.add(all_verts, 1.0, "REPLACE")

        arm_mod = obj.modifiers.new(name="Armature", type="ARMATURE")
        arm_mod.object = rig_obj
        arm_mod.use_vertex_groups = True

        # Ensure Armature runs before Subsurf for smooth organic deformation
        if len(obj.modifiers) > 1:
            bpy.context.view_layer.objects.active = obj
            while obj.modifiers[0].name != "Armature":
                bpy.ops.object.modifier_move_up(modifier="Armature")

    return rig_obj, bone_rest_rots


# ---------------------------------------------------------------------------
# Animation: Eye Blink + Hand Wave + Drop Back to Neutral
# ---------------------------------------------------------------------------
def pose_quat_to_aim(rest_rot_3x3: Matrix, target_dir: Vector, prev_quat: Quaternion = None) -> Quaternion:
    """Computes exact bone-local quaternion rotating rest +Y axis to target_dir in world space."""
    target_local = (rest_rot_3x3.inverted() @ target_dir.normalized()).normalized()
    q = Vector((0.0, 1.0, 0.0)).rotation_difference(target_local)
    if prev_quat is not None and q.dot(prev_quat) < 0.0:
        q = -q
    return q


def animate_wave_and_blink(scene, rig_obj, bone_rest_rots):
    scene.frame_start = 1
    scene.frame_end = 120
    scene.render.fps = 24

    bpy.ops.object.select_all(action="DESELECT")
    bpy.context.view_layer.objects.active = rig_obj
    rig_obj.select_set(True)
    bpy.ops.object.mode_set(mode="POSE")

    rig_obj.animation_data_create()
    action = bpy.data.actions.new("WaveAndBlink")
    rig_obj.animation_data.action = action

    pb = rig_obj.pose.bones
    for b in pb:
        b.rotation_mode = "QUATERNION"

    # 1. Right-side Hand (Arm.L, +X) Wave -> Drop Back Down to Neutral
    arm_l = pb["Arm.L"]
    rest_l = bone_rest_rots["Arm.L"]

    arm_l_keyframes = [
        (1, ARM_LEFT_REST_AIM),
        (10, ARM_LEFT_REST_AIM),
        (24, Vector((0.83, -0.10, 0.56))),   # Raised waving pose (reference pose)
        (34, Vector((0.68, -0.12, 0.72))),   # Wave inward
        (44, Vector((0.91, -0.10, 0.38))),   # Wave outward
        (54, Vector((0.68, -0.12, 0.72))),   # Wave inward
        (64, Vector((0.91, -0.10, 0.38))),   # Wave outward
        (74, Vector((0.76, -0.11, 0.64))),   # Wave finish
        (94, ARM_LEFT_REST_AIM),             # Drop down to neutral
        (99, Vector((0.46, -0.12, -0.88))),  # Gentle soft settle overshoot
        (106, ARM_LEFT_REST_AIM),            # Exact neutral rest
        (120, ARM_LEFT_REST_AIM),
    ]
    prev_q = None
    for frame, aim in arm_l_keyframes:
        q = pose_quat_to_aim(rest_l, aim, prev_q)
        prev_q = q
        arm_l.rotation_quaternion = q
        arm_l.keyframe_insert(data_path="rotation_quaternion", frame=frame)

    # 2. Eye Blinks (Eye.L & Eye.R scale on bone local Y = vertical)
    eye_l = pb["Eye.L"]
    eye_r = pb["Eye.R"]
    blink_keys = [
        (1, (1.0, 1.0, 1.0)),
        (44, (1.0, 1.0, 1.0)),
        (48, (1.06, 0.06, 1.0)),
        (50, (1.06, 0.06, 1.0)),
        (54, (1.0, 1.0, 1.0)),
        (102, (1.0, 1.0, 1.0)),
        (106, (1.06, 0.06, 1.0)),
        (108, (1.06, 0.06, 1.0)),
        (112, (1.0, 1.0, 1.0)),
        (120, (1.0, 1.0, 1.0)),
    ]
    for frame, sc in blink_keys:
        eye_l.scale = sc
        eye_r.scale = sc
        eye_l.keyframe_insert(data_path="scale", frame=frame)
        eye_r.keyframe_insert(data_path="scale", frame=frame)

    # 3. Subtle Floating Body Bob (2 gentle cycles across 120 frames)
    body = pb["Body"]
    for f in range(1, 121, 15):
        phase = 2.0 * math.pi * (f - 1) / 60.0
        body.location = (0.0, 0.0, 0.028 * math.sin(phase))
        body.keyframe_insert(data_path="location", frame=f)
    body.location = (0.0, 0.0, 0.0)
    body.keyframe_insert(data_path="location", frame=120)

    # 4. Friendly Head Tilt during Wave -> Return to 0 at Neutral
    head = pb["Head"]
    head_keys = [
        (1, (0.0, 0.0, 0.0)),
        (10, (0.0, 0.0, 0.0)),
        (24, (-0.03, -0.07, 0.04)),   # Gentle friendly tilt toward waving hand
        (48, (-0.02, -0.09, 0.05)),
        (74, (-0.03, -0.06, 0.03)),
        (96, (0.0, 0.0, 0.0)),
        (120, (0.0, 0.0, 0.0)),
    ]
    for frame, (rx, ry, rz) in head_keys:
        q = Quaternion((1.0, 0.0, 0.0, 0.0))
        q = Quaternion((0.0, 0.0, 1.0), rz) @ Quaternion((0.0, 1.0, 0.0), ry) @ Quaternion((1.0, 0.0, 0.0), rx)
        head.rotation_quaternion = q
        head.keyframe_insert(data_path="rotation_quaternion", frame=frame)

    # 5. Subtle Relaxed Sway on Arm.R (-X) and Antennas
    arm_r = pb["Arm.R"]
    rest_r = bone_rest_rots["Arm.R"]
    arm_r_keys = [
        (1, ARM_RIGHT_REST_AIM),
        (30, Vector((-0.56, -0.12, -0.82))),
        (60, Vector((-0.49, -0.12, -0.86))),
        (95, ARM_RIGHT_REST_AIM),
        (120, ARM_RIGHT_REST_AIM),
    ]
    prev_qr = None
    for frame, aim in arm_r_keys:
        qr = pose_quat_to_aim(rest_r, aim, prev_qr)
        prev_qr = qr
        arm_r.rotation_quaternion = qr
        arm_r.keyframe_insert(data_path="rotation_quaternion", frame=frame)

    ant_l = pb["Antenna.L"]
    ant_r = pb["Antenna.R"]
    for frame, ang in [(1, 0.0), (24, -0.05), (49, 0.06), (74, -0.04), (98, 0.03), (120, 0.0)]:
        qa = Quaternion((0.0, 1.0, 0.0), ang)
        ant_l.rotation_quaternion = qa
        ant_r.rotation_quaternion = Quaternion((0.0, 1.0, 0.0), -ang)
        ant_l.keyframe_insert(data_path="rotation_quaternion", frame=frame)
        ant_r.keyframe_insert(data_path="rotation_quaternion", frame=frame)

    # Ensure smooth AUTO_CLAMPED Bezier handles across Blender 5.0 Action channelbags
    if getattr(action, "layers", None):
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        for kp in fc.keyframe_points:
                            kp.interpolation = "BEZIER"
                            kp.handle_left_type = "AUTO_CLAMPED"
                            kp.handle_right_type = "AUTO_CLAMPED"

    bpy.ops.object.mode_set(mode="OBJECT")
    scene.frame_set(1)
    return action


# ---------------------------------------------------------------------------
# Studio Lighting, Soft Visor Reflector, Compositor Bloom & Camera Setup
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
    bg_env.inputs["Strength"].default_value = 0.52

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
        lobj.visible_glossy = False
        link_obj(lobj, col)
        return lobj

    add_area_light("Key_Light_UpperRight", (1.65, -2.7, 2.35), (0.0, -0.2, 0.55), 98.0, 1.4, (1.0, 1.0, 1.0))
    add_area_light("Fill_Light_Left", (-3.0, -2.0, 0.8), (0.0, 0.0, 0.35), 48.0, 2.6, SRGB_LIGHT_SURFACE)
    add_area_light("Rim_Light_Back", (0.0, 2.9, 2.4), (0.0, 0.0, 0.5), 62.0, 2.4, (1.0, 1.0, 1.0))
    add_area_light("Under_Bounce_Sage", (-0.2, -1.6, -2.2), (0.0, 0.0, 0.0), 30.0, 2.4, SRGB_SAGE)

    bm = bmesh.new()
    bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=0.65)
    mesh = bpy.data.meshes.new("Visor_Reflector_Mesh")
    bm.to_mesh(mesh)
    bm.free()

    ref_mat = bpy.data.materials.new("Mat_VisorReflector")
    rnt = ref_mat.node_tree
    rnt.nodes.clear()
    em = rnt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = srgb_to_linear_rgba(SRGB_LIGHT_SURFACE, 1.0)
    em.inputs["Strength"].default_value = 0.45
    rout = rnt.nodes.new("ShaderNodeOutputMaterial")
    rnt.links.new(em.outputs["Emission"], rout.inputs["Surface"])

    ref_obj = bpy.data.objects.new("Visor_Reflector_Card", mesh)
    ref_obj.location = Vector((0.85, -1.65, 1.48))
    ref_dir = Vector((0.12, -0.50, 0.85)) - ref_obj.location
    ref_obj.rotation_euler = ref_dir.to_track_quat("-Z", "Y").to_euler()
    ref_obj.data.materials.append(ref_mat)
    ref_obj.visible_camera = False
    ref_obj.visible_diffuse = False
    ref_obj.visible_transmission = False
    ref_obj.visible_shadow = False
    ref_obj.visible_glossy = True
    link_obj(ref_obj, col)


def setup_compositor(scene):
    ng = bpy.data.node_groups.new("BrandBotCompositor", "CompositorNodeTree")
    scene.compositing_node_group = ng
    ng.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")

    rl = ng.nodes.new("CompositorNodeRLayers")
    glare = ng.nodes.new("CompositorNodeGlare")
    out = ng.nodes.new("NodeGroupOutput")

    glare.inputs["Type"].default_value = "Fog Glow"
    glare.inputs["Quality"].default_value = "High"
    glare.inputs["Threshold"].default_value = 1.35
    glare.inputs["Strength"].default_value = 0.65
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


def configure_cycles_stills(scene, resolution=768, samples=32):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.max_bounces = 8
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 4
    scene.cycles.transparent_max_bounces = 6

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
# Main Build, Rig, Animate & Export Pipeline
# ---------------------------------------------------------------------------
def main():
    out_dir = r"C:\Users\gigan\bot\blender_assets"
    render_dir = os.path.join(out_dir, "renders")
    os.makedirs(render_dir, exist_ok=True)

    scene, col = reset_scene()
    mats = create_materials()

    # Build character parts (arms in symmetric neutral hanging rest pose)
    head = build_head_shell(col, mats)
    visor = build_visor_screen(col, mats)
    rim_glow, border_overlay = build_visor_rim_and_border(col, mats)
    eyes = build_happy_eyes(col, mats)
    crest = build_head_crest(col, mats)
    cups, ear_rings, antennas = build_ear_cups_and_antennas(col, mats)
    torso = build_torso_and_waist(col, mats)
    shield = build_chest_shield(col, mats)

    arm_r = build_arm(
        col,
        mats,
        "Arm_Right",
        shoulder_pos=ARM_RIGHT_SHOULDER,
        aim_dir=ARM_RIGHT_REST_AIM,
        length=0.56,
    )
    arm_l = build_arm(
        col,
        mats,
        "Arm_Left",
        shoulder_pos=ARM_LEFT_SHOULDER,
        aim_dir=ARM_LEFT_REST_AIM,
        length=0.60,
    )

    part_bone_map = {
        torso: "Body",
        shield: "Body",
        head: "Head",
        visor: "Head",
        rim_glow: "Head",
        border_overlay: "Head",
        crest: "Head",
        cups["Left"]: "Head",
        cups["Right"]: "Head",
        ear_rings["Left"]: "Head",
        ear_rings["Right"]: "Head",
        antennas["Left"]: "Antenna.L",
        antennas["Right"]: "Antenna.R",
        eyes["Left"]: "Eye.L",
        eyes["Right"]: "Eye.R",
        arm_l: "Arm.L",
        arm_r: "Arm.R",
    }

    rig_obj, bone_rest_rots = build_rig_and_bind(col, part_bone_map)
    animate_wave_and_blink(scene, rig_obj, bone_rest_rots)

    setup_world_and_lighting(scene, col)
    setup_compositor(scene)

    target = Vector((0.0, 0.0, 0.34))
    cam_hero = create_camera_looking_at("Cam_Hero3Q", (-1.55, -4.15, 0.58), target, lens=65.0, col=col)
    cam_front = create_camera_looking_at("Cam_Front", (0.0, -4.5, 0.38), target, lens=65.0, col=col)
    create_camera_looking_at("Cam_Side", (-4.5, 0.0, 0.38), target, lens=65.0, col=col)
    create_camera_looking_at("Cam_Back", (0.8, 4.4, 0.55), target, lens=65.0, col=col)

    scene.camera = cam_front
    scene.frame_set(44)
    configure_cycles_stills(scene, resolution=768, samples=32)

    # Save rigged & animated .blend
    blend_path = os.path.join(out_dir, "brand_bot.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)

    # Export rigged & animated character-only .glb
    bpy.ops.object.select_all(action="DESELECT")
    rig_obj.select_set(True)
    for obj in part_bone_map:
        obj.select_set(True)

    glb_path = os.path.join(out_dir, "brand_bot.glb")
    bpy.ops.export_scene.gltf(
        filepath=glb_path,
        export_format="GLB",
        use_selection=True,
        export_materials="EXPORT",
        export_animations=True,
        export_apply=False,
    )

    # Render 4 keyframe stills in Cycles to verify pose, blink, and drop-to-neutral
    keyframe_stills = [
        (1, os.path.join(render_dir, "anim_001_neutral.png")),
        (44, os.path.join(render_dir, "anim_044_wave.png")),
        (49, os.path.join(render_dir, "anim_049_blink_wave.png")),
        (115, os.path.join(render_dir, "anim_115_neutral_drop.png")),
    ]
    for frame, path in keyframe_stills:
        scene.frame_set(frame)
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)

    # Render full 120-frame MP4 animation via EEVEE from front view
    mp4_path = os.path.join(render_dir, "brand_bot_wave_blink.mp4")
    render_mp4_animation(scene, cam_front, mp4_path, resolution=640, samples=16)

    print("RIG_AND_ANIM_COMPLETE", blend_path, glb_path, mp4_path)


if __name__ == "__main__":
    main()
