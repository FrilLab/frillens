import type { Asset } from "../../types/asset";
import type {
  AssetDomContext,
  ClassificationConfidence,
  ClassificationEvidence,
  PixelAnalysisResult,
  SemanticClassification,
  SemanticRole,
  TextureMapType,
} from "../../types/semantic";

export interface SemanticClassificationInput {
  asset: Asset;
  url?: string;
  domContext?: AssetDomContext;
  pixelAnalysis?: PixelAnalysisResult;
}

const MAX_PIXEL_SAMPLE_DIMENSION = 64;
const MAX_PIXEL_SAMPLE_PIXELS = 64 * 64;
const MAX_CACHE_ENTRIES = 512;

const classificationCache = new Map<string, SemanticClassification>();

/** Clear the internal semantic classification cache (useful on document reset or tests). */
export function clearSemanticClassificationCache(): void {
  classificationCache.clear();
}

const PREVIEW_PHRASE_RE =
  /\b(?:material\s+preview|3d\s+preview|sphere\s+preview|rendered?\s+preview|shader\s+preview|preview\s+ball|preview\s+sphere|material\s+ball|material\s+render|sample\s+render|pbr\s+preview|asset\s+preview)\b/i;

const MATERIAL_THUMBNAIL_RE =
  /\b(?:material\s+thumbnail|texture\s+thumbnail|preview\s+thumbnail)\b/i;

const PREVIEW_VARIANT_TOKEN_RE =
  /(?:^|[-_./\s])(?:preview|thumb|thumbnail|small|tiny|lowres|sample)(?:$|[-_./\s])/i;

const RESOLUTION_TOKEN_RE =
  /(?:^|[-_./\s])(512|1024|2048|4096|8192|[1248]k|512x512|1024x1024|2048x2048|4096x4096)(?:$|[-_./\s])/i;

const MATERIAL_CONTEXT_HINT_RE =
  /\b(?:texture|textures|material|materials|pbr|shader|seamless|tileable|surface|maps?)\b/i;

const MAP_DOM_PATTERNS: readonly {
  type: TextureMapType;
  pattern: RegExp;
  ambiguous?: boolean;
}[] = [
  { type: "ambient_occlusion", pattern: /\bambient[\s_-]*occlusion\b/i },
  { type: "base_color", pattern: /\bbase[\s_-]*colou?r\b/i },
  { type: "base_color", pattern: /\balbedo\b/i },
  { type: "diffuse", pattern: /\bdiffuse\b/i },
  { type: "displacement", pattern: /\bdisplacement\b/i },
  { type: "roughness", pattern: /\broughness\b/i },
  { type: "metalness", pattern: /\b(?:metalness|metallic)\b/i },
  { type: "emissive", pattern: /\b(?:emissive|emission)\b/i },
  { type: "specular", pattern: /\bspecular\b/i },
  { type: "glossiness", pattern: /\bglossiness\b/i },
  {
    type: "opacity",
    pattern: /\b(?:opacity|alpha[\s_-]*map|transparency[\s_-]*map)\b/i,
  },
  {
    type: "environment",
    pattern: /\b(?:environment[\s_-]*map|hdri|cubemap|equirectangular)\b/i,
  },
  { type: "orm", pattern: /\borm\b/i },
  {
    type: "packed",
    pattern: /\b(?:metallic[\s/_-]*roughness|arm|rma|mrao)\b/i,
  },
  { type: "normal", pattern: /\bnormal[\s_-]*(?:map|gl|dx|tangent)\b/i },
  { type: "height", pattern: /\bheight[\s_-]*map\b/i },
  { type: "bump", pattern: /\bbump[\s_-]*map\b/i },
  { type: "ambient_occlusion", pattern: /\bao\b/i, ambiguous: true },
  { type: "normal", pattern: /\bnormal\b/i, ambiguous: true },
  { type: "height", pattern: /\bheight\b/i, ambiguous: true },
  { type: "bump", pattern: /\bbump\b/i, ambiguous: true },
  { type: "glossiness", pattern: /\bgloss\b/i, ambiguous: true },
  { type: "displacement", pattern: /\bdisp\b/i, ambiguous: true },
];

