"""Shared Blender parts. Metres, Z up, front faces -Y, floor at Z = 0."""
import math
import bpy
import bmesh
import numpy as np

TAU = math.tau


# ── Materials ────────────────────────────────────────────────────────────────
def linear(hex_colour):
    out = []
    for i in (1, 3, 5):
        c = int(hex_colour[i:i + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return (*out, 1.0)


def material(name, colour="#ffffff", rough=0.4, metal=0.0, alpha=1.0, image=None, image_alpha=False):
    existing = bpy.data.materials.get(name)
    if existing:
        return existing
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = linear(colour)
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Metallic"].default_value = metal
    bsdf.inputs["Alpha"].default_value = alpha
    if image:
        tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
        tex.image = image
        mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        if image_alpha:
            mat.node_tree.links.new(tex.outputs["Alpha"], bsdf.inputs["Alpha"])
    if alpha < 1 or image_alpha:
        mat.surface_render_method = "BLENDED"
    mat.use_backface_culling = alpha == 1
    return mat


# ── Catalogue photo -> label texture ─────────────────────────────────────────
class Photo:
    def __init__(self, path, origin=(0, 0)):
        img = bpy.data.images.load(path)
        w, h = img.size
        px = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        self.px = px.reshape(h, w, 4)[::-1]  # row 0 at the top
        self.origin = origin
        bpy.data.images.remove(img)

    def warp(self, name, quad, size, out_dir, key=None):
        """quad: TL, TR, BR, BL in photo pixels (after origin). key="light"
        keeps only light print as white on transparent; key="print" keeps
        everything except the white body around it; key="warm" replaces a warm
        studio background with the body colour."""
        quad = [(x + self.origin[0], y + self.origin[1]) for x, y in quad]
        w, h = size
        src = [(0, 0), (w - 1, 0), (w - 1, h - 1), (0, h - 1)]
        a, b = [], []
        for (u, v), (x, y) in zip(src, quad):
            a += [[u, v, 1, 0, 0, 0, -u * x, -v * x], [0, 0, 0, u, v, 1, -u * y, -v * y]]
            b += [x, y]
        m = np.append(np.linalg.solve(np.array(a, float), np.array(b, float)), 1).reshape(3, 3)
        uu, vv = np.meshgrid(np.arange(w), np.arange(h))
        p = m @ np.stack([uu.ravel(), vv.ravel(), np.ones(w * h)])
        x, y = p[0] / p[2], p[1] / p[2]
        ph, pw = self.px.shape[:2]
        x, y = np.clip(x, 0, pw - 1.001), np.clip(y, 0, ph - 1.001)
        x0, y0 = x.astype(int), y.astype(int)
        fx, fy = (x - x0)[:, None], (y - y0)[:, None]
        g = self.px
        out = (g[y0, x0] * (1 - fx) * (1 - fy) + g[y0, x0 + 1] * fx * (1 - fy)
               + g[y0 + 1, x0] * (1 - fx) * fy + g[y0 + 1, x0 + 1] * fx * fy).reshape(h, w, 4)
        out[..., 3] = 1
        if key == "light":
            luma = out[..., :3] @ np.array([0.2126, 0.7152, 0.0722])
            low, high = np.percentile(luma, 40), np.percentile(luma, 99)
            out[..., 3] = np.clip((luma - low) / max(high - low, 1e-3) * 1.6 - 0.45, 0, 1)
            out[..., :3] = 1
        elif key == "print":
            low, high = out[..., :3].min(-1), out[..., :3].max(-1)
            out[..., 3] = np.clip(np.maximum((0.74 - low) / 0.14, (high - low - 0.12) / 0.1), 0, 1)
        elif key == "warm":
            warm = np.clip((out[..., 0] - out[..., 2] - 0.05) / 0.05, 0, 1) * (out[..., 0] > 0.6)
            # Only from the outer edge inwards, never inside the artwork.
            keep = np.minimum(np.arange(w), np.arange(w)[::-1]) / w > 0.13
            warm = np.where(keep[None, :], 0, warm)[..., None]
            out[..., :3] = out[..., :3] * (1 - warm) + 0.9 * warm
        img = bpy.data.images.new(name, w, h, alpha=key in ("light", "print"))
        img.pixels.foreach_set(out[::-1].astype(np.float32).ravel())
        img.file_format = "PNG" if key in ("light", "print") else "JPEG"
        img.filepath_raw = f"{out_dir}/{name}.{'png' if key in ('light', 'print') else 'jpg'}"
        img.save()
        img.pack()
        return img


def rect(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


# ── Geometry ─────────────────────────────────────────────────────────────────
def mesh(name, verts, faces, mat, uvs=None, smooth=40):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], [], faces)
    if uvs:
        layer = me.uv_layers.new(name="UVMap")
        for loop in me.loops:
            layer.data[loop.index].uv = uvs[loop.vertex_index]
    me.materials.append(mat)
    ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    bm = bmesh.new()
    bm.from_mesh(me)
    if uvs is None:
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    if smooth:
        smooth_by_angle(ob, smooth)
    return ob


def smooth_by_angle(ob, degrees=40):
    me = ob.data
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(degrees))


