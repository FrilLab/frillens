import type { Asset } from "../../types/asset";
import type { SequenceSource } from "../../types/image-sequence";
import type { AssetDomContext } from "../../types/semantic";
import type { BudgetSnapshot } from "../runtime/budget";
import type { FrameSessionSnapshot } from "../runtime/frame-session-registry";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import type { ArchivePart, StreamInspection } from "../workers/protocol";
import type { AdvancedPreview } from "./advanced-inspection";
import type { AssetSourceDetails } from "./metadata";
import type { SvgPipelineResult } from "./svg/types";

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

export interface PopupSession {
  documentScope: () => QuickDocumentScope | null;
  frameSessionSnapshot: () => FrameSessionSnapshot | null;
  assertCurrentDocument: (
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) => Promise<void>;
  sourceIdentity: (id: number) => string | undefined;
  inspect: (external?: boolean, expectedTabId?: number) => Promise<void>;
  clear: () => void;
  dispose: () => void;
  read: (asset: Asset) => Promise<Blob>;
  readThumbnail: (asset: Asset) => Promise<Blob>;
  renderThumbnail: (
    asset: Asset,
    signal: AbortSignal,
    render: (blob: Blob, signal: AbortSignal) => Promise<Blob>,
  ) => Promise<Blob>;
  sequenceSource: (asset: Asset) => SequenceSource | null;
  sequenceAsset: (id: number) => Asset | undefined;
  domContext: (id: number) => AssetDomContext | undefined;
  reportDecodedFrame: (
    asset: Asset,
    blob: Blob,
    width: number,
    height: number,
  ) => Promise<void>;
  readSequenceFrame: (
    document: QuickDocumentScope,
    frame: SequenceSource,
    signal?: AbortSignal,
    cachedOnly?: boolean,
  ) => Promise<Blob>;
  retainSequencePreview: (
    document: QuickDocumentScope,
    id: number,
    bytes: number,
    evict: () => void,
  ) => (() => void) | null;
  verifyPreview: (asset: Asset) => Promise<Asset | undefined>;
  probeMediaMetadata: (asset: Asset) => Promise<void>;
  hasCachedSvg: (asset: Asset) => boolean;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  getTabHost: (
    expectedTabId?: number,
  ) => Promise<{ host: string; supported: boolean }>;
  permissionOrigin: (asset: Asset) => string | null;
  previewSource: (asset: Asset) => string | null;
  sourceDetails: (asset: Asset) => AssetSourceDetails | null;
  observedUrls: () => ReadonlySet<string>;
  reportDimensions: (id: number, width: number, height: number) => void;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  readObservedGlbPreview: (
    asset: Asset,
    signal: AbortSignal,
    progress: (bytes: number) => void,
  ) => Promise<AdvancedPreview>;
  inspectLargeGlb: (
    asset: Asset,
    signal: AbortSignal,
  ) => Promise<
    import("../workers/protocol").ModelInspection & { sourceBytes: number }
  >;
  inspectLargeMedia: (
    asset: Asset,
    signal: AbortSignal,
    progress: (bytes: number, total: number) => void,
    destination?: FileSystemFileHandle,
  ) => Promise<StreamInspection | null>;
  canStreamArchive: (asset: Asset) => boolean;
  archiveMediaParts: (
    asset: Asset,
    signal: AbortSignal,
  ) => AsyncIterable<ArchivePart>;
  budgetSnapshot?: () => BudgetSnapshot;
}