const UNAMBIGUOUS_URL_TOKENS: Readonly<Record<string, TextureMapType>> = {
  albedo: "base_color",
  basecolor: "base_color",
  basecolour: "base_color",
  diffuse: "diffuse",
  roughness: "roughness",
  metalness: "metalness",
  metallic: "metalness",
  displacement: "displacement",
  ambientocclusion: "ambient_occlusion",
  occlusion: "ambient_occlusion",
  emissive: "emissive",
  emission: "emissive",
  specular: "specular",
  glossiness: "glossiness",
  normalgl: "normal",
  normaldx: "normal",
  normalmap: "normal",
  heightmap: "height",
  bumpmap: "bump",
  opacitymap: "opacity",
  alphamap: "opacity",
  orm: "orm",
  mrao: "packed",
  hdri: "environment",
  cubemap: "environment",
  equirectangular: "environment",
  envmap: "environment",
};

const AMBIGUOUS_URL_TOKENS: Readonly<Record<string, TextureMapType>> = {
  normal: "normal",
  norm: "normal",
  nrm: "normal",
  nor: "normal",
  rough: "roughness",
  rgh: "roughness",
  metal: "metalness",
  met: "metalness",
  height: "height",
  disp: "displacement",
  ao: "ambient_occlusion",
  occ: "ambient_occlusion",
  diff: "diffuse",
  col: "base_color",
  color: "base_color",
  colour: "base_color",
  spec: "specular",
  gloss: "glossiness",
  opacity: "opacity",
  alpha: "opacity",
  bump: "bump",
  emit: "emissive",
  env: "environment",
  arm: "packed",
  rma: "packed",
};

const SCALAR_MAP_TYPES = new Set<TextureMapType>([
  "roughness",
  "metalness",
  "height",
  "displacement",
  "ambient_occlusion",
  "opacity",
  "bump",
  "glossiness",
]);

function mapGltfRole(usages: NonNullable<Asset["textureUsage"]>): {
  mapType: TextureMapType;
  signal: string;
} {
  const hasOrm = usages.some(
    (usage) =>
      usage.role === "Metallic / Roughness" &&
      usages.some(
        (other) =>
          other.modelAssetId === usage.modelAssetId &&
          other.materialIndex === usage.materialIndex &&
          other.imageIndex === usage.imageIndex &&
          other.role === "Occlusion",
      ),
  );
  if (hasOrm) {
    return { mapType: "orm", signal: "gltf:ORM" };
  }
  const primary = usages[0];
  if (!primary) {
    return { mapType: "unknown_texture", signal: "gltf:unknown" };
  }
  const role = primary.role.toLowerCase();
  if (role.includes("base color") || role.includes("albedo")) {
    return { mapType: "base_color", signal: `gltf:${primary.role}` };
  }
  if (role.includes("diffuse")) {
    return { mapType: "diffuse", signal: `gltf:${primary.role}` };
  }
  if (role.includes("normal")) {
    return { mapType: "normal", signal: `gltf:${primary.role}` };
  }
  if (role.includes("metallic") && role.includes("roughness")) {
    return { mapType: "packed", signal: `gltf:${primary.role}` };
  }
  if (role.includes("roughness")) {
    return { mapType: "roughness", signal: `gltf:${primary.role}` };
  }
  if (role.includes("metal")) {
    return { mapType: "metalness", signal: `gltf:${primary.role}` };
  }
  if (role.includes("occlusion")) {
    return { mapType: "ambient_occlusion", signal: `gltf:${primary.role}` };
  }
  if (role.includes("emissive")) {
    return { mapType: "emissive", signal: `gltf:${primary.role}` };
  }
  if (role.includes("specular")) {
    return { mapType: "specular", signal: `gltf:${primary.role}` };
  }
  if (role.includes("gloss")) {
    return { mapType: "glossiness", signal: `gltf:${primary.role}` };
  }
  if (role.includes("height")) {
    return { mapType: "height", signal: `gltf:${primary.role}` };
  }
  if (role.includes("displacement")) {
    return { mapType: "displacement", signal: `gltf:${primary.role}` };
  }
  if (role.includes("opacity") || role.includes("alpha")) {
    return { mapType: "opacity", signal: `gltf:${primary.role}` };
  }
  if (role.includes("bump")) {
    return { mapType: "bump", signal: `gltf:${primary.role}` };
  }
  return { mapType: "unknown_texture", signal: `gltf:${primary.role}` };
}

