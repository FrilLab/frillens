import type {
  ShaderEntry,
  ShaderLanguage,
  ShaderStage,
  ShaderUniform,
} from "../../types/shader";

export const MAX_SHADERS = 60;
export const MAX_SHADER_BYTES = 256 * 1024;
export const MAX_SHADER_TOTAL_BYTES = 2 * 1024 * 1024;

export interface ShaderClassification {
  language: ShaderLanguage;
  stageHint: ShaderStage;
  confidence: "confirmed" | "inferred";
}

const MIME_MAP: Record<string, ShaderClassification> = {
  "application/glsl": {
    language: "glsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
  "text/x-glsl": {
    language: "glsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
  "x-shader/x-vertex": {
    language: "glsl",
    stageHint: "vertex",
    confidence: "confirmed",
  },
  "x-shader/x-fragment": {
    language: "glsl",
    stageHint: "fragment",
    confidence: "confirmed",
  },
  "application/wgsl": {
    language: "wgsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
  "text/wgsl": {
    language: "wgsl",
    stageHint: "unknown",
    confidence: "confirmed",
  },
};

const EXT_MAP: Record<string, ShaderClassification> = {
  glsl: { language: "glsl", stageHint: "unknown", confidence: "inferred" },
  vert: { language: "glsl", stageHint: "vertex", confidence: "inferred" },
  vs: { language: "glsl", stageHint: "vertex", confidence: "inferred" },
  frag: { language: "glsl", stageHint: "fragment", confidence: "inferred" },
  fs: { language: "glsl", stageHint: "fragment", confidence: "inferred" },
  wgsl: { language: "wgsl", stageHint: "unknown", confidence: "inferred" },
};

export function classifyShaderResource(
  mimeType: string,
  urlPath: string,
): ShaderClassification | null {
  const mime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (Object.hasOwn(MIME_MAP, mime)) {
    return MIME_MAP[mime] ?? null;
  }
  // Never misclassify JS/HTML/CSS/JSON as shaders.
  if (
    mime &&
    ![
      "text/plain",
      "application/octet-stream",
      "application/x-shader",
    ].includes(mime)
  ) {
    return null;
  }
  const ext = urlPath.split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(EXT_MAP, ext) ? (EXT_MAP[ext] ?? null) : null;
}

export function validateShaderSource(text: string): boolean {
  if (!text || text.trim().length === 0) return false;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes === 0 || bytes > MAX_SHADER_BYTES) return false;
  // Reject NUL or unexpected binary control characters (allow \t, \n, \r).
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return false;
  }
  return true;
}

export function decodeShaderContent(content: string, encoding: string): string {
  if (encoding === "base64") {
    if (content.length > Math.ceil(MAX_SHADER_BYTES / 3) * 4) {
      throw new Error("oversize");
    }
    const binary = atob(content);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    if (bytes.length === 0 || bytes.length > MAX_SHADER_BYTES) {
      throw new Error("oversize");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!validateShaderSource(text)) throw new Error("invalid shader source");
    return text;
  }
  if (encoding === "") {
    if (!validateShaderSource(content))
      throw new Error("invalid shader source");
    return content;
  }
  throw new Error("unsupported encoding");
}

export function inferShaderStage(
  language: ShaderLanguage,
  source: string,
  hint: ShaderStage = "unknown",
): ShaderStage {
  if (hint !== "unknown") return hint;
  if (language === "wgsl") {
    const hasVert = /@vertex\b/.test(source);
    const hasFrag = /@fragment\b/.test(source);
    const hasComp = /@compute\b/.test(source);
    if (hasComp && !hasVert && !hasFrag) return "compute";
    if (hasVert && !hasFrag) return "vertex";
    if (hasFrag && !hasVert) return "fragment";
    return "unknown";
  }
  if (/\bgl_Position\b/.test(source)) return "vertex";
  if (/\bgl_FragColor\b|\bgl_FragData\b/.test(source)) return "fragment";
  if (/\blocal_size_[xyz]\b/.test(source)) return "compute";
  return "unknown";
}

export function analyzeShaderMetadata(
  source: string,
  language: ShaderLanguage,
  stageHint: ShaderStage = "unknown",
): Pick<
  ShaderEntry,
  "stage" | "size" | "lines" | "version" | "entryPoints" | "uniforms"
> {
  const size = new TextEncoder().encode(source).length;
  const lines = source.split(/\r?\n/).length;
  const stage = inferShaderStage(language, source, stageHint);
  const uniforms: ShaderUniform[] = [];
  const entryPoints: string[] = [];
  let version: string | null = null;

  if (language === "glsl") {
    const verMatch = /^\s*#version\s+([^\r\n]{1,32})/m.exec(source);
    if (verMatch?.[1]) version = verMatch[1].trim();

    const uniPattern =
      /^\s*(uniform|attribute|in)\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+([a-zA-Z_][a-zA-Z0-9_]*(?:\s*\[\s*\d+\s*\])?)\s*;/gm;
    for (const m of source.matchAll(uniPattern)) {
      if (uniforms.length >= 60) break;
      const qualifier = m[1] === "uniform" ? "uniform" : "attribute";
      uniforms.push({
        kind: qualifier,
        type: m[2] ?? "",
        name: (m[3] ?? "").trim(),
      });
    }
    if (/\bvoid\s+main\s*\(/.test(source)) {
      entryPoints.push("main");
    }
  } else {
    const bindPattern =
      /@group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var(?:<([^>]+)>)?\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*([^;=]+)/g;
    for (const m of source.matchAll(bindPattern)) {
      if (uniforms.length >= 60) break;
      uniforms.push({
        kind: "binding",
        type: (m[5] ?? "").trim().slice(0, 64),
        name: m[4] ?? "",
        binding: `@group(${m[1]}) @binding(${m[2]})${m[3] ? ` <${m[3]}>` : ""}`,
      });
    }
    const fnPattern =
      /@(vertex|fragment|compute)\b[\s\S]{0,120}?\bfn\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
    for (const m of source.matchAll(fnPattern)) {
      if (entryPoints.length >= 16) break;
      entryPoints.push(`@${m[1]} ${m[2]}`);
    }
  }

  return { stage, size, lines, version, entryPoints, uniforms };
}
