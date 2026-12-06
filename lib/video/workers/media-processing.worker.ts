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
      op: "mux.ts_segments";
      segments: Uint8Array[];
      audioOnly?: boolean;
      videoOnly?: boolean;
    }
  | {
      id: number;
      op: "mux.fmp4_av";
      videoInit: Uint8Array;
      audioInit?: Uint8Array;
      videoSegments: Uint8Array[];
      audioSegments?: Uint8Array[];
    };

export type VideoWorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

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
      case "mux.ts_segments": {
        const muxer = new IncrementalTsToFmp4Muxer({
          audioOnly: req.audioOnly,
          videoOnly: req.videoOnly,
        });
        const chunks: Uint8Array[] = [];
        for (const seg of req.segments) {
          chunks.push(...muxer.pushSegment(seg));
        }
        let total = 0;
        for (const c of chunks) total += c.byteLength;
        const merged = new Uint8Array(total);
        let pos = 0;
        for (const c of chunks) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: merged,
          } satisfies VideoWorkerResponse,
          { transfer: [merged.buffer] },
        );
        return;
      }
      case "mux.fmp4_av": {
        const muxer = new IncrementalFmp4AvMuxer();
        const chunks: Uint8Array[] = [];
        if (req.audioInit && req.audioSegments?.length) {
          chunks.push(muxer.initDualTrack(req.videoInit, req.audioInit));
          for (const seg of req.videoSegments) {
            chunks.push(muxer.pushVideoSegment(seg));
          }
          for (const seg of req.audioSegments) {
            chunks.push(muxer.pushAudioSegment(seg));
          }
        } else {
          chunks.push(muxer.initSingleTrack(req.videoInit));
          for (const seg of req.videoSegments) {
            chunks.push(muxer.pushVideoSegment(seg));
          }
        }
        let total = 0;
        for (const c of chunks) total += c.byteLength;
        const merged = new Uint8Array(total);
        let pos = 0;
        for (const c of chunks) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        self.postMessage(
          {
            id: req.id,
            ok: true,
            result: merged,
          } satisfies VideoWorkerResponse,
          { transfer: [merged.buffer] },
        );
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
