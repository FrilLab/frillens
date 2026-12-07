import type { MaterialGroup, TextureMapType } from "../../types/semantic";
import type { PbrMaterialMaps } from "../rendering/material-preview";

export const MATERIAL_THUMBNAIL_MAP_LIMIT = 8;
export const MATERIAL_THUMBNAIL_MAP_SIZE = 256;

export function mapTypeToPbrSlot(
  type: TextureMapType,
): keyof PbrMaterialMaps | null {
  switch (type) {
    case "base_color":
    case "diffuse":
      return "baseColor";
    case "normal":
      return "normal";
    case "roughness":
      return "roughness";
    case "metalness":
      return "metalness";
    case "ambient_occlusion":
      return "ambientOcclusion";
    case "displacement":
    case "height":
      return "displacement";
    case "emissive":
      return "emissive";
    case "opacity":
      return "opacity";
    case "orm":
    case "packed":
      return "orm";
    case "bump":
      return "bump";
    default:
      return null;
  }
}

export function materialThumbnailKey(group: MaterialGroup): string {
  return `material:${group.id}:${group.previewEligible}:${group.maps
    .map(
      (map) =>
        `${map.assetId}:${map.revision ?? 0}:${map.mapType}:${Boolean(map.isPreviewVariant)}`,
    )
    .join(",")}:192x112-v1`;
}

/** Prefer real color and useful surface detail; don't guess unknown channel layouts. */
export function materialThumbnailCandidates(group: MaterialGroup) {
  const priority = (type: TextureMapType) => {
    if (type === "base_color" || type === "diffuse") return 0;
    if (type === "normal") return 1;
    if (type === "orm") return 2;
    if (mapTypeToPbrSlot(type) && type !== "packed") return 3;
    return 4;
  };
  return [...group.maps]
    .sort(
      (a, b) =>
        priority(a.mapType) - priority(b.mapType) ||
        Number(Boolean(a.isPreviewVariant)) -
          Number(Boolean(b.isPreviewVariant)),
    )
    .slice(0, MATERIAL_THUMBNAIL_MAP_LIMIT);
}
