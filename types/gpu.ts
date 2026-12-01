export type GpuContextKind =
  | "2d"
  | "webgl"
  | "webgl2"
  | "webgpu"
  | "unobserved";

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

export interface GpuCaptureSummary {
  active: boolean;
  observedContexts: GpuContextKind[];
  drawCalls: number;
  clears: number;
  buffersCreated: number;
  texturesCreated: number;
  programsOrPipelinesCreated: number;
  contextLostEvents: number;
  framesRecorded: number;
  frames: GpuFrameSample[];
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
