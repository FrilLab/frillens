import type { Asset } from "../../types/asset";
import type {
  AssetDomContext,
  ClassificationConfidence,
  MaterialGroup,
  MaterialGroupMap,
  MaterialResolutionVariant,
  TextureMapType,
} from "../../types/semantic";
import { sanitizeLeafFilename } from "./resource";

export interface MaterialGroupSource {
  asset: Asset;
  url?: string;
  domContext?: AssetDomContext;
}

const RENDERABLE_PBR_MAP_TYPES = new Set<TextureMapType>([
  "base_color",
  "diffuse",
  "normal",
  "roughness",
  "metalness",
  "height",
  "displacement",
  "ambient_occlusion",
  "emissive",
  "opacity",
  "bump",
  "orm",
  "packed",
]);

const STRIPPABLE_MAP_TOKENS = new Set([
  "albedo",
  "basecolor",
  "basecolour",
  "base",
  "color",
  "colour",
  "col",
  "diffuse",
  "diff",
  "normal",
  "normalgl",
  "normaldx",
  "normalmap",
  "norm",
  "nrm",
  "nor",
  "gl",
  "dx",
  "roughness",
  "rough",
  "rgh",
  "metalness",
  "metallic",
  "metal",
  "met",
  "height",
  "heightmap",
  "displacement",
  "disp",
  "ambient",
  "ambientocclusion",
  "occlusion",
  "ao",
  "occ",
  "emissive",
  "emission",
  "emit",
  "specular",
  "spec",
  "glossiness",
  "gloss",
  "opacity",
  "opacitymap",
  "alpha",
  "alphamap",
  "bump",
  "bumpmap",
  "orm",
  "arm",
  "rma",
  "mrao",
  "map",
  "tex",
  "texture",
  "preview",
  "thumb",
  "thumbnail",
  "small",
  "tiny",
  "lowres",
  "1k",
  "2k",
  "4k",
  "8k",
  "512",
  "1024",
  "2048",
  "4096",
  "8192",
]);

function extractMaterialBaseStem(name: string, url?: string): string | null {
  let filename = name;
  if (url) {
    try {
      const parsed = new URL(url);
      const leaf = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
      if (leaf) filename = leaf;
    } catch {}
  }
  const withoutExt = filename.replace(/\.[a-z0-9]{2,5}$/i, "");
  const tokens = withoutExt
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .split(/[^a-zA-Z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);

  const kept = tokens.filter((t) => !STRIPPABLE_MAP_TOKENS.has(t));
  if (kept.length === 0) return null;
  const stem = kept.join("_");
  return stem.length >= 2 ? stem : null;
}

function originAndDir(url?: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    const slash = parsed.pathname.lastIndexOf("/");
    return `${parsed.origin}${parsed.pathname.slice(0, slash)}`;
  } catch {
    return null;
  }
}

function confidenceRank(confidence: ClassificationConfidence): number {
  switch (confidence) {
    case "confirmed":
      return 4;
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
      return 1;
  }
}

function aggregateConfidence(
  maps: readonly MaterialGroupMap[],
  source: MaterialGroup["source"],
): ClassificationConfidence {
  if (source === "gltf") return "confirmed";
  if (maps.length === 0) return "low";
  const ranks = maps.map((m) => confidenceRank(m.confidence));
  const avg = ranks.reduce((a, b) => a + b, 0) / ranks.length;
  if (avg >= 3.5) return "confirmed";
  if (avg >= 2.6) return "high";
  if (avg >= 1.8) return "medium";
  return "low";
}

function computeCompleteness(
  maps: readonly MaterialGroupMap[],
  source: MaterialGroup["source"],
): MaterialGroup["completeness"] {
  const types = new Set(maps.map((m) => m.mapType));
  const hasColor = types.has("base_color") || types.has("diffuse");
  const surfaceDetailCount = [
    types.has("normal") || types.has("bump"),
    types.has("roughness") ||
      types.has("glossiness") ||
      types.has("orm") ||
      types.has("packed"),
    types.has("metalness") || types.has("orm") || types.has("packed"),
    types.has("ambient_occlusion") || types.has("orm"),
    types.has("height") || types.has("displacement"),
  ].filter(Boolean).length;

  if (hasColor && surfaceDetailCount >= 2) return "complete";
  if (types.size >= 2 || (source === "gltf" && types.size >= 1))
    return "partial";
  return "incomplete";
}

function computePreviewEligible(
  maps: readonly MaterialGroupMap[],
  confidence: ClassificationConfidence,
  completeness: MaterialGroup["completeness"],
  source: MaterialGroup["source"],
): boolean {
  if (confidence === "low" || completeness === "incomplete") return false;
  const renderableTypes = new Set(
    maps
      .filter((m) => RENDERABLE_PBR_MAP_TYPES.has(m.mapType))
      .map((m) => m.mapType),
  );
  if (source === "gltf") return renderableTypes.size >= 1;
  return renderableTypes.size >= 2;
}

