"""Build the climber with MPFB2 (MakeHuman for Blender) and export a rigged .glb.

Run: blender -b --factory-startup --python build_climber.py -- OUT.glb
All assets used are CC0 (MakeHuman system assets, shirts01, pants01, shoes01, skins02, hair01).
"""
import bpy, sys, addon_utils
addon_utils.enable('bl_ext.user_default.mpfb', default_set=True)
from bl_ext.user_default.mpfb.services.humanservice import HumanService

out = sys.argv[sys.argv.index('--') + 1]

for o in list(bpy.data.objects):
    bpy.data.objects.remove(o, do_unlink=True)

human_info = {
    "name": "climber",
    # Lean, wiry, normal height: a climber's build rather than a bodybuilder's.
    "phenotype": {
        "gender": 1.0, "age": 0.5, "muscle": 0.6, "weight": 0.36, "proportions": 0.6,
        "height": 0.52, "cupsize": 0.5, "firmness": 0.5,
        "race": {"asian": 0.0, "caucasian": 1.0, "african": 0.0},
    },
    "rig": "game_engine",
    "eyes": "low-poly/low-poly.mhclo",
    "eyebrows": "eyebrow001/eyebrow001.mhclo",
    "eyelashes": "eyelashes01/eyelashes01.mhclo",
    "hair": "short02/short02.mhclo",
    "clothes": [
        "toigo_basic_tucked_t-shirt/toigo_basic_tucked_t-shirt.mhclo",
        "cortu_cargo_pants/cortu_cargo_pants.mhclo",
        "toigo_mj_cloth_shoes/toigo_mj_cloth_shoes.mhclo",
    ],
    "skin_mhmat": "young_caucasian_male/young_caucasian_male.mhmat",
    "skin_material_type": "MAKESKIN",
    "eyes_material_type": "MAKESKIN",
    "clothes_material_type": "MAKESKIN",
}
settings = HumanService.get_default_deserialization_settings()
settings["subdiv_levels"] = 0
basemesh = HumanService.deserialize_from_dict(human_info, settings)

rig = basemesh.parent if basemesh.parent and basemesh.parent.type == 'ARMATURE' else None
print("BUILD basemesh", basemesh.name, "rig", rig.name if rig else None)
for o in bpy.data.objects:
    print("BUILD obj", o.name, o.type, "parent", o.parent.name if o.parent else None,
          "verts", len(o.data.vertices) if o.type == 'MESH' else '-',
          "mods", [m.type for m in o.modifiers] if o.type == 'MESH' else '-',
          "mats", [m.name for m in o.data.materials] if o.type == 'MESH' else '-')

# Web-friendly textures: at most 1024 px, exported as WebP (keeps alpha for hair and lashes).
for img in bpy.data.images:
    if img.size[0] > 1024 or img.size[1] > 1024:
        img.scale(min(1024, img.size[0]), min(1024, img.size[1]))

bpy.ops.object.select_all(action='DESELECT')
for o in bpy.data.objects:
    o.select_set(True)
bpy.ops.export_scene.gltf(
    filepath=out, export_format='GLB', use_selection=True,
    export_apply=True,            # bake shape-key phenotype + hide-under-clothes masks into the mesh
    export_skins=True, export_animations=False, export_morph=False,
    export_yup=True, export_image_format='WEBP', export_image_quality=88,
)
print("BUILD exported", out)
