export type MotionKind = "css-animation" | "css-transition" | "waapi";

export interface MotionKeyframe {
  offset: number | null;
  easing: string;
  properties: Record<string, string>;
}

export interface MotionAnimation {
  id: string;
  name: string;
  kind: MotionKind;
  targetTag: string;
  playState: string;
  durationMs: number;
  delayMs: number;
  iterations: number | "infinite";
  direction: string;
  fillMode: string;
  easing: string;
  currentTimeMs: number | null;
  progress: number | null;
  keyframes: MotionKeyframe[];
}

export interface MotionTransition {
  targetTag: string;
  property: string;
  durationMs: number;
  delayMs: number;
  easing: string;
}

export interface MotionSnapshot {
  scope: "selected" | "document";
  reducedMotion: boolean;
  inaccessibleKeyframes: number;
  animations: MotionAnimation[];
  transitions: MotionTransition[];
}