def rings(name, loops, mat, smooth=40, cap=True):
    """Skin a stack of equal-length closed loops."""
    n = len(loops[0])
    verts = [v for loop in loops for v in loop]
    faces = [(i * n + j, i * n + (j + 1) % n, (i + 1) * n + (j + 1) % n, (i + 1) * n + j)
             for i in range(len(loops) - 1) for j in range(n)]
    if cap:
        faces += [tuple(reversed(range(n))), tuple(range((len(loops) - 1) * n, len(loops) * n))]
    return mesh(name, verts, faces, mat, smooth=smooth)


def lathe(name, profile, mat, centre=(0, 0), seg=48, smooth=35):
    """profile: (radius, z) from bottom to top."""
    cx, cy = centre
    return rings(name, [[(cx + max(r, 1e-4) * math.cos(TAU * j / seg), cy + max(r, 1e-4) * math.sin(TAU * j / seg), z)
                         for j in range(seg)] for r, z in profile], mat, smooth)


def rounded_rect(w, d, r, cx=0, cy=0, corner=6):
    r = min(r, w / 2 - 1e-4, d / 2 - 1e-4)
    pts = []
    for sx, sy, start in ((1, 1, 0), (-1, 1, 0.25), (-1, -1, 0.5), (1, -1, 0.75)):
        for k in range(corner + 1):
            a = TAU * (start + 0.25 * k / corner)
            pts.append((cx + sx * (w / 2 - r) + r * math.cos(a), cy + sy * (d / 2 - r) + r * math.sin(a)))
    return pts


def loft(name, sections, mat, smooth=40, corner=6):
    """sections: (z, width, depth, radius, cy)."""
    return rings(name, [[(x, y, z) for x, y in rounded_rect(w, d, r, 0, cy, corner)]
                        for z, w, d, r, cy in sections], mat, smooth)


def box(name, size, at, mat, bevel=0.0, segments=3):
    bpy.ops.mesh.primitive_cube_add(size=1, location=at)
    ob = bpy.context.object
    ob.name = name
    ob.scale = size
    bpy.ops.object.transform_apply(location=True, rotation=False, scale=True)
    ob.data.materials.append(mat)
    if bevel:
        bevel_edges(ob, bevel, segments)
    smooth_by_angle(ob)
    return ob


def bevel_edges(ob, width, segments=3, angle=30):
    mod = ob.modifiers.new("bevel", "BEVEL")
    mod.width, mod.segments, mod.limit_method, mod.angle_limit = width, segments, "ANGLE", math.radians(angle)
    apply(ob, mod)