function buildVariants(
  maps: readonly MaterialGroupMap[],
): MaterialResolutionVariant[] | undefined {
  const byLabel = new Map<string, number[]>();
  for (const map of maps) {
    const label = map.resolutionVariant
      ? map.isPreviewVariant
        ? `${map.resolutionVariant} (preview)`
        : map.resolutionVariant
      : map.isPreviewVariant
        ? "preview"
        : map.dimensions
          ? `${map.dimensions.width}×${map.dimensions.height}`
          : null;
    if (!label) continue;
    const list = byLabel.get(label) ?? [];
    if (!list.includes(map.assetId)) list.push(map.assetId);
    byLabel.set(label, list);
  }
  if (byLabel.size < 2) return undefined;
  return [...byLabel.entries()].map(([label, assetIds]) => ({
    label,
    assetIds,
  }));
}

function toGroupMap(asset: Asset, mapType: TextureMapType): MaterialGroupMap {
  return {
    assetId: asset.id,
    ...(asset.revision === undefined ? {} : { revision: asset.revision }),
    mapType,
    confidence: asset.semantic?.confidence ?? "medium",
    ...(asset.semantic?.isPreviewVariant ? { isPreviewVariant: true } : {}),
    ...(asset.semantic?.resolutionVariant
      ? { resolutionVariant: asset.semantic.resolutionVariant }
      : {}),
    ...(asset.dimensions ? { dimensions: asset.dimensions } : {}),
  };
}

function cleanGroupName(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.replace(/\s+/g, " ").trim();
  if (!trimmed) return fallback;
  return sanitizeLeafFilename(trimmed).slice(0, 80) || fallback;
}

/**
 * Derive logical material groups from semantically classified assets.
 * Never duplicates underlying assets and never groups unrelated textures solely by dimensions.
 */
