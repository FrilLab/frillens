import type { AssetFormat, SemanticTextureRole } from "../../types/asset";
import type { ModelTextureUsage } from "../../types/model";

const SPECIALIZED_TEXTURE_FORMATS = new Set<AssetFormat>([
  "hdr",
  "ktx2",
  "ktx",
  "dds",
  "exr",
  "tga",
]);

const TEXTURE_CAPABLE_RASTER_FORMATS = new Set<AssetFormat>([
  "png",
  "jpeg",
  "webp",
  "avif",
  "tiff",
]);

// Explicit non-texture UI/gallery/payment markers that must never trigger
// contextual PBR classification for ordinary raster images.
const NON_TEXTURE_CONTEXT_PATTERN =
  /\b(?:gallery\s*\d+|payment|visa|mastercard|amex|paypal|discover|wechat|alipay|logo|favicon|avatar|banner|badge|thumbnail\s*preview|social\s*share|hero\s*image)\b/i;

const NON_TEXTURE_URL_PATTERN =
  /(?:\/(?:payment-methods|logos?|icons?|avatars?|favicons?|banners?|social)\/|header\d*_small|_header\d*\.|logo[-_.])/i;

// Strong PBR/material domain indicators when combined with a role token.
const PBR_CONTEXT_HINT =
  /\b(?:pbr|seamless|tileable|texture|material|8bit|16bit|32bit|tiff|exr|png|1k|2k|4k|8k|map|shader|gltf|3d|meters?|cm|scan)\b/i;

interface RoleRule {
  role: SemanticTextureRole;
  /** Matches in alt/title/caption text (word-bounded). */
  contextPattern: RegExp;
  /** Matches in URL filename/path with structured PBR delimiter tokens. */
  urlPattern: RegExp;
  /** If true, context match alone is sufficient; otherwise require PBR hint. */
  strongContext?: boolean;
}

const ROLE_RULES: readonly RoleRule[] = [
  {
    role: "packed",
    contextPattern:
      /\b(?:orm|arm|rma|metallic[\s_-]*roughness|roughness[\s_-]*metallic|occlusion[\s_-]*roughness[\s_-]*metallic)\b/i,
    urlPattern:
      /(?:^|[/_.-])(?:orm|arm|rma|metallic[-_]?roughness|roughness[-_]?metallic)(?:[/_.-]|$)/i,
    strongContext: true,
  },
  {
    role: "ambient_occlusion",
    contextPattern:
      /\b(?:ambient[\s_-]*occlusion|\bao\b(?:\s*map)?|occlusion[\s_-]*map)\b/i,
    urlPattern:
      /(?:^|[/_.-])(?:ambient[-_]?occlusion|ao|occlusion)(?:[/_.-]|$)/i,
    strongContext: true,
  },
  {
    role: "normal",
    contextPattern: /\b(?:normal(?:[\s_-]*(?:gl|dx|map|opengl|directx))?)\b/i,
    urlPattern:
      /(?:^|[/_.-])(?:normal|normal[-_]?(?:gl|dx)|nrm|nor[-_]?(?:gl|dx))(?:[/_.-]|$)/i,
  },
  {
    role: "roughness",
    contextPattern:
      /\b(?:roughness(?:[\s_-]*map)?|glossiness(?:[\s_-]*map)?)\b/i,
    urlPattern: /(?:^|[/_.-])(?:roughness|rough|glossiness|gloss)(?:[/_.-]|$)/i,
    strongContext: true,
  },
  {
    role: "metalness",
    contextPattern: /\b(?:metalness(?:[\s_-]*map)?|metallic(?:[\s_-]*map)?)\b/i,
    urlPattern: /(?:^|[/_.-])(?:metalness|metallic|metal)(?:[/_.-]|$)/i,
    strongContext: true,
  },
  {
    role: "displacement",
    contextPattern:
      /\b(?:displacement(?:[\s_-]*map)?|height(?:[\s_-]*map)?|bump(?:[\s_-]*map)?)\b/i,
    urlPattern:
      /(?:^|[/_.-])(?:displacement|disp|height|heightmap|bump)(?:[/_.-]|$)/i,
  },
  {
    role: "emissive",
    contextPattern: /\b(?:emissive(?:[\s_-]*map)?|emission(?:[\s_-]*map)?)\b/i,
    urlPattern: /(?:^|[/_.-])(?:emissive|emission)(?:[/_.-]|$)/i,
    strongContext: true,
  },
  {
    role: "base_color",
    contextPattern: /\b(?:albedo|base[\s_-]*color|diffuse(?:[\s_-]*map)?)\b/i,
    urlPattern:
      /(?:^|[/_.-])(?:albedo|base[-_]?color|basecolor|diffuse|diff|col)(?:[/_.-]|$)/i,
    strongContext: true,
  },
  {
    role: "environment",
    contextPattern:
      /\b(?:hdri|environment[\s_-]*map|env[\s_-]*map|equirectangular|skybox|ibl)\b/i,
    urlPattern:
      /(?:^|[/_.-])(?:hdri|envmap|environment|equirectangular|skybox)(?:[/_.-]|$)/i,
    strongContext: true,
  },
];

