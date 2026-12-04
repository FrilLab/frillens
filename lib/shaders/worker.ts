import type { ShaderStage } from "../../types/shader";
import {
  analyzeShaderMetadata,
  MAX_SHADER_BYTES,
  validateShaderSource,
} from "./analyze";

export function inspectShaderJob(job: object) {
  if (
    !("source" in job) ||
    typeof job.source !== "string" ||
    job.source.length > MAX_SHADER_BYTES ||
    !validateShaderSource(job.source) ||
    !("language" in job) ||
    (job.language !== "glsl" && job.language !== "wgsl") ||
    !("stage" in job) ||
    !["unknown", "vertex", "fragment", "compute", "multi"].includes(
      String(job.stage),
    )
  ) {
    return null;
  }
  return analyzeShaderMetadata(
    job.source,
    job.language,
    job.stage as ShaderStage,
  );
}
