import {
  IncrementalFmp4AvMuxer,
  IncrementalTsToFmp4Muxer,
} from "../processing/fmp4-muxer";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import { parseHlsManifest } from "../protocols/hls/hls-parser";

export type VideoWorkerRequest =
  | { id: number; op: "parse.hls"; text: string; url: string }
  | { id: number; op: "parse.dash"; text: string; url: string }
  | {
      id: number;
      op: "ts.create";
      sessionId: string;
      audioOnly?: boolean | undefined;
      videoOnly?: boolean | undefined;
    }
  | {
      id: number;
      op: "ts.push";
      sessionId: string;
      segment: Uint8Array;
      discontinuity?: boolean | undefined;
    }
  | { id: number; op: "ts.dispose"; sessionId: string }
  | { id: number; op: "fmp4.create"; sessionId: string }
  | {
      id: number;
      op: "fmp4.init_single";
      sessionId: string;
      videoInit: Uint8Array;
    }
  | {
      id: number;
      op: "fmp4.init_dual";
      sessionId: string;
      videoInit: Uint8Array;
      audioInit: Uint8Array;
    }
  | {
      id: number;
      op: "fmp4.push_video";
      sessionId: string;
      segment: Uint8Array;
      discontinuity?: boolean | undefined;
    }
  | {
      id: number;
      op: "fmp4.push_audio";
      sessionId: string;
      segment: Uint8Array;
      discontinuity?: boolean | undefined;
    }
  | { id: number; op: "fmp4.dispose"; sessionId: string };

export type VideoWorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

const MAX_ACTIVE_SESSIONS = 8;
const tsMuxers = new Map<string, IncrementalTsToFmp4Muxer>();
const fmp4Muxers = new Map<string, IncrementalFmp4AvMuxer>();

function transferableBuffers(chunks: readonly Uint8Array[]): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  for (const chunk of chunks) {
    if (
      chunk.buffer instanceof ArrayBuffer &&
      chunk.byteOffset === 0 &&
      chunk.byteLength === chunk.buffer.byteLength &&
      !seen.has(chunk.buffer)
    ) {
      seen.add(chunk.buffer);
      out.push(chunk.buffer);
    }
  }
  return out;
}

function ownedChunk(chunk: Uint8Array): Uint8Array {
  if (
    chunk.buffer instanceof ArrayBuffer &&
    chunk.byteOffset === 0 &&
    chunk.byteLength === chunk.buffer.byteLength
  ) {
    return chunk;
  }
  return chunk.slice();
}

self.addEventListener("message", (event: MessageEvent<VideoWorkerRequest>) => {
  const req = event.data;
  if (!req || typeof req !== "object" || typeof req.id !== "number") return;

  try {
    switch (req.op) {
      case "parse.hls": {
        const result = parseHlsManifest(req.text, req.url);
        self.postMessage({
          id: req.id,
          ok: true,
          result,
        } satisfies VideoWorkerResponse);
        return;
      }
      case "parse.dash": {
        const result = parseDashManifest(req.text, req.url);
        self.postMessage({
          id: req.id,
          ok: true,
          result,
        } satisfies VideoWorkerResponse);
        return;
      }
      case "ts.create": {
        if (tsMuxers.size >= MAX_ACTIVE_SESSIONS) {
          throw new Error("worker_session_limit_exceeded");
        }
        tsMuxers.set(
          req.sessionId,
          new IncrementalTsToFmp4Muxer({
            audioOnly: req.audioOnly,
            videoOnly: req.videoOnly,
          }),
        );
        self.postMessage({
          id: req.id,
          ok: true,
          result: true,
        } satisfies VideoWorkerResponse);
        return;
      }
      case "ts.push": {
        const muxer = tsMuxers.get(req.sessionId);
        if (!muxer) throw new Error("worker_session_not_found");
        const chunks = muxer
          .pushSegment(req.segment, Boolean(req.discontinuity))
          .map(ownedChunk);
        const transfer = transferableBuffers(chunks);
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: chunks,
          } satisfies VideoWorkerResponse,
          { transfer },
        );
        return;
      }
      case "ts.dispose": {
        tsMuxers.delete(req.sessionId);
        self.postMessage({
          id: req.id,
          ok: true,
          result: true,
        } satisfies VideoWorkerResponse);
        return;
      }
      case "fmp4.create": {
        if (fmp4Muxers.size >= MAX_ACTIVE_SESSIONS) {
          throw new Error("worker_session_limit_exceeded");
        }
        fmp4Muxers.set(req.sessionId, new IncrementalFmp4AvMuxer());
        self.postMessage({
          id: req.id,
          ok: true,
          result: true,
        } satisfies VideoWorkerResponse);
        return;
      }
      case "fmp4.init_single": {
        const muxer = fmp4Muxers.get(req.sessionId);
        if (!muxer) throw new Error("worker_session_not_found");
        const chunk = ownedChunk(muxer.initSingleTrack(req.videoInit));
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: chunk,
          } satisfies VideoWorkerResponse,
          { transfer: transferableBuffers([chunk]) },
        );
        return;
      }
      case "fmp4.init_dual": {
        const muxer = fmp4Muxers.get(req.sessionId);
        if (!muxer) throw new Error("worker_session_not_found");
        const chunk = ownedChunk(
          muxer.initDualTrack(req.videoInit, req.audioInit),
        );
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: chunk,
          } satisfies VideoWorkerResponse,
          { transfer: transferableBuffers([chunk]) },
        );
        return;
      }
      case "fmp4.push_video": {
        const muxer = fmp4Muxers.get(req.sessionId);
        if (!muxer) throw new Error("worker_session_not_found");
        const chunk = ownedChunk(
          muxer.pushVideoSegment(req.segment, Boolean(req.discontinuity)),
        );
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: chunk,
          } satisfies VideoWorkerResponse,
          { transfer: transferableBuffers([chunk]) },
        );
        return;
      }
      case "fmp4.push_audio": {
        const muxer = fmp4Muxers.get(req.sessionId);
        if (!muxer) throw new Error("worker_session_not_found");
        const chunk = ownedChunk(
          muxer.pushAudioSegment(req.segment, Boolean(req.discontinuity)),
        );
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: chunk,
          } satisfies VideoWorkerResponse,
          { transfer: transferableBuffers([chunk]) },
        );
        return;
      }
      case "fmp4.dispose": {
        fmp4Muxers.delete(req.sessionId);
        self.postMessage({
          id: req.id,
          ok: true,
          result: true,
        } satisfies VideoWorkerResponse);
        return;
      }
    }
  } catch (err) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : "worker_processing_failed",
    } satisfies VideoWorkerResponse);
  }
});
