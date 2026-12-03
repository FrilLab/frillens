import { inspectBinaryDetails } from "../assets/binary-inspection";
import { assertMediaStructure, isMediaFile } from "../assets/media";
import { MAX_MEDIA_BYTES } from "../assets/resource";
import { SvgStageError } from "../assets/svg/types";
import { hasJobId, type Response } from "./protocol";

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
  if (
    !("blob" in job) ||
    !(job.blob instanceof Blob) ||
    job.blob.size > MAX_MEDIA_BYTES
  ) {
    send({ id, session, kind: "error", code: "limit" });
    return;
  }
  const controller = new AbortController();
  active = { id, session, controller };
  try {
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