function matchDomMapType(
  text: string,
  materialContext: boolean,
): TextureMapType | undefined {
  const labels = materialContext ? text.split(/\s+[·|–—-]\s+/) : [text];
  for (const label of labels) {
    const value = label.trim().replace(/\s+(?:map|texture)$/i, "");
    for (const entry of MAP_DOM_PATTERNS) {
      const match = entry.pattern.exec(value);
      if (match && match[0].length === value.length) return entry.type;
    }
  }
  return undefined;
}

function tokenizeName(name: string): string[] {
  const withoutExt = name.replace(/\.[a-z0-9]{2,5}$/i, "");
  return withoutExt
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .split(/[^a-zA-Z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

function extractUrlTokens(
  url?: string,
  name?: string,
): {
  stemTokens: string[];
  pathTokens: string[];
  hasTexturePath: boolean;
  isPreviewVariant: boolean;
  resolutionVariant?: string;
} {
  const combinedText = [url ?? "", name ?? ""].join(" ");
  let pathname = "";
  let filename = name ?? "";
  if (url) {
    try {
      const parsed = new URL(url);
      pathname = decodeURIComponent(parsed.pathname);
      const leaf = pathname.split("/").pop();
      if (leaf) filename = leaf;
    } catch {
      pathname = url;
    }
  }
  const stemTokens = tokenizeName(filename);
  const pathSegments = pathname
    .split("/")
    .slice(0, -1)
    .flatMap((seg) => tokenizeName(seg));
  const hasTexturePath = pathSegments.some((t) =>
    [
      "texture",
      "textures",
      "material",
      "materials",
      "pbr",
      "maps",
      "hdri",
    ].includes(t),
  );
  const resMatch = RESOLUTION_TOKEN_RE.exec(combinedText);
  const resolutionVariant = resMatch?.[1]?.toLowerCase();
  const isPreviewVariant = PREVIEW_VARIANT_TOKEN_RE.test(
    `${pathname} ${name ?? ""}`,
  );
  return {
    stemTokens,
    pathTokens: pathSegments,
    hasTexturePath,
    isPreviewVariant,
    ...(resolutionVariant ? { resolutionVariant } : {}),
  };
}

function detectFilenameMapType(
  stemTokens: readonly string[],
  hasTexturePath: boolean,
): { mapType: TextureMapType; unambiguous: boolean; token: string } | null {
  // Check adjacent two-token compounds first (e.g., base_color, ambient_occlusion, normal_gl).
  for (let i = 0; i < stemTokens.length - 1; i++) {
    const pair = `${stemTokens[i]}${stemTokens[i + 1]}`;
    const mapped = UNAMBIGUOUS_URL_TOKENS[pair];
    if (mapped) return { mapType: mapped, unambiguous: true, token: pair };
  }
  for (const token of stemTokens) {
    const mapped = UNAMBIGUOUS_URL_TOKENS[token];
    if (mapped) return { mapType: mapped, unambiguous: true, token };
  }
  // Ambiguous tokens are stronger if there is a multi-token material stem or texture path.
  for (const token of stemTokens) {
    const mapped = AMBIGUOUS_URL_TOKENS[token];
    if (mapped) {
      return {
        mapType: mapped,
        unambiguous: hasTexturePath && stemTokens.length >= 2,
        token,
      };
    }
  }
  return null;
}

/**
 * Lightweight, bounded pixel analysis on a small downsampled RGBA buffer (max 64x64).
 * Never classifies arbitrary grayscale images as roughness maps.
 */
export function analyzeTexturePixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): PixelAnalysisResult | null {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_PIXEL_SAMPLE_DIMENSION ||
    height > MAX_PIXEL_SAMPLE_DIMENSION ||
    width * height > MAX_PIXEL_SAMPLE_PIXELS ||
    pixels.length !== width * height * 4
  ) {
    return null;
  }
  const count = width * height;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let grayCount = 0;
  let normalPixelCount = 0;
  let transparentCount = 0;

  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    const a = pixels[i + 3] ?? 255;
    sumR += r;
    sumG += g;
    sumB += b;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC - minC <= 6) grayCount += 1;
    if (b >= 150 && r >= 35 && r <= 225 && g >= 35 && g <= 225) {
      normalPixelCount += 1;
    }
    if (a < 250) transparentCount += 1;
  }

  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const grayscaleRatio = grayCount / count;
  const alphaVariance = transparentCount / count;

  // Compute R/G variance to avoid classifying a flat solid blue banner as a normal map.
  let varRG = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const dr = (pixels[i] ?? 0) - meanR;
    const dg = (pixels[i + 1] ?? 0) - meanG;
    varRG += dr * dr + dg * dg;
  }
  const stdRG = Math.sqrt(varRG / (count * 2));

  const isBlueTangentNormal =
    meanB >= 195 &&
    Math.abs(meanR - 128) <= 35 &&
    Math.abs(meanG - 128) <= 35 &&
    stdRG >= 3 &&
    grayscaleRatio < 0.2;

  const normalMapLikelihood = isBlueTangentNormal
    ? Number((normalPixelCount / count).toFixed(3))
    : 0;

  return {
    sampleWidth: width,
    sampleHeight: height,
    grayscaleRatio: Number(grayscaleRatio.toFixed(3)),
    normalMapLikelihood,
    meanR: Number(meanR.toFixed(1)),
    meanG: Number(meanG.toFixed(1)),
    meanB: Number(meanB.toFixed(1)),
    alphaVariance: Number(alphaVariance.toFixed(3)),
    ...(normalMapLikelihood >= 0.8 ? { suggestedMapType: "normal" } : {}),
  };
}