export function groupMaterialAssets(
  sources: readonly MaterialGroupSource[],
): MaterialGroup[] {
  const groups: MaterialGroup[] = [];
  const claimedInGltf = new Set<number>();

  // 1. Explicit glTF material groups (highest priority).
  const gltfBuckets = new Map<
    string,
    {
      modelAssetId: number;
      modelName: string;
      materialIndex: number;
      materialName: string;
      maps: MaterialGroupMap[];
      seenAssets: Set<number>;
    }
  >();

  for (const { asset } of sources) {
    if (!asset.textureUsage?.length) continue;
    for (const usage of asset.textureUsage) {
      const key = `gltf:${usage.modelAssetId}:${usage.materialIndex}`;
      const bucket = gltfBuckets.get(key) ?? {
        modelAssetId: usage.modelAssetId,
        modelName: usage.modelName,
        materialIndex: usage.materialIndex,
        materialName: usage.materialName,
        maps: [],
        seenAssets: new Set<number>(),
      };
      if (!bucket.seenAssets.has(asset.id)) {
        bucket.seenAssets.add(asset.id);
        const mapType = asset.semantic?.textureMapType ?? "unknown_texture";
        bucket.maps.push(toGroupMap(asset, mapType));
        claimedInGltf.add(asset.id);
      }
      gltfBuckets.set(key, bucket);
    }
  }

  for (const [id, bucket] of gltfBuckets) {
    const confidence = aggregateConfidence(bucket.maps, "gltf");
    const completeness = computeCompleteness(bucket.maps, "gltf");
    const variants = buildVariants(bucket.maps);
    groups.push({
      id,
      name: cleanGroupName(
        bucket.materialName ||
          `${bucket.modelName} #${bucket.materialIndex + 1}`,
        `material-${bucket.materialIndex + 1}`,
      ),
      source: "gltf",
      confidence,
      completeness,
      previewEligible: computePreviewEligible(
        bucket.maps,
        confidence,
        completeness,
        "gltf",
      ),
      maps: bucket.maps,
      ...(variants ? { variants } : {}),
      modelAssetId: bucket.modelAssetId,
      evidence: ["gltf:material_reference"],
    });
  }

  // 2. DOM container & shared material metadata grouping (e.g., Textures.com-style map sets).
  const domBuckets = new Map<
    string,
    {
      name: string | undefined;
      maps: MaterialGroupMap[];
      seenAssets: Set<number>;
      previewAssetIds: number[];
      evidence: Set<string>;
    }
  >();
  const claimedInDom = new Set<number>();

  for (const source of sources) {
    const { asset, domContext } = source;
    if (claimedInGltf.has(asset.id)) continue;
    if (!domContext) continue;
    const explicitId =
      domContext.dataAttrs?.["data-material"] ??
      domContext.dataAttrs?.["data-asset-id"] ??
      domContext.dataAttrs?.["data-material-id"];
    const bucketKey = explicitId
      ? `dom-attr:${explicitId.toLowerCase()}`
      : domContext.containerKey
        ? `dom-container:${domContext.containerKey}`
        : null;
    if (!bucketKey) continue;

    const semantic = asset.semantic;
    const isMaterialPreview =
      semantic?.roles.includes("material_preview") ||
      semantic?.roles.includes("material_thumbnail");
    const isTextureMap =
      semantic?.isTexture &&
      semantic.textureMapType &&
      semantic.textureMapType !== "unknown_texture";

    if (!isTextureMap && !isMaterialPreview) continue;

    const bucket = domBuckets.get(bucketKey) ?? {
      name: explicitId ?? domContext.heading ?? domContext.pageHeading,
      maps: [],
      seenAssets: new Set<number>(),
      previewAssetIds: [],
      evidence: new Set<string>(),
    };

    if (!bucket.name && (domContext.heading || domContext.pageHeading)) {
      bucket.name = domContext.heading ?? domContext.pageHeading;
    }

    if (isMaterialPreview) {
      if (!bucket.previewAssetIds.includes(asset.id)) {
        bucket.previewAssetIds.push(asset.id);
      }
    } else if (isTextureMap && semantic?.textureMapType) {
      if (!bucket.seenAssets.has(asset.id)) {
        bucket.seenAssets.add(asset.id);
        bucket.maps.push(toGroupMap(asset, semantic.textureMapType));
        bucket.evidence.add(
          explicitId ? "dom:shared_material_attr" : "dom:shared_container",
        );
      }
    }
    domBuckets.set(bucketKey, bucket);
  }

  for (const [id, bucket] of domBuckets) {
    const distinctTypes = new Set(bucket.maps.map((m) => m.mapType));
    if (distinctTypes.size < 2) continue;
    for (const map of bucket.maps) claimedInDom.add(map.assetId);
    const confidence = aggregateConfidence(bucket.maps, "dom_context");
    const completeness = computeCompleteness(bucket.maps, "dom_context");
    const variants = buildVariants(bucket.maps);
    groups.push({
      id,
      name: cleanGroupName(bucket.name, "material"),
      source: "dom_context",
      confidence,
      completeness,
      previewEligible: computePreviewEligible(
        bucket.maps,
        confidence,
        completeness,
        "dom_context",
      ),
      maps: bucket.maps,
      ...(variants ? { variants } : {}),
      ...(bucket.previewAssetIds.length
        ? { previewAssetIds: bucket.previewAssetIds }
        : {}),
      evidence: [...bucket.evidence],
    });
  }

  // 3. Consistent naming pattern + shared directory grouping.
  const namingBuckets = new Map<
    string,
    {
      stem: string;
      maps: MaterialGroupMap[];
      seenAssets: Set<number>;
      previewAssetIds: number[];
    }
  >();

  for (const { asset, url } of sources) {
    if (claimedInGltf.has(asset.id) || claimedInDom.has(asset.id)) continue;
    const semantic = asset.semantic;
    const isMaterialPreview =
      semantic?.roles.includes("material_preview") ||
      semantic?.roles.includes("material_thumbnail");
    const isTextureMap =
      semantic?.isTexture &&
      semantic.textureMapType &&
      semantic.textureMapType !== "unknown_texture";
    if (!isTextureMap && !isMaterialPreview) continue;

    const dir = originAndDir(url);
    const stem = extractMaterialBaseStem(asset.name, url);
    if (!dir || !stem) continue;

    const key = `naming:${dir}:${stem}`;
    const bucket = namingBuckets.get(key) ?? {
      stem,
      maps: [],
      seenAssets: new Set<number>(),
      previewAssetIds: [],
    };
    if (isMaterialPreview) {
      if (!bucket.previewAssetIds.includes(asset.id)) {
        bucket.previewAssetIds.push(asset.id);
      }
    } else if (isTextureMap && semantic?.textureMapType) {
      if (!bucket.seenAssets.has(asset.id)) {
        bucket.seenAssets.add(asset.id);
        bucket.maps.push(toGroupMap(asset, semantic.textureMapType));
      }
    }
    namingBuckets.set(key, bucket);
  }

  for (const [id, bucket] of namingBuckets) {
    const distinctTypes = new Set(bucket.maps.map((m) => m.mapType));
    if (distinctTypes.size < 2) continue;
    const confidence = aggregateConfidence(bucket.maps, "naming");
    const completeness = computeCompleteness(bucket.maps, "naming");
    const variants = buildVariants(bucket.maps);
    groups.push({
      id,
      name: cleanGroupName(bucket.stem.replace(/_/g, " "), "material"),
      source: "naming",
      confidence,
      completeness,
      previewEligible: computePreviewEligible(
        bucket.maps,
        confidence,
        completeness,
        "naming",
      ),
      maps: bucket.maps,
      ...(variants ? { variants } : {}),
      ...(bucket.previewAssetIds.length
        ? { previewAssetIds: bucket.previewAssetIds }
        : {}),
      evidence: ["naming:shared_stem_and_directory"],
    });
  }

  return groups;
}
