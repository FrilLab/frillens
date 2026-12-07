import { hasOwnedSegmentBacking } from "../processing/segment-fetcher";
import type {
  VideoWorkerRequest,
  VideoWorkerResponse,
} from "./media-processing.worker";

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

let sharedWorker: Worker | null = null;
let nextRequestId = 1;
let nextSessionSeq = 1;
let workerUnavailable = false;
const pending = new Map<number, PendingRequest>();
const WORKER_REQUEST_TIMEOUT_MS = 30_000;

function transferableOf(...arrays: readonly Uint8Array[]): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  for (const bytes of arrays) {
    if (
      bytes.buffer instanceof ArrayBuffer &&
      ((bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength) ||
        hasOwnedSegmentBacking(bytes)) &&
      !seen.has(bytes.buffer)
    ) {
      seen.add(bytes.buffer);
      out.push(bytes.buffer);
    }
  }
  return out;
}

function rejectAllPending(reason: string): void {
  const err = new Error(reason);
  for (const entry of pending.values()) {
    entry.reject(err);
  }
  pending.clear();
}

function getOrCreateWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === "undefined") return null;
  if (sharedWorker) return sharedWorker;
  try {
    const worker = new Worker(
      new URL("./media-processing.worker.ts", import.meta.url),
      { type: "module" },
    );
    worker.addEventListener(
      "message",
      (event: MessageEvent<VideoWorkerResponse>) => {
        const res = event.data;
        if (
          sharedWorker !== worker ||
          !res ||
          typeof res !== "object" ||
          typeof res.id !== "number"
        ) {
          return;
        }
        const entry = pending.get(res.id);
        if (!entry) return;
        pending.delete(res.id);
        if (res.ok) {
          entry.resolve(res.result);
        } else {
          entry.reject(new Error(res.error || "worker_processing_failed"));
        }
      },
    );
    worker.addEventListener("error", () => {
      if (sharedWorker !== worker) return;
      sharedWorker = null;
      workerUnavailable = true;
      rejectAllPending("video_worker_error");
      worker.terminate();
    });
    worker.addEventListener("messageerror", () => {
      if (sharedWorker !== worker) return;
      sharedWorker = null;
      workerUnavailable = true;
      rejectAllPending("video_worker_message_error");
      worker.terminate();
    });
    sharedWorker = worker;
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function callWorker<T>(
  worker: Worker,
  request: VideoWorkerRequest,
  transfer: Transferable[] = [],
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (sharedWorker !== worker) {
    return Promise.reject(new Error("worker_session_disposed"));
  }
  return new Promise<T>((resolve, reject) => {
    const id = request.id;
    // Keep the watchdog after local cancellation: a synchronous worker may
    // still be running. Never silently strand another session behind it.
    const onAbort = () => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      if (sharedWorker !== worker) return;
      sharedWorker = null;
      worker.terminate();
      rejectAllPending("video_worker_timeout");
    }, WORKER_REQUEST_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, {
      resolve: (value) => {
        cleanup();
        resolve(value as T);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
    });
    try {
      worker.postMessage(request, transfer);
    } catch (err) {
      cleanup();
      pending.delete(id);
      reject(
        err instanceof Error ? err : new Error("worker_post_message_failed"),
      );
    }
  });
}

export function disposeVideoWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
  rejectAllPending("video_worker_disposed");
}

export interface StreamingTsMuxerSession {
  readonly runsInWorker: boolean;
  pushSegment(
    segment: Uint8Array,
    discontinuity?: boolean,
    signal?: AbortSignal,
  ): Promise<Uint8Array[]>;
  dispose(): void;
}

