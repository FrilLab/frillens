import type { ModelPreviewFailure } from "../../types/asset";

export class ModelPreviewError extends Error {
  constructor(
    readonly reason: ModelPreviewFailure,
    message: string = reason,
  ) {
    super(message);
    this.name = "ModelPreviewError";
  }
}

export function geometryPreviewFailure(error: unknown): ModelPreviewFailure {
  return error instanceof RangeError
    ? "geometry_budget"
    : "geometry_unavailable";
}