/** Merge optional low-res pixel analysis into an existing semantic classification without overriding structural evidence. */
export function mergePixelAnalysis(
  existing: SemanticClassification,
  pixel: PixelAnalysisResult,
): SemanticClassification {
  const evidence = [...existing.evidence];
  const hasStructural = evidence.some(
    (e) =>
      e.source === "gltf_reference" ||
      e.source === "dom_context" ||
      e.source === "structured_metadata",
  );

  // Never override confirmed or high-confidence structural evidence.
  if (pixel.suggestedMapType === "normal" && pixel.normalMapLikelihood >= 0.8) {
    if (!evidence.some((e) => e.signal === "pixel:normal_blue_dominant")) {
      evidence.push({
        source: "pixel_analysis",
        signal: "pixel:normal_blue_dominant",
        weight: 0.45,
        mapType: "normal",
        role: "texture_map",
      });
    }
    if (
      !hasStructural &&
      !existing.textureMapType &&
      !existing.roles.includes("material_preview")
    ) {
      const roles: SemanticRole[] = existing.roles.includes("texture_map")
        ? existing.roles
        : [...existing.roles.filter((r) => r !== "image"), "texture_map"];
      return {
        ...existing,
        roles,
        textureMapType: "normal",
        confidence: existing.confidence === "low" ? "low" : existing.confidence,
        evidence: evidence.slice(0, 12),
      };
    }
    if (
      existing.textureMapType === "normal" &&
      existing.confidence === "medium"
    ) {
      return {
        ...existing,
        confidence: "high",
        isTexture: true,
        evidence: evidence.slice(0, 12),
      };
    }
  }

  // Grayscale alone NEVER classifies an image as roughness; it only records neutral corroboration
  // if a scalar map type is already detected.
  if (
    pixel.grayscaleRatio >= 0.95 &&
    existing.textureMapType &&
    SCALAR_MAP_TYPES.has(existing.textureMapType) &&
    !evidence.some((e) => e.signal === "pixel:grayscale_scalar")
  ) {
    evidence.push({
      source: "pixel_analysis",
      signal: "pixel:grayscale_scalar",
      weight: 0.15,
      mapType: existing.textureMapType,
    });
  }

  return {
    ...existing,
    evidence: evidence.slice(0, 12),
  };
}