export interface StreamingFmp4MuxerSession {
  readonly runsInWorker: boolean;
  initSingleTrack(
    videoInit: Uint8Array,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  initDualTrack(
    videoInit: Uint8Array,
    audioInit: Uint8Array,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  pushVideoSegment(
    segment: Uint8Array,
    discontinuity?: boolean,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  pushAudioSegment(
    segment: Uint8Array,
    discontinuity?: boolean,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  dispose(): void;
}

export async function createStreamingTsMuxer(options?: {
  audioOnly?: boolean | undefined;
  videoOnly?: boolean | undefined;
  signal?: AbortSignal | undefined;
}): Promise<StreamingTsMuxerSession> {
  const worker = getOrCreateWorker();
  if (!worker) {
    if (typeof Worker !== "undefined") {
      throw new Error("video_worker_unavailable");
    }
    const { IncrementalTsToFmp4Muxer } = await import(
      "../processing/fmp4-muxer"
    );
    options?.signal?.throwIfAborted();
    const local = new IncrementalTsToFmp4Muxer({
      audioOnly: options?.audioOnly,
      videoOnly: options?.videoOnly,
    });
    return {
      runsInWorker: false,
      async pushSegment(segment, discontinuity) {
        return local.pushSegment(segment, Boolean(discontinuity));
      },
      dispose() {
        // Local GC cleans up.
      },
    };
  }

  const sessionId = `ts-${nextSessionSeq++}`;
  try {
    await callWorker<boolean>(
      worker,
      {
        id: nextRequestId++,
        op: "ts.create",
        sessionId,
        audioOnly: options?.audioOnly,
        videoOnly: options?.videoOnly,
      },
      [],
      options?.signal,
    );
  } catch (err) {
    if (sharedWorker === worker) {
      void callWorker<boolean>(worker, {
        id: nextRequestId++,
        op: "ts.dispose",
        sessionId,
      }).catch(() => {});
    }
    throw err;
  }
  let disposed = false;
  return {
    runsInWorker: true,
    async pushSegment(segment, discontinuity, signal) {
      if (disposed) throw new Error("worker_session_disposed");
      return await callWorker<Uint8Array[]>(
        worker,
        {
          id: nextRequestId++,
          op: "ts.push",
          sessionId,
          segment,
          discontinuity,
        },
        transferableOf(segment),
        signal,
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (sharedWorker === worker) {
        void callWorker<boolean>(worker, {
          id: nextRequestId++,
          op: "ts.dispose",
          sessionId,
        }).catch(() => {});
      }
    },
  };
}

export async function createStreamingFmp4Muxer(
  signal?: AbortSignal,
): Promise<StreamingFmp4MuxerSession> {
  const worker = getOrCreateWorker();
  if (!worker) {
    if (typeof Worker !== "undefined") {
      throw new Error("video_worker_unavailable");
    }
    const { IncrementalFmp4AvMuxer } = await import(
      "../processing/fmp4-muxer"
    );
    signal?.throwIfAborted();
    const local = new IncrementalFmp4AvMuxer();
    return {
      runsInWorker: false,
      async initSingleTrack(videoInit) {
        return local.initSingleTrack(videoInit);
      },
      async initDualTrack(videoInit, audioInit) {
        return local.initDualTrack(videoInit, audioInit);
      },
      async pushVideoSegment(segment, discontinuity) {
        return local.pushVideoSegment(segment, Boolean(discontinuity));
      },
      async pushAudioSegment(segment, discontinuity) {
        return local.pushAudioSegment(segment, Boolean(discontinuity));
      },
      dispose() {
        // Local GC cleans up.
      },
    };
  }

  const sessionId = `fmp4-${nextSessionSeq++}`;
  try {
    await callWorker<boolean>(
      worker,
      {
        id: nextRequestId++,
        op: "fmp4.create",
        sessionId,
      },
      [],
      signal,
    );
  } catch (err) {
    if (sharedWorker === worker) {
      void callWorker<boolean>(worker, {
        id: nextRequestId++,
        op: "fmp4.dispose",
        sessionId,
      }).catch(() => {});
    }
    throw err;
  }
  let disposed = false;
  return {
    runsInWorker: true,
    async initSingleTrack(videoInit, opSignal) {
      if (disposed) throw new Error("worker_session_disposed");
      return await callWorker<Uint8Array>(
        worker,
        {
          id: nextRequestId++,
          op: "fmp4.init_single",
          sessionId,
          videoInit,
        },
        transferableOf(videoInit),
        opSignal,
      );
    },
    async initDualTrack(videoInit, audioInit, opSignal) {
      if (disposed) throw new Error("worker_session_disposed");
      const transfer = transferableOf(videoInit, audioInit);
      return await callWorker<Uint8Array>(
        worker,
        {
          id: nextRequestId++,
          op: "fmp4.init_dual",
          sessionId,
          videoInit,
          audioInit,
        },
        transfer,
        opSignal,
      );
    },
    async pushVideoSegment(segment, discontinuity, opSignal) {
      if (disposed) throw new Error("worker_session_disposed");
      return await callWorker<Uint8Array>(
        worker,
        {
          id: nextRequestId++,
          op: "fmp4.push_video",
          sessionId,
          segment,
          discontinuity,
        },
        transferableOf(segment),
        opSignal,
      );
    },
    async pushAudioSegment(segment, discontinuity, opSignal) {
      if (disposed) throw new Error("worker_session_disposed");
      return await callWorker<Uint8Array>(
        worker,
        {
          id: nextRequestId++,
          op: "fmp4.push_audio",
          sessionId,
          segment,
          discontinuity,
        },
        transferableOf(segment),
        opSignal,
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (sharedWorker === worker) {
        void callWorker<boolean>(worker, {
          id: nextRequestId++,
          op: "fmp4.dispose",
          sessionId,
        }).catch(() => {});
      }
    },
  };
}
