import type { Asset } from "../../types/asset";
import type { FrameSessionSnapshot } from "../runtime/frame-session-registry";

export interface PopupInspectionState {
  assets: Asset[];
  host: string;
  supported: boolean;
  scanned: boolean;
  error: string | null;
  discoveryLimitReached?: boolean;
  skippedCrossOriginFrames?: number;
  frameDiagnostics?: FrameSessionSnapshot | null;
}