function classifySingleAsset(
  input: SemanticClassificationInput,
): SemanticClassification {
  const { asset, url, domContext, pixelAnalysis } = input;
  const evidence: ClassificationEvidence[] = [];
  const roles = new Set<SemanticRole>();

  const urlInfo = extractUrlTokens(url, asset.name);
  let isPreviewVariant = urlInfo.isPreviewVariant;
  let resolutionVariant = urlInfo.resolutionVariant;

  // 1. Explicit GLTF material/texture references (highest priority, confirmed).
  if (asset.textureUsage && asset.textureUsage.length > 0) {
    const gltf = mapGltfRole(asset.textureUsage);
    roles.add("texture_map");
    if (asset.category === "image") roles.add("image");
    evidence.push({
      source: "gltf_reference",
      signal: gltf.signal,
      weight: 1.0,
      mapType: gltf.mapType,
      role: "texture_map",
    });
    const base: SemanticClassification = {
      roles: [...roles],
      textureMapType: gltf.mapType,
      confidence: "confirmed",
      evidence,
      isTexture: true,
      ...(resolutionVariant ? { resolutionVariant } : {}),
    };
    return pixelAnalysis ? mergePixelAnalysis(base, pixelAnalysis) : base;
  }

  // 2. Explicit texture file formats (HDR / KTX2).
  if (asset.format === "hdr") {
    roles.add("environment_map");
    roles.add("texture_map");
    evidence.push({
      source: "structured_metadata",
      signal: "format:hdr",
      weight: 1.0,
      mapType: "environment",
      role: "environment_map",
    });
    return {
      roles: [...roles],
      textureMapType: "environment",
      confidence: "confirmed",
      evidence,
      isTexture: true,
      ...(resolutionVariant ? { resolutionVariant } : {}),
    };
  }
  if (asset.format === "ktx2") {
    roles.add("texture_map");
    evidence.push({
      source: "structured_metadata",
      signal: "format:ktx2",
      weight: 1.0,
      mapType: "unknown_texture",
      role: "texture_map",
    });
    return {
      roles: [...roles],
      textureMapType: "unknown_texture",
      confidence: "confirmed",
      evidence,
      isTexture: true,
      ...(resolutionVariant ? { resolutionVariant } : {}),
    };
  }

  // Only raster images are candidates for semantic image/texture role classification.
  if (asset.category !== "image") {
    return {
      roles: [],
      confidence: "low",
      evidence: [],
      isTexture: false,
    };
  }

  // 3. Structured metadata: video poster (extensible for video track).
  if (domContext?.isVideoPoster) {
    roles.add("video_poster");
    roles.add("image");
    evidence.push({
      source: "structured_metadata",
      signal: "dom:video_poster",
      weight: 0.95,
      role: "video_poster",
    });
    return {
      roles: [...roles],
      confidence: "confirmed",
      evidence,
      isTexture: false,
    };
  }

  // 4. DOM semantic context (alt, title, aria-label, caption, contextText, dataAttrs).
  let domMapType: TextureMapType | undefined;
  let domIsMaterialPreview = false;
  let domIsMaterialThumbnail = false;
  let domHasMaterialContext = false;

  if (domContext) {
    const contextStrings: {
      key: string;
      value: string;
      structured?: boolean;
    }[] = [];
    if (domContext.dataAttrs) {
      for (const [k, v] of Object.entries(domContext.dataAttrs)) {
        contextStrings.push({ key: k, value: v, structured: true });
      }
    }
    if (domContext.alt)
      contextStrings.push({ key: "alt", value: domContext.alt });
    if (domContext.ariaLabel)
      contextStrings.push({ key: "aria", value: domContext.ariaLabel });
    if (domContext.title)
      contextStrings.push({ key: "title", value: domContext.title });
    if (domContext.caption)
      contextStrings.push({ key: "caption", value: domContext.caption });
    if (domContext.contextText)
      contextStrings.push({ key: "context", value: domContext.contextText });

    const pageContextText = [
      domContext.heading ?? "",
      domContext.pageHeading ?? "",
    ].join(" ");
    if (
      MATERIAL_CONTEXT_HINT_RE.test(pageContextText) ||
      urlInfo.hasTexturePath
    ) {
      domHasMaterialContext = true;
    }

    for (const field of contextStrings) {
      if (!resolutionVariant) {
        const res = RESOLUTION_TOKEN_RE.exec(field.value);
        if (res?.[1]) resolutionVariant = res[1].toLowerCase();
      }
      if (PREVIEW_VARIANT_TOKEN_RE.test(field.value)) {
        isPreviewVariant = true;
      }
      if (PREVIEW_PHRASE_RE.test(field.value)) {
        domIsMaterialPreview = true;
      }
      if (MATERIAL_THUMBNAIL_RE.test(field.value)) {
        domIsMaterialThumbnail = true;
      }
      if (!domMapType) {
        const matched = matchDomMapType(
          field.value,
          Boolean(field.structured) ||
            domHasMaterialContext ||
            /\b(?:8bit|16bit|32bit|seamless|tileable)\b/i.test(field.value),
        );
        if (matched) {
          domMapType = matched;
          evidence.push({
            source: "dom_context",
            signal: `dom:${field.key}:${matched}`,
            weight: field.structured ? 0.85 : 0.78,
            mapType: matched,
            role: matched === "environment" ? "environment_map" : "texture_map",
          });
        }
      }
    }

    // Rendered material preview / thumbnail takes precedence when no specific map type is present,
    // OR when explicitly described as a rendered 3D/sphere/material preview.
    if (domIsMaterialPreview && !domMapType) {
      roles.add("material_preview");
      roles.add("image");
      evidence.push({
        source: "dom_context",
        signal: "dom:material_preview",
        weight: 0.85,
        role: "material_preview",
      });
      return {
        roles: [...roles],
        confidence: "high",
        evidence,
        isTexture: false,
        isPreviewVariant: true,
        ...(resolutionVariant ? { resolutionVariant } : {}),
      };
    }
    if (domIsMaterialThumbnail && !domMapType) {
      roles.add("material_thumbnail");
      roles.add("image");
      evidence.push({
        source: "dom_context",
        signal: "dom:material_thumbnail",
        weight: 0.8,
        role: "material_thumbnail",
      });
      return {
        roles: [...roles],
        confidence: "high",
        evidence,
        isTexture: false,
        isPreviewVariant: true,
        ...(resolutionVariant ? { resolutionVariant } : {}),
      };
    }
  }

  // 5. Filename and URL conventions.
  const filenameMatch = detectFilenameMapType(
    urlInfo.stemTokens,
    urlInfo.hasTexturePath || domHasMaterialContext,
  );
  if (filenameMatch) {
    evidence.push({
      source: "filename_url",
      signal: `url:${filenameMatch.token}:${filenameMatch.mapType}`,
      weight: filenameMatch.unambiguous ? 0.65 : 0.3,
      mapType: filenameMatch.mapType,
      role:
        filenameMatch.mapType === "environment"
          ? "environment_map"
          : "texture_map",
    });
  }

  // Check for rendered preview filename without any map type.
  const hasRenderedPreviewFilename =
    !domMapType &&
    !filenameMatch &&
    urlInfo.stemTokens.some((t) =>
      ["sphere", "ball", "render", "rendered", "materialpreview"].includes(t),
    ) &&
    (urlInfo.hasTexturePath || domHasMaterialContext);

  if (hasRenderedPreviewFilename) {
    roles.add("material_preview");
    roles.add("image");
    evidence.push({
      source: "filename_url",
      signal: "url:material_preview",
      weight: 0.6,
      role: "material_preview",
    });
    return {
      roles: [...roles],
      confidence: "medium",
      evidence,
      isTexture: false,
      isPreviewVariant: true,
      ...(resolutionVariant ? { resolutionVariant } : {}),
    };
  }

  // Combine DOM context and filename evidence (DOM takes precedence over filename).
  const resolvedMapType = domMapType ?? filenameMatch?.mapType;
  let confidence: ClassificationConfidence = "low";
  let isTexture = false;

  if (domMapType) {
    roles.add(domMapType === "environment" ? "environment_map" : "texture_map");
    roles.add("image");
    confidence = filenameMatch?.mapType === domMapType ? "high" : "high";
    isTexture = true;
  } else if (filenameMatch?.unambiguous && urlInfo.hasTexturePath) {
    roles.add(
      filenameMatch.mapType === "environment"
        ? "environment_map"
        : "texture_map",
    );
    roles.add("image");
    confidence = "medium";
    isTexture = true;
  } else if (filenameMatch) {
    // A filename token alone is advisory, not proof of texture usage.
    roles.add("image");
    confidence = "low";
    isTexture = false;
  } else {
    roles.add("image");
    confidence = "low";
    isTexture = false;
  }

  const base: SemanticClassification = {
    roles: [...roles],
    ...(resolvedMapType ? { textureMapType: resolvedMapType } : {}),
    confidence,
    evidence: evidence.slice(0, 12),
    isTexture,
    ...(isPreviewVariant ? { isPreviewVariant: true } : {}),
    ...(resolutionVariant ? { resolutionVariant } : {}),
  };

  return pixelAnalysis ? mergePixelAnalysis(base, pixelAnalysis) : base;
}