export function isSpecializedTextureFormat(format: AssetFormat): boolean {
  return SPECIALIZED_TEXTURE_FORMATS.has(format);
}

export function roleFromModelUsage(
  usages?: readonly ModelTextureUsage[],
): SemanticTextureRole | undefined {
  if (!usages?.length) return undefined;
  const hasMetallicRoughness = usages.some(
    (u) => u.role === "Metallic / Roughness",
  );
  const hasOcclusion = usages.some((u) => u.role === "Occlusion");
  if (hasMetallicRoughness && hasOcclusion) return "packed";
  switch (usages[0]?.role) {
    case "Normal":
      return "normal";
    case "Metallic / Roughness":
      return "packed";
    case "Occlusion":
      return "ambient_occlusion";
    case "Emissive":
      return "emissive";
    case "Base Color":
      return "base_color";
    default:
      return "base_color";
  }
}

export function classifySemanticTextureRole(input: {
  format: AssetFormat;
  url?: string | undefined;
  contextText?: string | undefined;
  textureUsage?: readonly ModelTextureUsage[] | undefined;
}): SemanticTextureRole | undefined {
  const fromModel = roleFromModelUsage(input.textureUsage);
  if (fromModel) return fromModel;
  if (input.format === "hdr" || input.format === "exr") {
    return "environment";
  }
  if (
    !TEXTURE_CAPABLE_RASTER_FORMATS.has(input.format) &&
    !SPECIALIZED_TEXTURE_FORMATS.has(input.format)
  ) {
    return undefined;
  }

  const context = (input.contextText ?? "").trim();
  const url = input.url ?? "";

  if (
    (context && NON_TEXTURE_CONTEXT_PATTERN.test(context)) ||
    (url && NON_TEXTURE_URL_PATTERN.test(url))
  ) {
    return undefined;
  }

  const hasPbrContext =
    PBR_CONTEXT_HINT.test(context) ||
    /(?:textures?\.com|polyhaven|ambientcg|cgbookcase|3dtextures|quixel|megascans|\/textures?\/|\/materials?\/|\/pbr\/)/i.test(
      url,
    );

  // 1. Check contextual alt/title/caption evidence first (highest signal).
  if (context) {
    for (const rule of ROLE_RULES) {
      if (
        rule.contextPattern.test(context) &&
        (rule.strongContext || hasPbrContext)
      ) {
        return rule.role;
      }
    }
  }

  // 2. Check structured URL filename/path tokens only when URL looks like a
  //    deliberate texture asset (or has PBR context).
  if (url) {
    let pathname = "";
    try {
      pathname = new URL(url).pathname;
    } catch {
      pathname = url;
    }
    const filename = pathname.split("/").pop() ?? "";
    const stem = filename.replace(/\.[^.]+$/, "");
    for (const rule of ROLE_RULES) {
      if (rule.urlPattern.test(stem) && (rule.strongContext || hasPbrContext)) {
        return rule.role;
      }
    }
  }

  return undefined;
}
