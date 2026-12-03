export type GpuContextKind =
  | "2d"
  | "webgl"
  | "webgl2"
  | "webgpu"
  | "unobserved";

export type GpuCaptureEndReason =
  | "active"
  | "manual_stop"
  | "ttl_expired"
  | "frame_limit"
  | "navigation"
  | "unavailable";

export interface GpuCapabilities {
  canvas2d: boolean;
  webgl: boolean;
  webgl2: boolean;
  webgpu: boolean;
}

export interface GpuCanvasInfo {
  index: number;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  contextKind: GpuContextKind;
  contextLost: boolean;
}

export interface GpuFrameSample {
  frame: number;
  deltaMs: number;
  drawCalls: number;
}

export interface GpuContextStats {
  contextKind: Exclude<GpuContextKind, "unobserved">;
  drawCalls: number;
  clears: number;
  buffersCreated: number;
  texturesCreated: number;
}

export interface GpuCaptureSummary {
  captureId?: string;
  active: boolean;
  endReason?: GpuCaptureEndReason;
  elapsedMs?: number;
  observedContexts: GpuContextKind[];
  drawCalls: number;
  attemptedDrawCalls?: number;
  instancedDraws?: number;
  indirectDraws?: number;
  computeDispatches?: number;
  clears: number;
  buffersCreated: number;
  texturesCreated: number;
  programsOrPipelinesCreated: number;
  contextLostEvents: number;
  contextRestoredEvents?: number;
  resources?: {
    bufferDataCalls: number;
    bufferUpdateCalls: number;
    bufferSizeArguments: number;
    textureUploadCalls: number;
    mipmapCalls: number;
    bufferDisposals: number;
    textureDisposals: number;
    framebuffersCreated: number;
  };
  framesRecorded: number;
  frames: GpuFrameSample[];
  perContext?: GpuContextStats[];
}

export interface GpuTimingSample {
  fps: number;
  avgFrameMs: number;
  minFrameMs: number;
  maxFrameMs: number;
  sampleFrames: number;
}

export interface GpuSnapshot {
  capabilities: GpuCapabilities;
  canvases: GpuCanvasInfo[];
  timing: GpuTimingSample | null;
  capture: GpuCaptureSummary | null;
}
