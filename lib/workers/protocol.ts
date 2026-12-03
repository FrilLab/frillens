import type {
  MediaFormat,
  ModelFormat,
  TextureFormat,
} from "../../types/asset";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import type { ShaderLanguage, ShaderStage } from "../../types/shader";
import type { BinaryDetails } from "../assets/binary-inspection";
import type { DependencyResolutionRequest } from "../assets/model";
import type { analyzeShaderMetadata } from "../shaders/analyze";
import type { IsoStatus } from "../wasm/iso";

export interface StreamInspection {
  scope: "container";
  status: IsoStatus;
  bytes: number;
}

export interface ArchiveEntry {
  name: string;
  blob: Blob;
}

export interface ModelInspection {
  details: ModelDetails;
  dependencies: DependencyResolutionRequest[];
}

export type Job =
  | { operation: "model.inspect"; blob: Blob; format: ModelFormat }
  | { operation: "texture.inspect"; blob: Blob; format: TextureFormat }
  | {
      operation: "shader.inspect";
      source: string;
      language: ShaderLanguage;
      stage: ShaderStage;
    }
  | {
      operation: "archive.write";
      entries: ArchiveEntry[];
      output: WritableStream<Uint8Array>;
    }
  | { operation: "media.inspect"; blob: Blob }
  | { operation: "media.validate"; blob: Blob; format: MediaFormat }
  | {
      operation: "media.stream";
      stream: ReadableStream<Uint8Array>;
      format: "mp4" | "mov" | "m4a";
      size: number | null;
    };

export type JobResult<T extends Job> = T extends { operation: "media.inspect" }
  ? BinaryDetails
  : T extends { operation: "media.stream" }
    ? StreamInspection
    : T extends { operation: "model.inspect" }
      ? ModelInspection
      : T extends { operation: "texture.inspect" }
        ? TextureMetadata
        : T extends { operation: "shader.inspect" }
          ? ReturnType<typeof analyzeShaderMetadata>
          : true;

export interface JobId {
  id: number;
  session: number;
}

export type Request = JobId & ({ kind: "run"; job: Job } | { kind: "cancel" });
export type Response = JobId &
  (
    | { kind: "progress"; completed: number; total: number }
    | { kind: "result"; result: JobResult<Job> }
    | { kind: "error"; code: "invalid" | "limit" | "unavailable" }
    | { kind: "cancelled" }
  );

export function hasJobId(
  value: unknown,
): value is JobId & Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    Number.isSafeInteger(value.id) &&
    "session" in value &&
    Number.isSafeInteger(value.session)
  );
}
