export type ShaderLanguage = "glsl" | "wgsl";

export type ShaderStage = "vertex" | "fragment" | "compute" | "unknown";

export type ShaderSourceKind = "network" | "dom-script" | "runtime-hook";

export interface ShaderUniform {
  kind: "uniform" | "binding" | "attribute";
  type: string;
  name: string;
  binding?: string;
}

export interface ShaderEntry {
  id: number;
  name: string;
  language: ShaderLanguage;
  stage: ShaderStage;
  confidence: "confirmed" | "inferred";
  sourceKind: ShaderSourceKind;
  size: number;
  lines: number;
  version: string | null;
  entryPoints: string[];
  uniforms: ShaderUniform[];
  source: string;
}
