# Own synthetic smoke scene; no downloaded scene/assets/code.
import bpy
from mathutils import Vector
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=12, location=(0,0,1))
material = bpy.data.materials.new('OwnSyntheticOrange')
material.diffuse_color = (0.8,0.2,0.06,1)
bpy.context.object.data.materials.append(material)
bpy.ops.mesh.primitive_plane_add(size=12)
bpy.ops.object.light_add(type='AREA', location=(1,-2,5))
bpy.context.object.data.energy = 750
bpy.context.object.data.size = 4
bpy.ops.object.camera_add(location=(4,-6,3))
camera = bpy.context.object
camera.rotation_euler = (Vector((0,0,0.7)) - camera.location).to_track_quat('-Z','Y').to_euler()
bpy.context.scene.camera = camera
bpy.context.scene.world.color = (0.12,0.12,0.12)
