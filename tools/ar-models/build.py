"""Builds one catalogue model. Run through run.mjs, or directly:

blender -b --factory-startup -t 4 --python build.py -- <spec.json> <photo> <out dir>
"""
import json
import math
import os
import sys
import tempfile

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kit  # noqa: E402
import importlib  # noqa: E402


def bounds():
    lo, hi = Vector((1e9,) * 3), Vector((-1e9,) * 3)
    for ob in bpy.context.scene.objects:
        if ob.type == "MESH":
            for v in ob.data.vertices:
                p = ob.matrix_world @ v.co
                lo, hi = Vector(map(min, lo, p)), Vector(map(max, hi, p))
    return lo, hi


def join():
    """One mesh per material keeps draw calls low on phones."""
    obs = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in obs:
        o.select_set(True)
        if not o.data.uv_layers:
            o.data.uv_layers.new(name="UVMap")
    bpy.context.view_layer.objects.active = obs[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.ops.object.join()
    ob = bpy.context.object
    ob.name = "product"
    ob.data.name = "product"
    return ob


def preview(path, size):
    scene = bpy.context.scene
    engines = {e.identifier for e in type(scene.render).bl_rna.properties["engine"].enum_items}
    scene.render.engine = "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in engines else "BLENDER_EEVEE"
    scene.eevee.taa_render_samples = 24
    scene.view_settings.view_transform = "Standard"
    scene.render.resolution_x = scene.render.resolution_y = 640
    scene.render.image_settings.file_format = "JPEG"
    world = bpy.data.worlds.new("w")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs[0].default_value = (0.92, 0.94, 0.96, 1)
    world.node_tree.nodes["Background"].inputs[1].default_value = 0.55
    scene.world = world
    for at, power in (((-1.2, -2.2, 2.4), 60), ((2.2, -1.2, 1.4), 25), ((0.5, 2.2, 2.2), 30)):
        light = bpy.data.lights.new("l", "AREA")
        light.energy, light.size = power, 1.6
        ob = bpy.data.objects.new("l", light)
        bpy.context.collection.objects.link(ob)
        ob.location = at
        ob.rotation_euler = (Vector((0, 0, size[2] / 2)) - Vector(at)).to_track_quat("-Z", "Y").to_euler()
    cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam"))
    cam.data.lens = 70
    bpy.context.collection.objects.link(cam)
    scene.camera = cam
    centre = Vector((0, 0, size[2] / 2))
    reach = max(size[2], math.hypot(size[0], size[1])) * 2.35
    for name, turn, lift in (("front", 0, 0.0), ("three-quarter", 32, 0.22), ("side", 90, 0.05), ("back", 180, 0.1)):
        a = math.radians(turn)
        cam.location = centre + Vector((math.sin(a) * math.cos(lift), -math.cos(a) * math.cos(lift), math.sin(lift))) * reach
        cam.rotation_euler = (centre - cam.location).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = f"{path}/{name}.jpg"
        bpy.ops.render.render(write_still=True)


def export_usdz(path, placement):
    from pxr import Sdf, Usd, UsdGeom, UsdUtils, Gf
    work = tempfile.mkdtemp()
    raw = os.path.join(work, "model.usdc")
    bpy.ops.wm.usd_export(filepath=raw, selected_objects_only=True, export_animation=False, export_materials=True,
                          generate_preview_surface=True, export_textures_mode="NEW", overwrite_textures=True,
                          convert_orientation=True, export_global_forward_selection="NEGATIVE_Z", export_global_up_selection="Y",
                          export_lights=False, export_cameras=False, root_prim_path="/product", convert_world_material=False)
    stage = Usd.Stage.Open(raw)
    root = stage.GetPrimAtPath("/product")
    stage.SetDefaultPrim(root)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
    # Tells AR Quick Look which surface to look for.
    schemas = Sdf.TokenListOp.CreateExplicit(["Preliminary_AnchoringAPI"])
    root.SetMetadata("apiSchemas", schemas)
    root.CreateAttribute("preliminary:anchoring:type", Sdf.ValueTypeNames.Token, False, Sdf.VariabilityUniform).Set("plane")
    root.CreateAttribute("preliminary:planeAnchoring:alignment", Sdf.ValueTypeNames.Token, False, Sdf.VariabilityUniform).Set(
        "vertical" if placement == "wall" else "horizontal")
    stage.GetRootLayer().Save()
    cache = UsdGeom.BBoxCache(Usd.TimeCode.Default(), [UsdGeom.Tokens.default_])
    size = cache.ComputeWorldBound(root).ComputeAlignedRange().GetSize()
    if os.path.exists(path):
        os.remove(path)
    if not UsdUtils.CreateNewARKitUsdzPackage(Sdf.AssetPath(raw), path):
        raise RuntimeError("USDZ packaging failed")
    problems = []
    try:
        checker = UsdUtils.ComplianceChecker(arkit=True, skipARKitRootLayerCheck=False)
        checker.CheckCompliance(path)
        problems = [*checker.GetErrors(), *checker.GetFailedChecks()]
    except Exception as error:  # reported, never hidden
        problems = [f"compliance check did not run: {error}"]
    return {"bboxMm": {"width": round(size[0] * 1000, 1), "height": round(size[1] * 1000, 1), "depth": round(size[2] * 1000, 1)}, "arkitProblems": problems}


def main():
    spec_path, photo_path, out = sys.argv[sys.argv.index("--") + 1:]
    spec = json.load(open(spec_path, encoding="utf8"))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    os.makedirs(out, exist_ok=True)
    tex = tempfile.mkdtemp()
    size = [spec["frontMm"][k] / 1000 for k in ("width", "depth", "height")]
    params = spec.get("params", {})
    photo = kit.Photo(photo_path, params.get("cropOrigin", (0, 0)))
    importlib.import_module(f"families.{spec['family']}").build(size, photo, tex, params)
    ob = join()
    lo, hi = bounds()
    built = [hi[i] - lo[i] for i in range(3)]
    off = [built[i] / size[i] - 1 for i in range(3)]
    # Only rounding is corrected here; a wrong shape must be fixed, not squeezed.
    if max(map(abs, off)) > 0.02:
        raise RuntimeError(f"{spec['key']}: built {[round(b * 1000) for b in built]} mm, expected {[round(s * 1000) for s in size]} mm")
    for v in ob.data.vertices:
        v.co = [(v.co[0] - (lo[0] + hi[0]) / 2) * size[0] / built[0],
                (v.co[1] - (lo[1] + hi[1]) / 2) * size[1] / built[1],
                (v.co[2] - lo[2]) * size[2] / built[2]]
    ob.data.update()
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    glb = f"{out}/model.glb"
    bpy.ops.export_scene.gltf(filepath=glb, export_format="GLB", use_selection=True, export_apply=True, export_yup=True,
                              export_animations=False, export_image_format="AUTO", export_jpeg_quality=85, export_extras=False,
                              export_cameras=False, export_lights=False)
    usd = export_usdz(f"{out}/model.usdz", spec["placement"])
    preview(out, size)
    json.dump({"fit": [round(o * 100, 2) for o in off], "usdz": usd, "blender": bpy.app.version_string}, open(f"{out}/blender.json", "w"), indent=2)


try:
    main()
except Exception:
    import traceback
    traceback.print_exc()
    sys.exit(1)