def apply(ob, mod):
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.modifier_apply(modifier=mod.name)


def cut(ob, tool):
    mod = ob.modifiers.new("cut", "BOOLEAN")
    mod.operation, mod.object, mod.solver = "DIFFERENCE", tool, "EXACT"
    apply(ob, mod)
    bpy.data.objects.remove(tool)
    smooth_by_angle(ob)


def extrude_profile(name, profile, width, mat, bevel=0.0, cx=0):
    """profile: (y, z) polygon, extruded along X."""
    n = len(profile)
    verts = [(cx - width / 2, y, z) for y, z in profile] + [(cx + width / 2, y, z) for y, z in profile]
    faces = [tuple(range(n)), tuple(reversed(range(n, 2 * n)))]
    faces += [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)]
    ob = mesh(name, verts, faces, mat)
    if bevel:
        bevel_edges(ob, bevel, 4, 25)
        smooth_by_angle(ob)
    return ob


def tube(name, points, radius, mat, seg=12):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions, curve.bevel_depth, curve.bevel_resolution, curve.use_fill_caps = "3D", radius, max(1, seg // 4), True
    spline = curve.splines.new("POLY")
    spline.points.add(len(points) - 1)
    for p, co in zip(spline.points, points):
        p.co = (*co, 1)
    tmp = bpy.data.objects.new(name, curve)
    bpy.context.collection.objects.link(tmp)
    me = bpy.data.meshes.new_from_object(tmp.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bpy.data.objects.remove(tmp)
    me.materials.clear()
    me.materials.append(mat)
    ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    smooth_by_angle(ob, 50)
    return ob


def on_plane(y, tilt=0.0, z0=0.0):
    """Flat front; tilt leans the top backwards by tilt metres per metre."""
    return lambda x, z: (x, y + (z - z0) * tilt, z)


def on_cylinder(radius, cx=0, cy=0):
    return lambda x, z: (cx + radius * math.sin(x / radius), cy - radius * math.cos(x / radius), z)


def patch(name, w, h, at, surface, mat, radius=0.0, cols=12, rows=16):
    """Rounded label at (x, z), laid on a surface; UVs fill the texture."""
    radius = min(radius, w / 2, h / 2)
    zs = sorted({-h / 2 + h * i / rows for i in range(rows + 1)}
                | ({s * (h / 2 - radius + radius * math.sin(a * math.pi / 16)) for a in range(9) for s in (1, -1)} if radius else set()))
    verts, uvs, faces = [], [], []
    for z in zs:
        over = max(0.0, abs(z) - (h / 2 - radius))
        half = w / 2 - radius + (math.sqrt(max(0, radius ** 2 - over ** 2)) if radius else 0)
        half = max(half, 1e-5)
        for c in range(cols + 1):
            x = -half + 2 * half * c / cols
            verts.append(surface(at[0] + x, at[1] + z))
            uvs.append((x / w + 0.5, z / h + 0.5))
    n = cols + 1
    for i in range(len(zs) - 1):
        for c in range(cols):
            faces.append((i * n + c, i * n + c + 1, (i + 1) * n + c + 1, (i + 1) * n + c))
    return mesh(name, verts, faces, mat, uvs)


def project_front(ob, mat, x_range, z_range, facing=0.35):
    """Front-facing polygons get a photo seen straight from the front."""
    me = ob.data
    me.materials.append(mat)
    slot = len(me.materials) - 1
    layer = me.uv_layers.get("UVMap") or me.uv_layers.new(name="UVMap")
    for poly in me.polygons:
        if poly.normal.y < -facing:
            poly.material_index = slot
        for li in poly.loop_indices:
            co = me.vertices[me.loops[li].vertex_index].co
            layer.data[li].uv = ((co.x - x_range[0]) / (x_range[1] - x_range[0]),
                                 (co.z - z_range[0]) / (z_range[1] - z_range[0]))
