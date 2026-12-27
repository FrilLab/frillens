import type { Asset, HostAccessGroup } from "../../types/asset";
import type { SequenceSource } from "../../types/image-sequence";
import type { AssetDomContext } from "../../types/semantic";
import type { BudgetSnapshot } from "../runtime/budget";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import type { AdvancedPreview } from "./advanced-inspection";
import type { AssetSourceDetails } from "./metadata";
import type { ModelProgress } from "./model-progress";
import type { IsolatedRasterPreview } from "./raster-preview-policy";
import type { SvgPipelineResult } from "./svg/types";
import type { VerificationProgressStore } from "./verification-progress";

export interface PopupInspectionState {
  assets: Asset[];
  host: string;
  supported: boolean;
  scanned: boolean;
  error: string | null;
  discoveryLimitReached?: boolean;
  discoveryScanning?: boolean;
  scanTruncated?: boolean;
  skippedCrossOriginFrames?: number;
  hostGroups?: HostAccessGroup[];
  grantedHostPatterns?: string[];
}

export interface PopupVerificationDiagnostics {
  discoveredAssets: number;
  autoVerificationCandidates: number;
  completedVerifications: number;
  pendingVerifications: number;
  unavailableAssets: number;
  unsafeAssets: number;
  verificationDurationMs: number;
  spriteSourceRequests: number;
  duplicateAcquisitions: number;
  settled: boolean;
}

export interface PopupSession {
  verificationProgress?: VerificationProgressStore;
  documentScope: () => QuickDocumentScope | null;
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
  readIsolatedPreview?: (
    asset: Asset,
    signal: AbortSignal,
    purpose?: "thumbnail" | "detail",
  ) => Promise<IsolatedRasterPreview>;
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
  hasCachedSvg: (asset: Asset) => boolean;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  getTabHost: (
    expectedTabId?: number,
  ) => Promise<{ host: string; supported: boolean }>;
  permissionOrigin: (asset: Asset) => string | null;
  markHostGranted: (pattern: string) => void;
  reverifyHost: (
    pattern: string,
    priorityIds?: readonly number[],
  ) => Promise<number>;
  retryUnavailable: (
    pattern?: string,
    priorityIds?: readonly number[],
  ) => Promise<number>;
  recordHostDenied: (pattern: string) => void;
  syncHostPermissionsAdded: (
    origins: readonly string[],
    priorityIds?: readonly number[],
  ) => Promise<number>;
  syncHostPermissionsRemoved: (origins: readonly string[]) => Promise<boolean>;
  refreshHostPermissions: () => Promise<string[]>;
  previewSource: (asset: Asset) => string | null;
  sourceDetails: (asset: Asset) => AssetSourceDetails | null;
  observedUrls: () => ReadonlySet<string>;
  reportDimensions: (id: number, width: number, height: number) => void;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  readObservedGlbPreview: (
    asset: Asset,
    signal: AbortSignal,
    progress: (value: ModelProgress) => void,
  ) => Promise<AdvancedPreview>;
  inspectLargeGlb: (
    asset: Asset,
    signal: AbortSignal,
  ) => Promise<
    import("../workers/protocol").ModelInspection & { sourceBytes: number }
  >;
  budgetSnapshot?: () => BudgetSnapshot;
  setPriorityIds?: (ids: readonly number[]) => void;
  verificationDiagnostics?: () => PopupVerificationDiagnostics;
}
