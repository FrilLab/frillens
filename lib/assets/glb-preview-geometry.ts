import {
  collection,
  object,
  PHYSICAL_MATERIAL_EXTENSIONS,
} from "./model-container";

const OPTIONAL_PREVIEW_EXTENSIONS = new Set<string>([
  ...PHYSICAL_MATERIAL_EXTENSIONS,
  "KHR_materials_unlit",
  "KHR_materials_pbrSpecularGlossiness",
  "KHR_materials_emissive_strength",
  "KHR_materials_ior",
  "KHR_materials_clearcoat",
  "KHR_texture_transform",
  "KHR_texture_basisu",
  "EXT_texture_webp",
  "KHR_mesh_quantization",
]);

/** Mutates only the parsed preview JSON, never the source bytes.
 * Static, uncompressed primitives may omit attributes irrelevant to a
 * neutral geometry snapshot. Unsupported deformation/compression stays on
 * the existing path rather than silently producing incorrect geometry.
 */
export function reduceStaticPreviewGeometry(model: Record<string, unknown>) {
  const meshes = collection(model.meshes);
  const nodes = collection(model.nodes);
  const extensions = [
    ...collection(model.extensionsUsed),
    ...collection(model.extensionsRequired),
  ];
  if (
    collection(model.skins).length ||
    collection(model.animations).length ||
    extensions.some(
      (ext) =>
        typeof ext !== "string" ||
        !OPTIONAL_PREVIEW_EXTENSIONS.has(ext),
    ) ||
    nodes.some((node) => object(node).extensions !== undefined) ||
    collection(model.bufferViews).some(
      (view) => object(view).extensions !== undefined,
    )
  ) {
    throw new Error("GLB reduced geometry unsupported");
  }
  for (const raw of meshes) {
    const mesh = object(raw);
    for (const entry of collection(mesh.primitives)) {
      const primitive = object(entry);
      const attributes = object(primitive.attributes);
      if (
        primitive.extensions !== undefined ||
        collection(primitive.targets).length ||
        typeof attributes.POSITION !== "number"
      ) {
        throw new Error("GLB reduced geometry unsupported");
      }
      primitive.attributes = { POSITION: attributes.POSITION };
      delete primitive.material;
    }
  }
  model.materials = [];
  model.extensionsUsed = collection(model.extensionsUsed).filter(
    (ext) => ext === "KHR_mesh_quantization",
  );
  model.extensionsRequired = collection(model.extensionsRequired).filter(
    (ext) => ext === "KHR_mesh_quantization",
  );
}
