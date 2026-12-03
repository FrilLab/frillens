import type { MediaFormat } from "../../types/asset";
import type { BinaryDetails } from "../assets/binary-inspection";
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

export type Job =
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
