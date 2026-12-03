import { inspectBinaryDetails } from "../assets/binary-inspection";
import { streamChunks } from "../assets/binary-source";
import { assertMediaStructure, isMediaFile } from "../assets/media";
import { MAX_MEDIA_BYTES } from "../assets/resource";
import { SvgStageError } from "../assets/svg/types";
import { MAX_BATCH_BYTES, MAX_BATCH_FILES } from "../assets/zip";
import { blobChunks, inspectIso, MAX_STREAM_MEDIA_BYTES } from "../wasm/iso";
import { writeArchive } from "./archive";
import { type ArchiveEntry, hasJobId, type Response } from "./protocol";

function isArchiveEntries(entries: unknown): entries is ArchiveEntry[] {
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > MAX_BATCH_FILES
  )
    return false;
  let total = 0;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.name !== "string" ||
      entry.name.length > 110 ||
      !(entry.blob instanceof Blob)
    )
      return false;
    total += entry.blob.size;
  }
  return total <= MAX_BATCH_BYTES;
}

let active:
  | { id: number; session: number; controller: AbortController }
  | undefined;
const send = (message: Response) => self.postMessage(message);
self.addEventListener("message", async ({ data }: MessageEvent<unknown>) => {
  if (!hasJobId(data)) return;
  const { id, session } = data;
  if (data.kind === "cancel") {
    if (active?.id === id && active.session === session)
      active.controller.abort();
    return;
  }
  if (
    data.kind !== "run" ||
    active ||
    typeof data.job !== "object" ||
    data.job === null
  )
    return;
  const { job } = data;
  const controller = new AbortController();
  active = { id, session, controller };
  try {
    if ("operation" in job && job.operation === "archive.write") {
      if (
        !("output" in job) ||
        !(job.output instanceof WritableStream) ||
        !("entries" in job) ||
        !isArchiveEntries(job.entries)
      ) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      await writeArchive(
        job.entries,
        job.output,
        controller.signal,
        (completed, total) =>
          send({ id, session, kind: "progress", completed, total }),
      );
      send({ id, session, kind: "result", result: true });
      return;
    }
    if ("operation" in job && job.operation === "media.stream") {
      if (
        !("stream" in job) ||
        !(job.stream instanceof ReadableStream) ||
        !("format" in job) ||
        !["mp4", "mov", "m4a"].includes(String(job.format)) ||
        !("size" in job) ||
        !(
          job.size === null ||
          (typeof job.size === "number" &&
            Number.isSafeInteger(job.size) &&
            job.size >= 0 &&
            job.size <= MAX_STREAM_MEDIA_BYTES)
        )
      ) {
        send({ id, session, kind: "error", code: "limit" });
        return;
      }
      let lastReport = -Infinity;
      const size = job.size;
      const result = await inspectIso(
        streamChunks(job.stream, controller.signal),
        job.format === "mov",
        controller.signal,
        (completed) => {
          if (performance.now() - lastReport < 100) return;
          lastReport = performance.now();
          send({
            id,
            session,
            kind: "progress",
            completed,
            total: Math.max(completed, size ?? MAX_STREAM_MEDIA_BYTES),
          });
        },
      );
      send({
        id,
        session,
        kind: "result",
        result: {
          scope: "container",
          ...result,
          status:
            result.status === "valid" && size !== null && size !== result.bytes
              ? "incomplete"
              : result.status,
        },
      });
      return;
    }
    if (
      !("blob" in job) ||
      !(job.blob instanceof Blob) ||
      job.blob.size > MAX_MEDIA_BYTES
    ) {
      send({ id, session, kind: "error", code: "limit" });
      return;
    }
    const blob = job.blob;
    if ("operation" in job && job.operation === "media.inspect") {
      const result = await inspectBinaryDetails(job.blob, controller.signal);
      send(
        controller.signal.aborted
          ? { id, session, kind: "cancelled" }
          : { id, session, kind: "result", result },
      );
    } else if (
      "operation" in job &&
      job.operation === "media.validate" &&
      "format" in job &&
      typeof job.format === "string" &&
      isMediaFile(job.format as Parameters<typeof isMediaFile>[0])
    ) {
      if (
        job.format === "mp4" ||
        job.format === "mov" ||
        job.format === "m4a"
      ) {
        let lastReport = -Infinity;
        const result = await inspectIso(
          blobChunks(blob, controller.signal),
          job.format === "mov",
          controller.signal,
          (completed) => {
            if (performance.now() - lastReport < 100) return;
            lastReport = performance.now();
            send({
              id,
              session,
              kind: "progress",
              completed,
              total: blob.size,
            });
          },
        );
        if (result.status === "valid") {
          send({ id, session, kind: "result", result: true });
          return;
        }
        if (result.status !== "unavailable" && result.status !== "limit") {
          send({ id, session, kind: "error", code: "invalid" });
          return;
        }
      }
      const bytes = new Uint8Array(await job.blob.arrayBuffer());
      controller.signal.throwIfAborted();
      assertMediaStructure(
        bytes,
        job.format as Parameters<typeof assertMediaStructure>[1],
      );
      send({ id, session, kind: "result", result: true });
    } else {
      send({ id, session, kind: "error", code: "unavailable" });
    }
  } catch (error) {
    send(
      controller.signal.aborted
        ? { id, session, kind: "cancelled" }
        : {
            id,
            session,
            kind: "error",
            code: error instanceof SvgStageError ? "invalid" : "unavailable",
          },
    );
  } finally {
    active = undefined;
  }
});