function directoryKey(url?: string): string | null {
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

export function semanticClassificationKey(
  input: SemanticClassificationInput,
): string {
  const { asset, url, domContext, pixelAnalysis } = input;
  return JSON.stringify([
    asset.id,
    asset.revision ?? 0,
    asset.format,
    asset.category,
    asset.name,
    url ?? "",
    asset.textureUsage ?? null,
    domContext ?? null,
    pixelAnalysis?.suggestedMapType ?? null,
    pixelAnalysis?.grayscaleRatio ?? null,
  ]);
}

/**
 * Classify a single asset with caching (without cross-asset sibling corroboration).
 */
export function classifyAssetSemantically(
  input: SemanticClassificationInput,
): SemanticClassification {
  const key = semanticClassificationKey(input);
  const cached = classificationCache.get(key);
  if (cached) return cached;
  const result = classifySingleAsset(input);
  if (classificationCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = classificationCache.keys().next().value;
    if (firstKey !== undefined) classificationCache.delete(firstKey);
  }
  classificationCache.set(key, result);
  return result;
}

/**
 * Classify a set of assets together, applying cross-asset sibling corroboration
 * (`related_assets`) where multiple distinct texture maps share a DOM container
 * or URL directory. Only already classified textures participate; neighboring
 * images cannot turn an uncorroborated filename into a texture.
 */
export function classifyAssetsSemantically(
  inputs: readonly SemanticClassificationInput[],
): Map<number, SemanticClassification> {
  const results = new Map<number, SemanticClassification>();
  for (const input of inputs) {
    results.set(input.asset.id, classifyAssetSemantically(input));
  }

  // Group assets that have at least some textureMapType candidate by DOM container or directory.
  const buckets = new Map<string, SemanticClassificationInput[]>();
  const addToBucket = (
    bucketKey: string,
    input: SemanticClassificationInput,
  ) => {
    const list = buckets.get(bucketKey) ?? [];
    list.push(input);
    buckets.set(bucketKey, list);
  };

  for (const input of inputs) {
    const current = results.get(input.asset.id);
    if (!current?.isTexture || !current.textureMapType) continue;
    if (
      current.roles.includes("material_preview") ||
      current.roles.includes("material_thumbnail")
    )
      continue;
    if (input.domContext?.containerKey) {
      addToBucket(`dom:${input.domContext.containerKey}`, input);
    }
    const dir = directoryKey(input.url);
    if (dir) {
      addToBucket(`dir:${dir}`, input);
    }
  }

  for (const [bucketKey, members] of buckets) {
    const distinctTypes = new Set<TextureMapType>();
    for (const member of members) {
      const cls = results.get(member.asset.id);
      if (cls?.textureMapType && cls.textureMapType !== "unknown_texture") {
        distinctTypes.add(cls.textureMapType);
      }
    }
    if (distinctTypes.size < 2) continue;

    for (const member of members) {
      const current = results.get(member.asset.id);
      if (!current?.isTexture || !current.textureMapType) continue;
      if (current.confidence === "confirmed") continue;
      const alreadyHas = current.evidence.some(
        (e) => e.source === "related_assets",
      );
      const relatedEntry: ClassificationEvidence = {
        source: "related_assets",
        signal: `related:${bucketKey.startsWith("dom:") ? "dom_siblings" : "dir_siblings"}:${distinctTypes.size}`,
        weight: 0.55,
        mapType: current.textureMapType,
        role:
          current.textureMapType === "environment"
            ? "environment_map"
            : "texture_map",
      };
      const nextEvidence: ClassificationEvidence[] = alreadyHas
        ? current.evidence
        : [...current.evidence, relatedEntry].slice(0, 12);

      const nextRoles = new Set<SemanticRole>(current.roles);
      nextRoles.add(
        current.textureMapType === "environment"
          ? "environment_map"
          : "texture_map",
      );
      const promotedConfidence: ClassificationConfidence =
        current.confidence === "low" ? "medium" : "high";

      results.set(member.asset.id, {
        ...current,
        roles: [...nextRoles],
        confidence: promotedConfidence,
        evidence: nextEvidence,
        isTexture: true,
      });
    }
  }

  return results;
}
