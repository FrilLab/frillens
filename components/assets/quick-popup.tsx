import {
  Check,
  ChevronRight,
  CircleHelp,
  Copy,
  Download,
  PanelRight,
  RefreshCw,
  ScanEye,
  Search,
  Undo2,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { devtoolsHelp, recordedResourceProvider } from "#profile-view";
import { isAdvancedAsset } from "../../lib/assets/advanced-format";
import {
  type AdvancedPreview,
  inspectAdvancedAsset,
} from "../../lib/assets/advanced-inspection";
import {
  type AssetFilter,
  availableAssetFilters,
  matchesAssetFilter,
} from "../../lib/assets/asset-filter";
import { assetTrust } from "../../lib/assets/asset-trust";
import {
  assetAllowedInMode,
  orderBatchAssets,
  pruneAssetSelection,
} from "../../lib/assets/batch";
import type { BinaryDetails } from "../../lib/assets/binary-inspection";
import { classifyAssetMimeType } from "../../lib/assets/classify";
import { exportName, prepareAssetExport } from "../../lib/assets/export";
import { extendedFormat } from "../../lib/assets/extended-formats";
import {
  chooseFileDestination,
  FileDestinationError,
  fileDestinationMessage,
  supportsFileDestination,
} from "../../lib/assets/file-destination";
import { fontFamilyCards } from "../../lib/assets/font-family";
import { groupImageSequences } from "../../lib/assets/image-sequence";
import { isMediaCategory } from "../../lib/assets/media";
import {
  assetMetadata,
  displayAssetSize,
  formatAssetBytes,
  selectedAssetBytes,
} from "../../lib/assets/metadata";
import {
  waitForDownloadCompletion,
  watchImageDownload,
} from "../../lib/assets/native-download";
import {
  createPopupSession,
  MAX_WEBSITE_GLB_PREVIEW_BYTES,
  type PopupInspectionState,
  type PopupSession,
} from "../../lib/assets/popup";
import {
  PREVIEW_BACKGROUNDS,
  type PreviewBackground,
} from "../../lib/assets/preview-background";
import { inspectQuickBinaryDetails } from "../../lib/assets/quick-binary-details";
import {
  detectionKey,
  detectionOrigin,
  requestQuickDetection,
} from "../../lib/assets/quick-detection";
import {
  quickDownloadKey,
  storedQuickDownload,
} from "../../lib/assets/quick-download-state";
import { canReadAsset, MAX_MODEL_BYTES } from "../../lib/assets/resource";
import { isRasterFormat } from "../../lib/assets/signatures";
import { largeMediaRoute } from "../../lib/assets/stream-media";
import { editedSvgFilename } from "../../lib/assets/svg/edit";
import { inspectSvgSprite } from "../../lib/assets/svg/resolver";
import { SVG_BUDGETS, SvgStageError } from "../../lib/assets/svg/types";
import {
  canAutoThumbnail,
  thumbnailKey,
} from "../../lib/assets/thumbnail-policy";
import {
  createThumbnailQueue,
  createThumbnailStore,
} from "../../lib/assets/thumbnail-queue";
import {
  canExportRaster,
  createRasterExportSlot,
  type RasterExportPhase,
  type RasterSize,
} from "../../lib/rendering/raster-export";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import { OperationClient } from "../../lib/runtime/operation-client";
import { assetOperationKind } from "../../lib/runtime/operation-progress";
import {
  authorizeQuickTab,
  type QuickTabAccess,
  quickTabAccess,
} from "../../lib/runtime/quick-access";
import {
  assetSourceId,
  handoffKey,
  QUICK_HANDOFF,
  type QuickHandoff,
  type QuickOperationRequest,
  type QuickSurface,
  routeQuickOperation,
} from "../../lib/runtime/quick-operation";
import { createTrackedTimers } from "../../lib/runtime/session";
import { openQuickSidePanel } from "../../lib/runtime/tab-controls";
import { assetWorker } from "../../lib/workers/client";
import type { Asset } from "../../types/asset";
import type { ImageSequence } from "../../types/image-sequence";
import {
  isActiveOperationStage,
  type OperationProgress,
} from "../../types/operation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { AdvancedAssetPreview } from "./advanced-asset-preview";
import {
  AdvancedThumbnail,
  type AdvancedThumbnailRead,
} from "./advanced-thumbnail";
import { AssetCardActions } from "./asset-card-actions";
import { AssetDetailHeader } from "./asset-detail-header";
import { AssetDetailInfo } from "./asset-detail-info";
import { AssetDiagnostics } from "./asset-diagnostics";
import {
  previewErrorKey,
  QuickAssetThumbnail,
  statusMessageKey,
} from "./asset-thumbnail";
import { AssetTrustLabel } from "./asset-trust";
import { AudioPreview } from "./audio-preview";
import { BatchDownload } from "./batch-download";
import { DownloadsPanel } from "./downloads-panel";
import { MediaThumbnail } from "./media-thumbnail";
import { OperationHandoff } from "./operation-handoff";
import { RasterExport } from "./raster-export";
import { SequenceCard, SequencePanel } from "./sequence-panel";
import { SvgSpritePreview } from "./svg-sprite-preview";
import { useSvgDraft } from "./use-svg-draft";
import { VideoPreview } from "./video-preview";

const TextureViewer = lazy(() => import("./texture-viewer"));

const filters: { key: AssetFilter; label: string }[] = [
  { key: "all", label: "filterAll" },
  { key: "image", label: "filterImage" },
  { key: "animation", label: "filterAnimated" },
  { key: "vector", label: "filterSvg" },
  { key: "video", label: "filterVideo" },
  { key: "audio", label: "filterAudio" },
  { key: "model", label: "filterModel" },
  { key: "texture", label: "filterTexture" },
  { key: "font", label: "filterFont" },
  { key: "sequences", label: "filterSequences" },
];

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);
const PREVIEW_BACKGROUND_KEY = "quick-preview-background";
const NO_HANDED_OFF_FONTS: ReadonlySet<number> = new Set();

function fontCount(count: number) {
  return count === 1
    ? msg("fontSingleFile")
    : msg("fontFileCount", String(count));
}

function previewPreference(value: unknown) {
  return PREVIEW_BACKGROUNDS.find((item) => item.value === value)?.value;
}

export function QuickAssetExplorer({
  layout = "compact",
  surface = "popup",
}: {
  layout?: "compact" | "expanded";
  surface?: QuickSurface;
}) {
  const expanded = layout === "expanded";
  const [state, setState] = useState<PopupInspectionState>({
    assets: [],
    host: "",
    supported: true,
    scanned: false,
    error: null,
  });
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [controlBusy, setControlBusy] = useState(true);
  const [tabAccess, setTabAccess] = useState<QuickTabAccess>("unsupported");
  const [activationError, setActivationError] = useState("");
  const [shortcut, setShortcut] = useState<string | null>(null);
  const [sidePanelError, setSidePanelError] = useState(false);
  const [fileContextFailed, setFileContextFailed] = useState(false);
  const [handoffMessage, setHandoffMessage] = useState("");
  const [restoredOperation, setRestoredOperation] = useState<
    QuickHandoff["operation"] | null
  >(null);
  const handoffAttempt = useRef(0);
  const [handoff, setHandoff] = useState<{
    required: boolean;
    proceed: () => void;
    intent?: QuickHandoff;
    failed?: boolean;
  } | null>(null);
  const [filter, setFilter] = useState<AssetFilter>("all");
  const [query, setQuery] = useState("");
  const [safeMode, setSafeMode] = useState(true);
  const session = useRef<PopupSession | null>(null);
  const [sequenceQueue] = useState(createThumbnailQueue);
  const [sequenceId, setSequenceId] = useState<string | null>(null);
  const [restoredSequence, setRestoredSequence] =
    useState<ImageSequence | null>(null);
  const instance = session.current;
  const document = instance?.documentScope();
  const sequences = useMemo(() => {
    const instance = session.current;
    if (!instance || !document || !enabled) return [];
    return groupImageSequences(
      state.assets.flatMap((asset) => {
        if (!assetAllowedInMode(asset, safeMode)) return [];
        const source = instance.sequenceSource(asset);
        return source ? [source] : [];
      }),
    );
  }, [state.assets, document, enabled, safeMode]);
  const sequence = restoredSequence?.frames.every(
    ({ assetId, revision: frameRevision }) => {
      const item = state.assets.find(
        (current) =>
          current.id === assetId && current.revision === frameRevision,
      );
      return item && assetAllowedInMode(item, safeMode);
    },
  )
    ? restoredSequence
    : sequences.find(({ id }) => id === sequenceId);
  const sequenceKey = sequence?.frames
    .map(
      ({ assetId, revision: frameRevision }) =>
        `${assetId}:${frameRevision ?? 0}`,
    )
    .join(",");
  useEffect(() => {
    if (sequenceId && !sequence) setSequenceId(null);
  }, [sequenceId, sequence]);
  const availableFilters = useMemo(
    () => availableAssetFilters(state.assets, safeMode, sequences.length > 0),
    [state.assets, safeMode, sequences.length],
  );
  const activeFilter = availableFilters.has(filter) ? filter : "all";
  useEffect(() => {
    if (filter !== activeFilter) setFilter(activeFilter);
  }, [filter, activeFilter]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selectedAsset = state.assets.find((asset) => asset.id === selectedId);
  const hiddenDetail = Boolean(
    selectedAsset && !assetAllowedInMode(selectedAsset, safeMode),
  );
  const selected = hiddenDetail ? undefined : selectedAsset;
  const [batchIds, setBatchIds] = useState<number[]>([]);
  const [familyBatchIds, setFamilyBatchIds] = useState<number[]>([]);
  const [batchActive, setBatchActive] = useState(false);
  const [familyBatchActive, setFamilyBatchActive] = useState(false);
  const familyDownload = useRef<(() => void) | null>(null);
  const allowedBatchIds = pruneAssetSelection(state.assets, batchIds, safeMode);
  useEffect(() => {
    if (allowedBatchIds !== batchIds) setBatchIds(allowedBatchIds);
  }, [allowedBatchIds, batchIds]);
  const quickActionLock = useRef<AbortController | null>(null);
  const [handedOff, setHandedOff] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [previewBackground, setPreviewBackground] =
    useState<PreviewBackground>("checkerboard");
  useEffect(() => {
    let current = true;
    function changed(
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) {
      const updated = previewPreference(
        changes[PREVIEW_BACKGROUND_KEY]?.newValue,
      );
      if (area === "session" && updated) {
        current = false;
        setPreviewBackground(updated);
      }
    }
    chrome.storage.onChanged.addListener(changed);
    void chrome.storage.session
      .get(PREVIEW_BACKGROUND_KEY)
      .then((value) => {
        const preference = previewPreference(value[PREVIEW_BACKGROUND_KEY]);
        if (current && preference) setPreviewBackground(preference);
      })
      .catch(() => {});
    return () => {
      current = false;
      chrome.storage.onChanged.removeListener(changed);
    };
  }, []);
  const [advancedPreview, setAdvancedPreview] =
    useState<AdvancedPreview | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [textureBlob, setTextureBlob] = useState<Blob | null>(null);
  const [textureInspectorOpen, setTextureInspectorOpen] = useState(false);
  const [binaryDetails, setBinaryDetails] = useState<BinaryDetails | null>(
    null,
  );
  const [svgCode, setSvgCode] = useState("");
  const svgDraft = useSvgDraft(svgCode);
  const resetSvgDraft = svgDraft.reset;
  const sprite = useMemo(() => inspectSvgSprite(svgCode), [svgCode]);
  const previewSprite = svgDraft.last ? svgDraft.last.sprite : sprite;
  const [originalOpen, setOriginalOpen] = useState(false);
  const [svgCopied, setSvgCopied] = useState(false);
  const [downloadName, setDownloadName] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [rasterSize, setRasterSize] = useState<RasterSize | null>(null);
  const [rasterExportPhase, setRasterExportPhase] =
    useState<RasterExportPhase>("idle");
  const [rasterExportSlot] = useState(() =>
    createRasterExportSlot(setRasterExportPhase),
  );
  const rasterExportBusy = rasterExportPhase !== "idle";
  const [largeProgress, setLargeProgress] = useState<number | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [nativeFailed, setNativeFailed] = useState(false);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState("");
  const [sharedDownloadStatus, setSharedDownloadStatus] = useState("");
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [exportRestricted, setExportRestricted] = useState(false);

  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [operationClient] = useState(() => new OperationClient());
  const [operations, setOperations] = useState<readonly OperationProgress[]>(
    () => operationClient.list(),
  );
  const activeOperationCount = useMemo(
    () => operations.filter((op) => isActiveOperationStage(op.stage)).length,
    [operations],
  );
  useEffect(() => {
    const unsubscribe = operationClient.subscribe(setOperations);
    void operationClient.sync();
    return () => {
      unsubscribe();
      operationClient.dispose();
    };
  }, [operationClient]);

  const [thumbnails] = useState(createThumbnailStore);
  useEffect(() => {
    thumbnails.retain(
      new Set(state.assets.filter(canAutoThumbnail).map(thumbnailKey)),
    );
  }, [state.assets, thumbnails]);
  const renderThumbnail = useCallback<AdvancedThumbnailRead>(
    (asset, signal, render) =>
      session.current?.renderThumbnail(asset, signal, render) ??
      Promise.reject(new Error("unavailable")),
    [],
  );
  const previewUrl = useRef<string | null>(null);
  const stopDownloadWatch = useRef<(() => void) | null>(null);
  const revision = useRef(0);
  const detailInspection = useRef<AbortController | null>(null);
  const detailExport = useRef<AbortController | null>(null);
  useEffect(() => () => detailInspection.current?.abort(), []);
  const scanRevision = useRef(0);
  const controlRevision = useRef(0);
  const tabIdRef = useRef<number | null>(null);
  const tabOriginRef = useRef<string | null>(null);
  const activationPending = useRef(false);
  const windowIdRef = useRef<number | null>(null);
  const timersRef = useRef(createTrackedTimers());
  const urlsRef = useRef(new ObjectUrlRegistry());

  function resetPreview() {
    setSequenceId(null);
    setRestoredSequence(null);
    detailExport.current?.abort();
    setRestoredOperation(null);
    closeHandoff();
    detailInspection.current?.abort();
    revision.current += 1;
    stopDownloadWatch.current?.();
    urlsRef.current.revoke(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(null);
    setFamilyBatchIds([]);
    setPreview(null);
    setBinaryDetails(null);
    setAdvancedPreview(null);
    setTextureBlob(null);
    setTextureInspectorOpen(false);
    resetSvgDraft();
    setSvgCode("");
    setOriginalOpen(false);
    setSvgCopied(false);
    setDownloadName("");
    setDimensions("");
    setRasterSize(null);
    setLargeProgress(null);
    setPreviewLoading(false);
    setPreviewError("");
    setNativeFailed(false);
    setDownloadStatus("");
    setDownloadBusy(false);
    rasterExportSlot.cancelActive();
    setPermissionBusy(false);
    setPermissionDenied(false);
    setExportRestricted(false);
  }

  const closeStaleSequence = useEffectEvent(() => {
    if (handoff?.intent?.sequence) closeHandoff();
  });
  useEffect(() => {
    void sequenceKey;
    closeStaleSequence();
  }, [sequenceKey]);

  const closeHiddenDetail = useEffectEvent(() => resetPreview());
  const closeStaleArchive = useEffectEvent(() => {
    if (handoff) closeHandoff();
  });
  useEffect(() => {
    if (allowedBatchIds !== batchIds) closeStaleArchive();
  }, [allowedBatchIds, batchIds]);
  useEffect(() => {
    if (hiddenDetail) closeHiddenDetail();
  }, [hiddenDetail]);

  useEffect(() => {
    let disposed = false;
    const timers = timersRef.current;
    const urls = urlsRef.current;
    const instance = createPopupSession((next) => {
      if (disposed) return;
      setState(next);
      if (!next.scanned) {
        thumbnails.clear();
        sequenceQueue.clear();
        setSequenceId(null);
        setRestoredSequence(null);
        handoffAttempt.current++;
        setHandoff(null);
        setRestoredOperation(null);
        setHandoffMessage("");
        quickActionLock.current?.abort();
        detailExport.current?.abort();
        detailInspection.current?.abort();
        revision.current += 1;
        setDownloadBusy(false);
        rasterExportSlot.cancelActive();
        setPermissionBusy(false);
        stopDownloadWatch.current?.();
        urls.clear();
        previewUrl.current = null;
        setSelectedId(null);
        setBatchIds([]);
        setFamilyBatchIds([]);
        setHandedOff(new Set());
        setPreview(null);
        setBinaryDetails(null);
        setAdvancedPreview(null);
        setTextureBlob(null);
        setTextureInspectorOpen(false);
        resetSvgDraft();
        setSvgCode("");
        setOriginalOpen(false);
        setSvgCopied(false);
        setDownloadName("");
        setDimensions("");
        setRasterSize(null);
        setLargeProgress(null);
        setPreviewLoading(false);
        setPreviewError("");
        setNativeFailed(false);
        setDownloadStatus("");
        setExportRestricted(false);
      }
    }, recordedResourceProvider);
    session.current = instance;
    void devtoolsHelp
      ?.shortcut()
      .then((value) => {
        if (!disposed) setShortcut(value);
      })
      .catch(() => {});

    async function sync() {
      const current = ++controlRevision.current;
      const scan = ++scanRevision.current;
      setControlBusy(true);
      setBusy(true);
      setSidePanelError(false);
      setActivationError("");
      instance.clear();
      try {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (disposed || current !== controlRevision.current) return;
        tabIdRef.current = tab?.id ?? null;
        windowIdRef.current = tab?.windowId ?? null;
        tabOriginRef.current = detectionOrigin(tab?.url);
        setTabAccess(quickTabAccess(tab));
        const host = await instance.getTabHost(tab?.id);
        if (disposed || current !== controlRevision.current) return;
        const active =
          host.supported && tab?.id !== undefined
            ? await requestQuickDetection(tab.id, "status")
            : false;
        if (disposed || current !== controlRevision.current) return;
        setEnabled(active);
        setControlBusy(false);
        if (active && tab?.id !== undefined) {
          await instance.inspect(true, tab.id);
        }
      } catch {
        if (!disposed && current === controlRevision.current) setEnabled(false);
      } finally {
        if (!disposed && current === controlRevision.current) {
          setControlBusy(false);
        }
        if (!disposed && scan === scanRevision.current) setBusy(false);
      }
    }

    function updated(tabId: number, change: chrome.tabs.OnUpdatedInfo) {
      if (tabIdRef.current !== tabId) return;
      if (change.status === "loading" || change.url) {
        controlRevision.current += 1;
        scanRevision.current += 1;
        setControlBusy(true);
        instance.clear();
      }
      if (change.status === "complete" || (change.url && !change.status)) {
        void sync();
      }
    }

    function activated(info: { tabId: number; windowId: number }) {
      if (
        windowIdRef.current !== null &&
        info.windowId !== windowIdRef.current
      ) {
        return;
      }
      if (tabIdRef.current === info.tabId) return;
      tabIdRef.current = info.tabId;
      setEnabled(false);
      void sync();
    }

    function removed(tabId: number) {
      if (tabIdRef.current !== tabId) return;
      tabIdRef.current = null;
      setEnabled(false);
      void sync();
    }

    function replaced(_added: number, removedId: number) {
      removed(removedId);
    }

    function detectionChanged(
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) {
      const tabId = tabIdRef.current;
      if (area !== "session" || tabId === null) return;
      const change = changes[detectionKey(tabId)];
      if (!change || change.oldValue === change.newValue) return;
      if (!change.newValue) setEnabled(false);
      void sync();
    }

    function permissionsRemoved() {
      if (!disposed && tabIdRef.current !== null) void sync();
    }
    function permissionsAdded() {
      if (
        !disposed &&
        !activationPending.current &&
        tabOriginRef.current === null
      ) {
        void sync();
      }
    }
    chrome.permissions?.onAdded?.addListener(permissionsAdded);
    chrome.permissions?.onRemoved?.addListener(permissionsRemoved);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onActivated.addListener(activated);
    chrome.tabs.onRemoved.addListener(removed);
    chrome.tabs.onReplaced.addListener(replaced);
    chrome.storage.onChanged.addListener(detectionChanged);
    function pageHidden() {
      resetSvgDraft();
      detailExport.current?.abort();
      rasterExportSlot.cancelActive();
      quickActionLock.current?.abort();
      detailInspection.current?.abort();
      operationClient.markLocalNonNativeInterrupted();
      instance.dispose();
    }
    window.addEventListener("pagehide", pageHidden);
    void sync();
    return () => {
      window.removeEventListener("pagehide", pageHidden);
      disposed = true;
      stopDownloadWatch.current?.();
      controlRevision.current += 1;
      scanRevision.current += 1;
      chrome.permissions?.onAdded?.removeListener(permissionsAdded);
      chrome.permissions?.onRemoved?.removeListener(permissionsRemoved);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onActivated.removeListener(activated);
      chrome.tabs.onRemoved.removeListener(removed);
      chrome.tabs.onReplaced.removeListener(replaced);
      chrome.storage.onChanged.removeListener(detectionChanged);
      urls.revoke(previewUrl.current);
      previewUrl.current = null;
      instance.dispose();
      session.current = null;
      thumbnails.clear();
      sequenceQueue.clear();
      rasterExportSlot.cancelActive();
      timers.dispose();
      urls.dispose();
    };
  }, [
    operationClient,
    rasterExportSlot,
    resetSvgDraft,
    sequenceQueue,
    thumbnails,
  ]);

  useEffect(() => {
    setSharedDownloadStatus("");
    const instance = session.current;
    const scope = instance?.documentScope();
    const source =
      selectedId === null ? undefined : instance?.sourceIdentity(selectedId);
    if (!scope || !source) return;
    let disposed = false;
    let descriptor: Awaited<ReturnType<typeof quickDownloadKey>> | undefined;
    let stop: (() => void) | undefined;
    let watched: number | null = null;

    function watch(value: unknown) {
      if (disposed || !descriptor) return;
      const id = storedQuickDownload(value, descriptor.identity);
      if (id === null || id === watched) return;
      watched = id;
      stop?.();
      setSharedDownloadStatus("popupOriginalDownloadStarted");
      stop = watchImageDownload(id, (result) => {
        if (!disposed && instance?.documentScope() === scope)
          setSharedDownloadStatus(
            result === "complete"
              ? "originalDownloadComplete"
              : "originalDownloadInterrupted",
          );
      });
    }

    function changed(
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) {
      const record = descriptor && changes[descriptor.key];
      if (area === "session" && record) watch(record.newValue);
    }

    void quickDownloadKey(scope, source)
      .then(async (result) => {
        if (disposed) return;
        descriptor = result;
        chrome.storage.onChanged.addListener(changed);
        const stored = await chrome.storage.session.get(result.key);
        if (watched === null) watch(stored[result.key]);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
      chrome.storage.onChanged.removeListener(changed);
    };
  }, [selectedId]);

  const readAsset = useCallback(
    (asset: Asset) =>
      session.current?.read(asset) ?? Promise.reject(new Error("unavailable")),
    [],
  );

  const readThumbnail = useCallback(
    (asset: Asset) =>
      session.current?.readThumbnail(asset) ??
      Promise.reject(new Error("unavailable")),
    [],
  );

  const verifyPreview = useCallback(
    (asset: Asset) =>
      session.current?.verifyPreview(asset) ?? Promise.resolve(),
    [],
  );

  const reportDimensions = useCallback(
    (id: number, width: number, height: number) =>
      session.current?.reportDimensions(id, width, height),
    [],
  );

  const inspectSvg = useCallback(
    (asset: Asset) =>
      session.current?.inspectSvg(asset) ?? Promise.resolve(null),
    [],
  );

  function openSidePanel() {
    const windowId = windowIdRef.current;
    if (windowId === null) return;
    setSidePanelError(false);
    // Preserve the user gesture; do not await a tab query here.
    void openQuickSidePanel(windowId).catch(() => setSidePanelError(true));
  }

  function continueOperationInSidePanel(op: OperationProgress) {
    const windowId = windowIdRef.current;
    if (windowId === null) return;
    const scope = session.current?.documentScope();
    setSidePanelError(false);
    if (scope) {
      const intent: QuickHandoff = {
        scope,
        operation: "download-handoff",
        operationId: op.id,
        sources: [],
        nonce: crypto.randomUUID(),
      };
      const offered = chrome.runtime.sendMessage({
        type: QUICK_HANDOFF,
        action: "offer",
        intent,
      });
      void openQuickSidePanel(windowId).catch(async () => {
        await offered.catch(() => {});
        void chrome.runtime
          .sendMessage({
            type: QUICK_HANDOFF,
            action: "cancel",
            tabId: scope.tabId,
            nonce: intent.nonce,
          })
          .catch(() => {});
        setSidePanelError(true);
      });
    } else {
      void openQuickSidePanel(windowId).catch(() => setSidePanelError(true));
    }
  }

  function closeHandoff() {
    handoffAttempt.current++;
    setHandoff(null);
  }

  function mediaOperation(
    asset: Asset,
    operation: "media-inspect" | "media-save",
  ): QuickOperationRequest {
    return {
      operation,
      assetIds: [asset.id],
      knownBytes: displayAssetSize(asset) ?? 0,
      needsFile: operation === "media-save",
    };
  }

  function routeOperation(
    request: QuickOperationRequest,
    proceed: () => void,
    contextFailure = false,
  ) {
    const instance = session.current;
    const scope = instance?.documentScope();
    if (contextFailure) setFileContextFailed(true);
    const route = routeQuickOperation(surface, request, {
      fileDestination:
        !contextFailure && !fileContextFailed && supportsFileDestination(),
      canOpenSidePanel: Boolean(
        scope && typeof chrome.sidePanel?.open === "function",
      ),
    });
    if (route === "direct") return false;
    if (route === "unavailable" || !scope || !instance) {
      setHandoffMessage("mediaFileDestinationUnavailable");
      return true;
    }
    const attempt = ++handoffAttempt.current;
    const required = route === "required";
    setHandoffMessage("");
    setHandoff({ required, proceed });
    void Promise.all(
      request.assetIds.map(async (id) => {
        const source = instance.sourceIdentity(id);
        if (!source) throw new Error("stale");
        return assetSourceId(source);
      }),
    )
      .then((sources) => {
        if (
          attempt !== handoffAttempt.current ||
          scope !== instance.documentScope()
        )
          return;
        setHandoff({
          required,
          proceed,
          intent: {
            scope,
            sources,
            operation: request.operation,
            ...(request.sequence ? { sequence: request.sequence } : {}),
            ...(request.operationId
              ? { operationId: request.operationId }
              : {}),
            ...(request.exportConfig
              ? { exportConfig: request.exportConfig }
              : {}),
            nonce: crypto.randomUUID(),
          },
        });
      })
      .catch(() => {
        if (attempt === handoffAttempt.current)
          setHandoff({ required, proceed, failed: true });
      });
    return true;
  }

  function offerHandoff(intent: QuickHandoff) {
    if (session.current?.documentScope() !== intent.scope) {
      closeHandoff();
      setHandoffMessage("operationHandoffStale");
      return;
    }
    closeHandoff();
    const offered = chrome.runtime.sendMessage({
      type: QUICK_HANDOFF,
      action: "offer",
      intent,
    });
    // Both API calls start in the initiating click. The panel listens for the
    // stored offer whether its page starts before or after the worker writes it.
    void openQuickSidePanel(intent.scope.windowId).catch(async () => {
      await offered.catch(() => {});
      void chrome.runtime
        .sendMessage({
          type: QUICK_HANDOFF,
          action: "cancel",
          tabId: intent.scope.tabId,
          nonce: intent.nonce,
        })
        .catch(() => {});
      setSidePanelError(true);
    });
    void offered.then(
      (ok) => {
        if (!ok) setHandoffMessage("operationHandoffStale");
      },
      () => setHandoffMessage("operationHandoffStale"),
    );
  }

  const restoreHandoff = useEffectEvent(async () => {
    const instance = session.current;
    const scope = instance?.documentScope();
    if (!instance || !scope || !state.scanned) return;
    try {
      const intent: QuickHandoff | null = await chrome.runtime.sendMessage({
        type: QUICK_HANDOFF,
        action: "consume",
        scope,
      });
      if (!intent || scope !== instance.documentScope()) return;
      if (intent.operation === "download-handoff" && intent.operationId) {
        setDownloadsOpen(true);
        void operationClient.sync();
        setRestoredOperation(intent.operation);
        setHandoffMessage("operationHandoffReady");
        return;
      }
      if (intent.exportConfig?.safeMode !== undefined) {
        setSafeMode(intent.exportConfig.safeMode);
      }
      const wanted = new Set(intent.sources);
      const matches: Asset[] = [];
      const sequenceOrder = new Map<string, Asset>();
      for (const asset of state.assets) {
        const source = instance.sourceIdentity(asset.id);
        if (source) {
          const hash = await assetSourceId(source);
          if (wanted.delete(hash)) {
            matches.push(asset);
            sequenceOrder.set(hash, asset);
          }
        }
        if (!wanted.size || scope !== instance.documentScope()) break;
      }
      if (scope !== instance.documentScope()) return;
      if (
        wanted.size ||
        matches.some(
          (asset) =>
            !assetAllowedInMode(asset, safeMode) ||
            (!canReadAsset(asset) && !instance.canDownloadOriginal(asset)),
        )
      ) {
        setHandoffMessage("operationHandoffStale");
        return;
      }
      if (intent.operation === "archive" && intent.sequence) {
        const descriptor = intent.sequence;
        const frames = intent.sources.flatMap((hash, index) => {
          const asset = sequenceOrder.get(hash);
          return asset?.format === descriptor.format &&
            instance.sourceDetails(asset)?.url
            ? [
                {
                  assetId: asset.id,
                  ...(asset.revision === undefined
                    ? {}
                    : { revision: asset.revision }),
                  index,
                },
              ]
            : [];
        });
        if (frames.length !== intent.sources.length) {
          setHandoffMessage("operationHandoffStale");
          return;
        }
        resetPreview();
        setRestoredSequence({
          ...descriptor,
          frames,
          id: intent.nonce,
          kind: "sequence",
          completeness: "unknown",
        });
      } else if (intent.operation === "archive") {
        resetPreview();
        setFilter("all");
        setQuery("");
        setBatchIds(matches.map((asset) => asset.id));
      } else {
        const asset = matches[0];
        if (!asset) return;
        void selectAsset(asset, true);
      }
      setRestoredOperation(intent.operation);
      setHandoffMessage("operationHandoffReady");
    } catch {
      if (scope === instance.documentScope())
        setHandoffMessage("operationHandoffStale");
    }
  });

  useEffect(() => {
    if (surface !== "sidepanel" || !state.scanned) return;
    function changed(
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) {
      const tabId = tabIdRef.current;
      if (
        area === "session" &&
        tabId !== null &&
        changes[handoffKey(tabId)]?.newValue
      )
        void restoreHandoff();
    }
    chrome.storage.onChanged.addListener(changed);
    void restoreHandoff();
    return () => chrome.storage.onChanged.removeListener(changed);
  }, [surface, state.scanned]);

  async function refreshAssets() {
    const instance = session.current;
    const tabId = tabIdRef.current;
    if (!enabled || !instance || tabId === null || busy) return;
    const scan = ++scanRevision.current;
    setBusy(true);
    try {
      if (await requestQuickDetection(tabId, "status")) {
        if (scan === scanRevision.current) await instance.inspect(true, tabId);
      } else if (scan === scanRevision.current) {
        setEnabled(false);
        instance.clear();
      }
    } catch {
      if (scan === scanRevision.current) setActivationError("popupScanFailed");
    } finally {
      if (scan === scanRevision.current) setBusy(false);
    }
  }

  async function toggleDetection(next: boolean) {
    const instance = session.current;
    const tabId = tabIdRef.current;
    const windowId = windowIdRef.current;
    if (
      !instance ||
      tabId === null ||
      windowId === null ||
      activationPending.current
    ) {
      return;
    }
    const control = ++controlRevision.current;
    const scan = ++scanRevision.current;
    setControlBusy(true);
    setBusy(next);
    setActivationError("");
    if (!next) {
      setEnabled(false);
      resetPreview();
      setBatchIds([]);
      instance.clear();
    }
    try {
      let origin: string | undefined;
      if (next) {
        activationPending.current = true;
        const access = await authorizeQuickTab(
          tabId,
          windowId,
          tabAccess,
          tabOriginRef.current,
          () =>
            control === controlRevision.current && session.current === instance,
        ).finally(() => {
          activationPending.current = false;
        });
        if (control !== controlRevision.current) return;
        if (access.status !== "ready") {
          if (access.status !== "stale") {
            setActivationError(
              access.status === "denied"
                ? "popupHostPermissionDenied"
                : "popupScanFailed",
            );
          }
          return;
        }
        origin = access.origin;
        tabOriginRef.current = origin;
        setTabAccess("available");
        const host = await instance.getTabHost(tabId);
        if (control !== controlRevision.current) return;
        if (!host.supported) {
          setActivationError("popupScanFailed");
          return;
        }
      }
      const active = await requestQuickDetection(
        tabId,
        next ? "start" : "stop",
        origin,
      );
      if (control !== controlRevision.current) return;
      setEnabled(active);
      setControlBusy(false);
      if (active) await instance.inspect(true, tabId);
      else if (next) setActivationError("popupScanFailed");
    } catch {
      if (control === controlRevision.current) {
        setEnabled(false);
        setActivationError("popupScanFailed");
        instance.clear();
      }
    } finally {
      if (control === controlRevision.current) setControlBusy(false);
      if (scan === scanRevision.current) setBusy(false);
    }
  }

  async function selectAsset(asset: Asset, deferLargeMedia = false) {
    thumbnails.cancelJobs();
    detailExport.current?.abort();
    setRestoredOperation(null);
    closeHandoff();
    detailInspection.current?.abort();
    detailInspection.current = new AbortController();
    const current = ++revision.current;
    stopDownloadWatch.current?.();
    urlsRef.current.revoke(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(asset.id);
    setPreview(null);
    setBinaryDetails(null);
    setAdvancedPreview(null);
    setTextureBlob(null);
    setTextureInspectorOpen(false);
    resetSvgDraft();
    setSvgCode("");
    setOriginalOpen(false);
    setSvgCopied(false);
    setDimensions("");
    setRasterSize(null);
    setPreviewError("");
    setNativeFailed(false);
    setDownloadStatus("");
    setLargeProgress(null);
    setPreviewLoading(false);
    setExportRestricted(false);
    const instance = session.current;
    const signal = detailInspection.current.signal;
    if (!instance) return;

    async function inspectLarge() {
      if (deferLargeMedia || signal.aborted) return;
      setLargeProgress(0);
      const op = operationClient.start({
        name: asset.name,
        kind: "asset-inspection",
        stage: "acquiring",
        tabId: tabIdRef.current ?? undefined,
        surface,
        ...(displayAssetSize(asset)
          ? { totalBytes: displayAssetSize(asset) ?? undefined }
          : {}),
        cancellable: true,
        signal,
        onCancel: () => detailInspection.current?.abort(),
      });
      const details = await instance?.inspectLargeMedia(
        asset,
        signal,
        (bytes) => {
          if (current === revision.current) setLargeProgress(bytes);
          operationClient.update(op.id, {
            stage: "validating",
            completedBytes: bytes,
          });
        },
      );
      if (current !== revision.current) return;
      setLargeProgress(null);
      if (!signal.aborted) {
        if (details && details.status === "valid") {
          operationClient.complete(op.id, { completedBytes: details.bytes });
        } else {
          operationClient.fail(op.id, "mediaStructureUnavailable", false);
        }
        setBinaryDetails({
          structure: details ?? {
            scope: "container",
            status: "unavailable",
            bytes: 0,
          },
        });
      }
    }

    const mediaRoute = largeMediaRoute(asset);
    if (mediaRoute === "original") return;
    if (mediaRoute === "stream") {
      const request = mediaOperation(asset, "media-inspect");
      if (
        !deferLargeMedia &&
        !routeOperation(request, () => void inspectLarge())
      )
        await inspectLarge();
      return;
    }
    let attemptedRanges = false;
    async function inspectGlb() {
      attemptedRanges = true;
      const result = await instance?.inspectLargeGlb(asset, signal);
      if (result && current === revision.current && !signal.aborted) {
        setAdvancedPreview({
          kind: "model",
          details: result.details,
          format: "glb",
          sourceBytes: result.sourceBytes,
        });
        setExportRestricted(true);
        setPreviewError("");
      }
    }

    if (!canReadAsset(asset)) return;
    setPreviewLoading(true);
    try {
      if (
        asset.format === "glb" &&
        (displayAssetSize(asset) ?? 0) > MAX_MODEL_BYTES
      ) {
        await inspectGlb();
        return;
      }
      const blob = await instance.read(asset);
      const classification = classifyAssetMimeType(blob.type) ?? asset;
      if (isAdvancedAsset(classification)) {
        const result = await inspectAdvancedAsset(
          blob,
          classification.format,
          signal,
        );
        if (current === revision.current) {
          setAdvancedPreview(result);
          if (result.kind === "texture") setTextureBlob(result.blob);
        }
        return;
      }
      const isSvg = blob.type === "image/svg+xml";
      const svgInfo = isSvg ? await instance.inspectSvg(asset) : null;
      const code = svgInfo
        ? (svgInfo.exportDecision.svgText ??
          svgInfo.reconstructedSource ??
          svgInfo.previewSource)
        : isSvg
          ? await blob.text()
          : "";
      if (current !== revision.current) return;
      setPreviewError("");
      if (isRasterFormat(classification.format)) setTextureBlob(blob);
      setSvgCode(code);
      setExportRestricted(Boolean(svgInfo && !svgInfo.exportDecision.allowed));
      setDownloadName(exportName(asset, blob));
      void inspectQuickBinaryDetails(
        instance.documentScope(),
        blob,
        signal,
        () => assetWorker.run({ operation: "media.inspect", blob }, signal),
      )
        .then((info) => {
          if (current === revision.current) setBinaryDetails(info);
        })
        .catch(() => {});
      if (extendedFormat(asset.format)) {
        setExportRestricted(true);
        return;
      }
      const url = urlsRef.current.create(blob);
      previewUrl.current = url;
      setPreview(url);
    } catch (error) {
      if (current === revision.current) {
        setPreviewError(previewErrorKey(error));
        if (asset.format === "glb") {
          try {
            if (attemptedRanges) throw error;
            await inspectGlb();
          } catch {
            if (current === revision.current)
              setPreviewError("modelRangeUnavailable");
          }
          return;
        }
        if (
          isMediaCategory(asset.category) &&
          error instanceof SvgStageError &&
          [
            "response_oversize",
            "decoded_oversize",
            "source_bytes_exceeded",
            "media_bytes_exceeded",
          ].includes(error.diagnostic.reason ?? "")
        ) {
          setPreviewLoading(false);
          const request = mediaOperation(asset, "media-inspect");
          if (
            !deferLargeMedia &&
            !routeOperation(request, () => void inspectLarge())
          )
            await inspectLarge();
        }
      }
    } finally {
      if (current === revision.current) setPreviewLoading(false);
    }
  }

  async function loadObservedModel(asset: Asset) {
    const instance = session.current;
    if (!instance) return;
    detailInspection.current?.abort();
    const controller = new AbortController();
    detailInspection.current = controller;
    const current = revision.current;
    setLargeProgress(0);
    setPreviewError("");
    const total = displayAssetSize(asset) ?? undefined;
    const op = operationClient.start({
      name: asset.name,
      kind: "asset-inspection",
      stage: "acquiring",
      tabId: tabIdRef.current ?? undefined,
      surface,
      ...(total ? { totalBytes: total } : {}),
      cancellable: true,
      signal: controller.signal,
      onCancel: () => controller.abort(),
    });
    try {
      const value = await instance.readObservedGlbPreview(
        asset,
        controller.signal,
        (bytes) => {
          if (current === revision.current) setLargeProgress(bytes);
          operationClient.update(op.id, {
            stage: "downloading",
            completedBytes: bytes,
          });
        },
      );
      if (current === revision.current && !controller.signal.aborted) {
        operationClient.complete(op.id);
        setAdvancedPreview(value);
      }
    } catch {
      if (current === revision.current && !controller.signal.aborted) {
        operationClient.fail(op.id, "modelViewerUnavailable", false);
        setPreviewError("modelViewerUnavailable");
      }
    } finally {
      if (current === revision.current) setLargeProgress(null);
    }
  }

  async function saveInspectedMedia(asset: Asset) {
    const current = revision.current;
    const instance = session.current;
    if (!instance) return;
    const controller = new AbortController();
    detailInspection.current?.abort();
    detailInspection.current = controller;
    setLargeProgress(0);
    setDownloadStatus("");
    const total = displayAssetSize(asset) ?? undefined;
    const op = operationClient.start({
      name: asset.name,
      kind: "media-save",
      stage: "preparing",
      tabId: tabIdRef.current ?? undefined,
      surface,
      ...(total ? { totalBytes: total } : {}),
      cancellable: true,
      signal: controller.signal,
      onCancel: () => controller.abort(),
    });
    try {
      const format = asset.format;
      const accept =
        format === "mp4"
          ? { "video/mp4": [".mp4"] }
          : format === "mov"
            ? { "video/quicktime": [".mov"] }
            : format === "m4a"
              ? { "audio/mp4": [".m4a"] }
              : undefined;
      const destination = await chooseFileDestination(asset.name, accept);
      if (current !== revision.current || controller.signal.aborted) return;
      if (!destination) {
        throw new FileDestinationError("context", null);
      }
      operationClient.update(op.id, { stage: "saving" }, true);
      const result = await instance.inspectLargeMedia(
        asset,
        controller.signal,
        (bytes) => {
          if (current === revision.current) setLargeProgress(bytes);
          operationClient.update(op.id, {
            stage: "saving",
            completedBytes: bytes,
          });
        },
        destination,
      );
      if (current === revision.current && !controller.signal.aborted) {
        if (result?.status === "valid") {
          operationClient.complete(op.id, { completedBytes: result.bytes });
          setDownloadStatus("mediaFileSaved");
        } else {
          operationClient.fail(op.id, "mediaFileSaveFailed");
          setDownloadStatus("mediaFileSaveFailed");
        }
      }
    } catch (error) {
      if (current !== revision.current || controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") {
        void operationClient.cancel(op.id);
        setDownloadStatus("fileDestinationCancelled");
        return;
      }
      if (error instanceof FileDestinationError && error.stage === "context")
        routeOperation(mediaOperation(asset, "media-save"), () => {}, true);
      const errKey =
        error instanceof FileDestinationError
          ? fileDestinationMessage(error)
          : "mediaFileSaveFailed";
      operationClient.fail(op.id, errKey);
      setDownloadStatus(errKey);
    } finally {
      if (current === revision.current) setLargeProgress(null);
    }
  }

  async function allowSelectedHost() {
    const instance = session.current;
    const origin = selected && instance?.permissionOrigin(selected);
    if (!selected || !origin || permissionBusy || !enabled) return;
    const current = revision.current;
    setPermissionBusy(true);
    setPermissionDenied(false);
    try {
      // Called directly from a user gesture, before any asynchronous work.
      const granted = await chrome.permissions.request({ origins: [origin] });
      if (current !== revision.current || session.current !== instance) return;
      if (granted) await selectAsset(selected);
      else setPermissionDenied(true);
    } catch {
      setPermissionDenied(true);
    } finally {
      if (current === revision.current && session.current === instance)
        setPermissionBusy(false);
    }
  }

  async function downloadSelected(representation?: "png" | "edited-svg") {
    if (
      !selected ||
      !canReadAsset(selected) ||
      downloadBusy ||
      rasterExportBusy ||
      batchActive ||
      familyBatchActive
    )
      return;
    const edited = svgDraft.current;
    if (representation === "edited-svg" && !edited) return;
    setDownloadBusy(true);
    setDownloadStatus("");
    const current = revision.current;
    const controller = new AbortController();
    detailExport.current = controller;
    const op = operationClient.start({
      name: downloadName || selected.name,
      kind:
        representation === "png"
          ? "raster-export"
          : representation === "edited-svg"
            ? "svg-download"
            : assetOperationKind(selected),
      stage: "preparing",
      tabId: tabIdRef.current ?? undefined,
      surface,
      ...(selected.size && selected.size > 0
        ? { totalBytes: selected.size }
        : {}),
      cancellable: true,
      signal: controller.signal,
      onCancel: () => controller.abort(),
    });
    try {
      let prepared: { blob: Blob; filename: string };
      if (representation === "edited-svg" && edited) {
        const instance = session.current;
        const document = instance?.documentScope();
        if (!instance || !document) throw new Error("unavailable");
        await instance.assertCurrentDocument(document, controller.signal);
        prepared = {
          blob: edited.blob,
          filename: editedSvgFilename(selected.name),
        };
      } else {
        operationClient.update(op.id, { stage: "validating" }, true);
        prepared = await prepareAssetExport(
          selected,
          readAsset,
          inspectSvg,
          representation === "png" ? "png" : undefined,
        );
      }
      if (controller.signal.aborted || current !== revision.current) return;
      const finalName = prepared.filename || downloadName || selected.name;
      operationClient.update(
        op.id,
        {
          name: finalName,
          stage: "saving",
          completedBytes: 0,
          totalBytes: prepared.blob.size,
        },
        true,
      );
      const url = URL.createObjectURL(prepared.blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename: finalName,
          conflictAction: "uniquify",
        });
        void operationClient.attachBrowserDownload(op.id, id);
        if (current === revision.current)
          setDownloadStatus("exportDownloading");
        await waitForDownloadCompletion(id, controller.signal);
        operationClient.complete(op.id, {
          completedBytes: prepared.blob.size,
          totalBytes: prepared.blob.size,
        });
        if (current === revision.current) setDownloadStatus("exportDownloaded");
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const errKey = previewErrorKey(error);
        operationClient.fail(op.id, errKey);
        if (current === revision.current) {
          setDownloadStatus(errKey);
        }
      }
    } finally {
      if (detailExport.current === controller) {
        detailExport.current = null;
        setDownloadBusy(false);
      }
    }
  }

  async function downloadOriginal() {
    const instance = session.current;
    if (!selected || !instance || !enabled || downloadBusy || rasterExportBusy)
      return;
    if (
      !window.confirm(
        msg(
          isMediaCategory(selected.category)
            ? "trustMediaNativeConfirm"
            : "trustNativeConfirm",
        ),
      )
    )
      return;
    const current = revision.current;
    setDownloadBusy(true);
    setDownloadStatus("");
    const total = displayAssetSize(selected) ?? undefined;
    const op = operationClient.start({
      name: selected.name,
      kind: assetOperationKind(selected),
      stage: "downloading",
      tabId: tabIdRef.current ?? undefined,
      surface,
      ...(total ? { totalBytes: total } : {}),
      cancellable: true,
    });
    try {
      const id = await instance.downloadOriginal(selected);
      void operationClient.attachBrowserDownload(op.id, id);
      if (current === revision.current) {
        setDownloadStatus("popupOriginalDownloadStarted");
        stopDownloadWatch.current?.();
        stopDownloadWatch.current = watchImageDownload(id, (result) => {
          if (current === revision.current)
            setDownloadStatus(
              result === "complete"
                ? "originalDownloadComplete"
                : "originalDownloadInterrupted",
            );
        });
      }
    } catch {
      operationClient.fail(op.id, "popupOriginalDownloadFailed");
      if (current === revision.current) {
        setDownloadStatus("popupOriginalDownloadFailed");
      }
    } finally {
      if (current === revision.current && session.current === instance)
        setDownloadBusy(false);
    }
  }

  async function copySvg() {
    const text = svgDraft.dirty ? svgDraft.current?.source : svgCode;
    if (!text) return;
    const current = revision.current;
    try {
      await navigator.clipboard.writeText(text);
      if (current !== revision.current) return;
      setSvgCopied(true);
      timersRef.current.set(() => setSvgCopied(false), 1500);
    } catch {}
  }

  const reportDecodedFrame = useCallback(
    (asset: Asset, blob: Blob, width: number, height: number) =>
      session.current?.reportDecodedFrame(asset, blob, width, height) ??
      Promise.resolve(),
    [],
  );
  const visibleSequences = sequences.filter((item) =>
    `${item.name} ${item.format}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const showingDetail = Boolean(selected || sequence);
  const visible = orderBatchAssets(
    state.assets.filter(
      (asset) =>
        assetAllowedInMode(asset, safeMode) &&
        matchesAssetFilter(asset, activeFilter) &&
        `${asset.name} ${asset.format} ${asset.fontFace?.family ?? ""}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    ),
    handedOff,
  );
  const visibleCards = fontFamilyCards(visible);
  const selectedFamily =
    selected?.category === "font"
      ? fontFamilyCards(
          state.assets.filter((asset) => assetAllowedInMode(asset, safeMode)),
        ).find((card) => card.members.some((asset) => asset.id === selected.id))
      : undefined;
  const familySelectable =
    selectedFamily?.members.filter((asset) => canReadAsset(asset)) ?? [];
  const familySelected = familySelectable.filter((asset) =>
    familyBatchIds.includes(asset.id),
  );
  const familySelectableIds = new Set(
    familySelectable.map((asset) => asset.id),
  );

  const selectable = visible.filter(
    (asset) =>
      canReadAsset(asset) || session.current?.canDownloadOriginal(asset),
  );
  const selectableIds = new Set(selectable.map((asset) => asset.id));
  const batchSelected = selectable.filter((asset) =>
    batchIds.includes(asset.id),
  );

  const nativeSource =
    selected &&
    enabled &&
    !nativeFailed &&
    (isMediaCategory(selected.category) ||
      (!previewLoading &&
        selected.status === "source_unavailable" &&
        assetTrust(selected) !== "unsafe" &&
        Boolean(previewError)))
      ? session.current?.previewSource(selected)
      : null;
  const displayPreview = svgDraft.last?.url || preview || nativeSource;
  const downloadLabel =
    msg(
      selected?.diagnostic?.stage === "sanitization"
        ? "downloadSanitizedSvg"
        : selected?.svgReconstructed
          ? "downloadReconstructedSvg"
          : "downloadAsset",
    ) ||
    msg("downloadAsset") ||
    "Download";
  const currentFileDownload = selected?.category === "font";
  const detailDownloadLabel = currentFileDownload
    ? msg("downloadCurrentFile")
    : downloadLabel;
  const pngLabel = msg("downloadSvgPng") || "Save PNG snapshot";
  const canDownloadOriginal =
    selected &&
    enabled &&
    (!preview || previewError || exportRestricted) &&
    session.current?.canDownloadOriginal(selected);
  const hasSvgEditor = Boolean(selected?.svgOriginal || svgCode);
  const exportSession = session.current;
  const exportDocument = exportSession?.documentScope();
  const inspectingTexture = Boolean(textureInspectorOpen && textureBlob);
  const largePreview = Boolean(
    !inspectingTexture &&
      displayPreview &&
      !hasSvgEditor &&
      !sprite &&
      selected &&
      !isMediaCategory(selected.category),
  );

  return (
    <main
      data-preview-background={previewBackground}
      className={`p-3 ${showingDetail ? "flex flex-col gap-2.5 overflow-hidden" : "space-y-2.5 overflow-y-auto"} ${expanded ? `w-full min-w-0 ${showingDetail ? "h-dvh" : ""}` : `w-[400px] max-h-[580px] ${showingDetail ? "h-[580px]" : ""}`}`}
    >
      {handoff && (
        <OperationHandoff
          required={handoff.required}
          ready={Boolean(handoff.intent)}
          failed={Boolean(handoff.failed)}
          onOpen={() => {
            if (handoff.intent) offerHandoff(handoff.intent);
          }}
          onContinue={() => {
            closeHandoff();
            handoff.proceed();
          }}
          onCancel={closeHandoff}
        />
      )}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border pb-2">
        <div className="min-w-0">
          <h1 className="leading-tight">
            <img
              src="/frillens.svg"
              alt="FrilLens"
              className="block h-5 w-auto max-w-full"
            />
          </h1>
          <p className="truncate text-[11px] text-muted">
            {state.host || msg("popupQuickSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="relative size-7"
            aria-label={msg("downloadsTitle")}
            aria-expanded={downloadsOpen}
            title={msg("downloadsTitle")}
            onClick={() => {
              setDownloadsOpen((open) => {
                if (!open) void operationClient.sync();
                return !open;
              });
            }}
          >
            <Download size={15} aria-hidden="true" />
            {activeOperationCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 flex min-w-4 items-center justify-center rounded-full bg-[#1186ce] px-1 text-[10px] font-semibold leading-4 text-white tabular-nums">
                {activeOperationCount}
              </span>
            )}
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7"
            aria-label={msg("refreshAssets")}
            title={msg("refreshAssets")}
            disabled={controlBusy || busy || !enabled}
            onClick={() => void refreshAssets()}
          >
            <RefreshCw
              size={15}
              aria-hidden="true"
              className={busy ? "animate-spin" : ""}
            />
          </Button>
          {!expanded && typeof chrome.sidePanel?.open === "function" && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              aria-label={msg("popupOpenSidePanel")}
              title={msg("popupOpenSidePanel")}
              disabled={controlBusy || windowIdRef.current === null}
              onClick={openSidePanel}
            >
              <PanelRight size={15} aria-hidden="true" />
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 text-muted"
            aria-label={msg(devtoolsHelp ? "popupHelp" : "popupQuickHelp")}
            wideTooltip
            tooltip={[
              devtoolsHelp?.hint(shortcut) ?? msg("popupQuickCoverage"),
              msg("assetCoverageHint"),
              msg("exportNotice"),
            ].join("\n\n")}
          >
            <CircleHelp size={15} aria-hidden="true" />
          </Button>
          <span className="text-xs text-muted">
            {msg(enabled ? "popupOn" : "popupOff")}
          </span>
          <Switch
            aria-label={msg("popupDetection")}
            checked={enabled}
            disabled={controlBusy || tabAccess === "unsupported"}
            onCheckedChange={(next) => void toggleDetection(next)}
          />
        </div>
      </header>
      {downloadsOpen && (
        <DownloadsPanel
          operations={operations}
          surface={surface}
          canOpenSidePanel={
            windowIdRef.current !== null &&
            typeof chrome.sidePanel?.open === "function"
          }
          canRetry={(id) => operationClient.canRetry(id)}
          onCancel={(id) => void operationClient.cancel(id)}
          onRetry={(id) => {
            operationClient.retry(id);
          }}
          onOpenFile={(id) => void operationClient.openFile(id)}
          onShowInFolder={(id) => void operationClient.showInFolder(id)}
          onClearCompleted={() => void operationClient.clearCompleted()}
          onContinueInSidePanel={
            surface === "popup" ? continueOperationInSidePanel : undefined
          }
          onClose={() => setDownloadsOpen(false)}
        />
      )}
      {handoffMessage && (
        <p role="status" className="shrink-0 text-xs text-muted">
          {msg(handoffMessage)}
        </p>
      )}

      {sidePanelError && (
        <p role="status" className="text-xs text-muted">
          {msg("popupSidePanelFailed")}
        </p>
      )}

      {tabAccess === "unsupported" && !controlBusy && (
        <p className="py-4 text-xs text-muted">{msg("popupUnsupportedPage")}</p>
      )}
      {tabAccess === "permission" && !enabled && (
        <p className="py-4 text-xs text-muted">{msg("sidePanelTabAccess")}</p>
      )}
      {activationError && (
        <p role="status" className="text-xs text-muted">
          {msg(activationError)}
        </p>
      )}

      {tabAccess === "available" && state.supported && !enabled && (
        <p className="py-6 text-center text-xs text-muted">
          {msg("popupPaused")}
        </p>
      )}
      {enabled && busy && (
        <p role="status" className="py-4 text-center text-xs text-muted">
          {msg("popupScanning")}
        </p>
      )}

      {state.error && (
        <p role="status" className="text-xs text-muted">
          {msg(state.error)}
        </p>
      )}

      {enabled && state.supported && state.scanned && !state.error && (
        <>
          <div className={showingDetail ? "hidden" : "space-y-2.5"}>
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search
                  className="pointer-events-none absolute top-2 left-2 text-muted"
                  size={13}
                  aria-hidden="true"
                />
                <Input
                  className="h-7 w-full pl-7 text-xs"
                  type="search"
                  value={query}
                  onChange={(event) => {
                    resetPreview();
                    setBatchIds([]);
                    setQuery(event.target.value);
                  }}
                  aria-label={msg("searchAssets")}
                  placeholder={msg("searchAssets")}
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-1">
              {filters.map((item) => (
                <Button
                  key={item.key}
                  type="button"
                  size="sm"
                  variant="filter"
                  className="h-6 px-2 text-xs"
                  aria-pressed={activeFilter === item.key}
                  disabled={!availableFilters.has(item.key)}
                  onClick={() => {
                    if (
                      activeFilter === item.key ||
                      !availableFilters.has(item.key)
                    )
                      return;
                    resetPreview();
                    setBatchIds([]);
                    setFilter(item.key);
                  }}
                >
                  {msg(item.label)}
                </Button>
              ))}
            </div>

            {state.discoveryLimitReached && !showingDetail && (
              <p
                role="status"
                className="text-[11px] text-muted"
                title={msg("discoveryLimitHelp")}
              >
                {msg("discoveryLimitReached", String(state.assets.length))}
              </p>
            )}

            {state.assets.length > 0 && (
              <BatchDownload
                onRoute={routeOperation}
                onActivityChange={setBatchActive}
                preferencesOnly={activeFilter === "sequences"}
                filePreferred={restoredOperation === "archive"}
                canStreamArchive={(asset) =>
                  session.current?.canStreamArchive(asset) ?? false
                }
                archiveMediaParts={(asset, signal) => {
                  const current = session.current;
                  if (!current) throw new Error("unavailable");
                  return current.archiveMediaParts(asset, signal);
                }}
                selected={batchSelected}
                visible={selectable}
                safeMode={safeMode}
                onSafeModeChange={(safe) => {
                  closeHandoff();
                  setSafeMode(safe);
                  setBatchIds((ids) =>
                    pruneAssetSelection(state.assets, ids, safe),
                  );
                }}
                canDownloadOriginal={(asset) =>
                  session.current?.canDownloadOriginal(asset) ?? false
                }
                downloadOriginal={(asset) =>
                  session.current?.downloadOriginal(asset) ??
                  Promise.reject(new Error("unavailable"))
                }
                handedOff={handedOff}
                onHandedOff={(ids) =>
                  setHandedOff((previous) => new Set([...previous, ...ids]))
                }
                onSelect={setBatchIds}
                read={readAsset}
                inspectSvg={inspectSvg}
                previewBackground={previewBackground}
                onPreviewBackgroundChange={(color) => {
                  setPreviewBackground(color);
                  void chrome.storage.session
                    .set({ [PREVIEW_BACKGROUND_KEY]: color })
                    .catch(() => {});
                }}
                operationClient={operationClient}
                surface={surface}
                tabId={tabIdRef.current ?? undefined}
              />
            )}

            {activeFilter === "sequences" &&
            document &&
            instance &&
            visibleSequences.length > 0 ? (
              <ul
                className={`grid auto-rows-max grid-cols-2 items-start gap-2 ${expanded ? "sm:grid-cols-3" : "max-h-72 overflow-y-auto pr-0.5"}`}
              >
                {!sequence &&
                  visibleSequences.map((item) => (
                    <SequenceCard
                      key={`${item.id}:${item.frames[0]?.assetId}`}
                      sequence={item}
                      document={document}
                      session={instance}
                      queue={sequenceQueue}
                      open={() => {
                        thumbnails.cancelJobs();
                        setSequenceId(item.id);
                      }}
                    />
                  ))}
              </ul>
            ) : visible.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted">
                {msg("noAssets")}
              </p>
            ) : (
              <ul
                className={`grid auto-rows-max grid-cols-2 items-start gap-2 ${expanded ? "sm:grid-cols-3" : "max-h-72 overflow-y-auto pr-0.5"}`}
              >
                {visibleCards.map(({ asset, key, members, family }) => {
                  const grouped = members.length > 1;
                  const name = grouped && family ? family : asset.name;
                  const formats = [
                    ...new Set(
                      members.map((member) => member.format.toUpperCase()),
                    ),
                  ].join(" / ");
                  const metadata =
                    asset.category === "font"
                      ? `${formats} · ${fontCount(members.length)} · ${selectedAssetBytes(members)}`
                      : assetMetadata(asset);
                  const memberIds = members
                    .filter((member) => selectableIds.has(member.id))
                    .map((member) => member.id);
                  const selectedCount = memberIds.filter((id) =>
                    batchIds.includes(id),
                  ).length;
                  const allSelected =
                    memberIds.length > 0 && selectedCount === memberIds.length;
                  return (
                    <li
                      key={key}
                      className={`relative flex min-w-0 flex-col gap-1 rounded-md border p-1.5 ${selected?.id === asset.id ? "border-[#1186ce] bg-accent" : "border-border hover:bg-accent"}`}
                    >
                      <input
                        type="checkbox"
                        className="absolute top-2 left-2 z-10 accent-[#1186ce]"
                        aria-label={`${msg("selectAsset")} ${name}`}
                        checked={allSelected}
                        ref={(node) => {
                          if (node)
                            node.indeterminate =
                              selectedCount > 0 && !allSelected;
                        }}
                        disabled={memberIds.length === 0}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setBatchIds((ids) =>
                            checked
                              ? [...new Set([...ids, ...memberIds])]
                              : ids.filter((id) => !memberIds.includes(id)),
                          );
                        }}
                      />
                      <button
                        type="button"
                        aria-pressed={members.some(
                          (member) => member.id === selected?.id,
                        )}
                        onClick={() => {
                          setFamilyBatchIds([]);
                          void selectAsset(asset);
                        }}
                        className="flex w-full min-w-0 shrink-0 flex-col gap-1 rounded-sm text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {isMediaCategory(asset.category) ? (
                          <MediaThumbnail
                            key={asset.id}
                            asset={asset}
                            source={
                              session.current?.previewSource(asset) ?? null
                            }
                            probe={(item) =>
                              session.current?.probeMediaMetadata(item) ??
                              Promise.resolve()
                            }
                          />
                        ) : isAdvancedAsset(asset) ? (
                          <AdvancedThumbnail
                            asset={asset}
                            store={thumbnails}
                            read={renderThumbnail}
                            paused={Boolean(selected)}
                          />
                        ) : (
                          <QuickAssetThumbnail
                            asset={asset}
                            read={readThumbnail}
                            verifyPreview={verifyPreview}
                            onDimensions={reportDimensions}
                            onDecoded={reportDecodedFrame}
                            source={
                              enabled
                                ? (session.current?.previewSource(asset) ??
                                  null)
                                : null
                            }
                          />
                        )}
                        <span
                          className="w-full truncate font-medium"
                          title={name}
                        >
                          {name}
                        </span>
                        <span
                          className="w-full break-words text-[11px] text-muted"
                          title={metadata}
                        >
                          {metadata}
                        </span>
                        {!!asset.textureUsage?.length && (
                          <span className="w-full truncate text-[11px] text-muted">
                            {[
                              ...new Set(
                                asset.textureUsage.map((usage) => usage.role),
                              ),
                            ].join(" / ")}
                          </span>
                        )}
                      </button>
                      {grouped && (
                        <div className="absolute top-2 right-2 z-10 flex items-center gap-0.5 rounded-sm border border-border bg-background/95 p-0.5 shadow-sm">
                          <span
                            className="px-1 font-semibold text-xs tabular-nums"
                            title={fontCount(members.length)}
                          >
                            {members.length}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-6"
                            disabled={batchActive || memberIds.length === 0}
                            aria-label={msg("downloadZip")}
                            tooltip={msg("downloadZip")}
                            onClick={() => {
                              if (batchActive || quickActionLock.current)
                                return;
                              // Mount the existing archive controller during the
                              // explicit gesture so a file picker can still open.
                              flushSync(() => {
                                setFamilyBatchIds(memberIds);
                                void selectAsset(asset);
                              });
                              familyDownload.current?.();
                            }}
                          >
                            <Download size={13} aria-hidden="true" />
                          </Button>
                        </div>
                      )}
                      {!grouped && (
                        <AssetCardActions
                          asset={asset}
                          source={
                            session.current?.sourceDetails(asset)?.url ?? null
                          }
                          read={readAsset}
                          inspectSvg={inspectSvg}
                          canDownloadOriginal={(item) =>
                            session.current?.canDownloadOriginal(item) ?? false
                          }
                          downloadOriginal={(item) =>
                            session.current?.downloadOriginal(item) ??
                            Promise.reject(new Error("unavailable"))
                          }
                          onDownloaded={(id) =>
                            setHandedOff(
                              (previous) => new Set([...previous, id]),
                            )
                          }
                          lock={quickActionLock}
                          operationClient={operationClient}
                          surface={surface}
                          tabId={tabIdRef.current ?? undefined}
                        />
                      )}
                      <AssetTrustLabel asset={asset} />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {sequence && document && session.current && (
            <SequencePanel
              key={`${sequence.id}:${sequenceKey}:${safeMode}`}
              sequence={sequence}
              document={document}
              session={session.current}
              queue={sequenceQueue}
              close={resetPreview}
              safeMode={safeMode}
              background={previewBackground}
              route={routeOperation}
              filePreferred={restoredOperation === "archive"}
              onHandedOff={(ids) =>
                setHandedOff((previous) => new Set([...previous, ...ids]))
              }
              operationClient={operationClient}
              surface={surface}
            />
          )}
          {selected && (
            <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
              <AssetDetailHeader
                asset={selected}
                metadata={
                  sprite
                    ? `SVG · ${sprite.count} ${msg("spriteSymbols")} · ${displayAssetSize(selected) === null ? "—" : formatAssetBytes(displayAssetSize(selected) ?? 0)}`
                    : selected.category === "font"
                      ? `${selected.format.toUpperCase()} · ${fontCount(1)} · ${selectedAssetBytes([selected])}`
                      : assetMetadata(selected, dimensions)
                }
                onClose={resetPreview}
                actions={
                  textureBlob && (
                    <Button
                      type="button"
                      size="icon"
                      variant="filter"
                      className="size-7 shrink-0"
                      aria-label={msg("textureViewerTitle")}
                      tooltip={msg("textureViewerTitle")}
                      aria-pressed={inspectingTexture}
                      onClick={() => setTextureInspectorOpen((open) => !open)}
                    >
                      <ScanEye size={15} aria-hidden="true" />
                    </Button>
                  )
                }
              />

              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
                {selectedFamily && selectedFamily.members.length > 1 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium">
                      {selectedFamily.family} ·{" "}
                      {fontCount(selectedFamily.members.length)}
                    </p>
                    <BatchDownload
                      compact
                      blocked={batchActive}
                      requestRef={familyDownload}
                      onActivityChange={setFamilyBatchActive}
                      onRoute={routeOperation}
                      selected={familySelected}
                      visible={familySelectable}
                      safeMode={safeMode}
                      onSafeModeChange={setSafeMode}
                      handedOff={NO_HANDED_OFF_FONTS}
                      onHandedOff={(ids) =>
                        setHandedOff(
                          (previous) => new Set([...previous, ...ids]),
                        )
                      }
                      onSelect={setFamilyBatchIds}
                      read={readAsset}
                      inspectSvg={inspectSvg}
                      previewBackground={previewBackground}
                      onPreviewBackgroundChange={setPreviewBackground}
                      operationClient={operationClient}
                      surface={surface}
                      tabId={tabIdRef.current ?? undefined}
                    />
                    <div className="space-y-1">
                      {selectedFamily.members.map((member) => (
                        <div
                          key={member.id}
                          className="flex min-w-0 items-center gap-1.5"
                        >
                          <input
                            type="checkbox"
                            className="shrink-0 accent-[#1186ce]"
                            aria-label={`${msg("selectAsset")} ${member.name}`}
                            checked={familySelected.some(
                              (item) => item.id === member.id,
                            )}
                            disabled={
                              batchActive ||
                              familyBatchActive ||
                              !familySelectableIds.has(member.id)
                            }
                            onChange={(event) => {
                              const checked = event.target.checked;
                              setFamilyBatchIds((ids) =>
                                checked
                                  ? [...new Set([...ids, member.id])]
                                  : ids.filter((id) => id !== member.id),
                              );
                            }}
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="filter"
                            className="h-auto min-h-6 min-w-0 flex-1 justify-start whitespace-normal break-all px-2 text-xs"
                            title={member.name}
                            aria-pressed={selected.id === member.id}
                            disabled={familyBatchActive}
                            onClick={() => {
                              if (selected.id !== member.id)
                                void selectAsset(member);
                            }}
                          >
                            {member.fontFace?.style} {member.fontFace?.weight} ·{" "}
                            {member.name}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div
                  className={
                    largePreview
                      ? "flex shrink-0 flex-col gap-2"
                      : "shrink-0 space-y-2"
                  }
                >
                  {advancedPreview && (
                    <AdvancedAssetPreview
                      beforeModelRender={thumbnails.whenIdle}
                      key={selected.id}
                      value={advancedPreview}
                      name={selected.name}
                      showTextureInspector={false}
                      loadModel={
                        advancedPreview.kind === "model" &&
                        !advancedPreview.blob &&
                        advancedPreview.sourceBytes !== undefined &&
                        advancedPreview.sourceBytes <=
                          MAX_WEBSITE_GLB_PREVIEW_BYTES
                          ? () => void loadObservedModel(selected)
                          : undefined
                      }
                      loadingModel={largeProgress !== null}
                    />
                  )}
                  {selected.mediaStatus && (
                    <p className="text-xs text-muted">
                      {msg(`media_${selected.mediaStatus}`)}
                    </p>
                  )}
                  {!displayPreview && !canReadAsset(selected) && (
                    <p className="text-xs text-muted">
                      {msg(
                        selected.status && selected.status !== "ready"
                          ? statusMessageKey(selected.status)
                          : "statusSourceUnavailable",
                      )}
                    </p>
                  )}

                  {largeProgress !== null && (
                    <div className="flex items-center gap-2 text-xs text-muted">
                      <span role="status">
                        {msg("mediaStructureProcessing")} ·{" "}
                        {formatAssetBytes(largeProgress)}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => detailInspection.current?.abort()}
                      >
                        {msg("cancelBatch")}
                      </Button>
                    </div>
                  )}
                  {previewLoading && (
                    <p role="status" className="text-xs text-muted">
                      {msg("previewLoading")}
                    </p>
                  )}

                  {previewError && !displayPreview && (
                    <p role="status" className="text-xs text-muted">
                      {msg(previewError)}
                      {canDownloadOriginal && assetTrust(selected) !== "unsafe"
                        ? ` ${msg("previewUnavailableOriginalAvailable")}`
                        : ""}
                    </p>
                  )}

                  {selected.diagnostic?.reason === "fetch_failed_or_blocked" &&
                    session.current?.permissionOrigin(selected) && (
                      <div className="space-y-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={permissionBusy || !enabled}
                          onClick={() => void allowSelectedHost()}
                        >
                          {msg("popupAllowImageHost")}
                        </Button>
                        <p className="break-all text-[11px] text-muted">
                          {session.current.permissionOrigin(selected)}
                        </p>
                        {permissionDenied && (
                          <p role="status" className="text-xs text-muted">
                            {msg("popupHostPermissionDenied")}
                          </p>
                        )}
                      </div>
                    )}

                  {displayPreview && selected.category === "video" && (
                    <VideoPreview
                      key={displayPreview}
                      src={displayPreview}
                      onDimensions={setDimensions}
                      onError={() => {
                        if (!preview) setNativeFailed(true);
                        setPreviewError("statusRenderingFailed");
                      }}
                    />
                  )}
                  {displayPreview && selected.category === "audio" && (
                    <AudioPreview
                      key={displayPreview}
                      src={displayPreview}
                      onError={() => {
                        if (!preview) setNativeFailed(true);
                        setPreviewError("statusRenderingFailed");
                      }}
                    />
                  )}
                  {previewSprite && <SvgSpritePreview sprite={previewSprite} />}
                  {inspectingTexture && textureBlob && (
                    <Suspense
                      fallback={<p role="status">{msg("previewLoading")}</p>}
                    >
                      <TextureViewer
                        key={selected.id}
                        blob={textureBlob}
                        name={selected.name}
                        textureUsage={selected.textureUsage}
                        beforeMaterialRender={thumbnails.whenIdle}
                      />
                    </Suspense>
                  )}
                  {displayPreview &&
                    !inspectingTexture &&
                    !previewSprite &&
                    !isMediaCategory(selected.category) && (
                      <img
                        key={displayPreview}
                        src={displayPreview}
                        referrerPolicy="no-referrer"
                        alt={msg("previewTitle")}
                        className={`w-full rounded-sm object-contain asset-preview-background ${largePreview ? (expanded ? "h-[clamp(320px,45dvh,560px)] shrink-0" : "h-80 shrink-0") : "max-h-36"}`}
                        onLoad={(event) => {
                          // Edited dimensions belong to the draft, not the source.
                          if (svgDraft.last) return;
                          const img = event.currentTarget;
                          if (
                            !img.naturalWidth ||
                            !img.naturalHeight ||
                            img.naturalWidth * img.naturalHeight >
                              SVG_BUDGETS.maxDecodedPixels
                          ) {
                            if (!preview) setNativeFailed(true);
                            else setPreviewError("statusRenderingFailed");
                            return;
                          }
                          reportDimensions(
                            selected.id,
                            img.naturalWidth,
                            img.naturalHeight,
                          );
                          if (preview && img.currentSrc === preview)
                            setRasterSize({
                              width: img.naturalWidth,
                              height: img.naturalHeight,
                            });
                          setDimensions(
                            `${img.naturalWidth} × ${img.naturalHeight}`,
                          );
                        }}
                        onError={() => {
                          if (svgDraft.last) return;
                          if (!preview) setNativeFailed(true);
                          else setPreviewError("statusRenderingFailed");
                        }}
                      />
                    )}

                  {import.meta.env.DEV && (
                    <AssetDiagnostics
                      asset={selected}
                      preview={
                        nativeFailed || previewError === "statusRenderingFailed"
                          ? "failed"
                          : dimensions
                            ? "rendered"
                            : displayPreview
                              ? "loading"
                              : "unavailable"
                      }
                      download={downloadStatus}
                    />
                  )}
                </div>

                {(binaryDetails?.structure?.status === "valid" ||
                  restoredOperation === "media-save") && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={largeProgress !== null}
                    onClick={() => {
                      const proceed = () => void saveInspectedMedia(selected);
                      if (
                        !routeOperation(
                          mediaOperation(selected, "media-save"),
                          proceed,
                        )
                      )
                        proceed();
                    }}
                  >
                    {msg("mediaFileSave")}
                  </Button>
                )}
                {restoredOperation === "media-inspect" && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void selectAsset(selected)}
                  >
                    {msg("operationInspectMedia")}
                  </Button>
                )}
                <AssetDetailInfo
                  key={selected.id}
                  asset={selected}
                  showTextureInspector={false}
                  binaryDetails={binaryDetails}
                  read={readAsset}
                  inspectSvg={inspectSvg}
                  source={session.current?.sourceDetails(selected) ?? null}
                />

                {hasSvgEditor && (
                  <div className="flex min-h-32 flex-1 flex-col gap-2">
                    {selected.svgOriginal && (
                      <div
                        className={
                          originalOpen
                            ? "flex min-h-20 flex-1 flex-col gap-1"
                            : "shrink-0"
                        }
                      >
                        <button
                          type="button"
                          className="flex w-full shrink-0 items-center gap-1 text-left text-xs text-muted"
                          aria-expanded={originalOpen}
                          aria-controls="quick-original-svg"
                          onClick={() => setOriginalOpen((open) => !open)}
                        >
                          <ChevronRight
                            size={12}
                            aria-hidden="true"
                            className={originalOpen ? "rotate-90" : ""}
                          />
                          {msg("svgOriginalSource")}
                        </button>
                        {originalOpen && (
                          <textarea
                            id="quick-original-svg"
                            readOnly
                            value={selected.svgOriginal}
                            aria-label={msg("svgOriginalSource")}
                            className="min-h-0 w-full flex-1 resize-none rounded-md border border-input bg-background p-1.5 font-mono text-[11px]"
                          />
                        )}
                      </div>
                    )}
                    {svgCode && (
                      <div className="flex min-h-20 flex-1 flex-col gap-1">
                        <div className="flex shrink-0 items-center justify-between gap-1">
                          <span className="text-[11px] text-muted">
                            {msg(
                              selected.svgOriginal
                                ? "svgEditResolvedSource"
                                : "svgEditSource",
                            )}
                            {selected.svgAnimationReconstructed
                              ? ` · ${msg("svgAnimationReconstructedNote")}`
                              : ""}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {svgDraft.dirty && (
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="size-6"
                                aria-label={msg("svgEditReset")}
                                disabled={downloadBusy}
                                onClick={() => {
                                  resetSvgDraft();
                                  setSvgCopied(false);
                                }}
                              >
                                <Undo2 size={13} aria-hidden="true" />
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 shrink-0 px-1.5 text-xs"
                              disabled={svgDraft.dirty && !svgDraft.current}
                              onClick={() => void copySvg()}
                            >
                              {svgCopied ? (
                                <Check size={12} aria-hidden="true" />
                              ) : (
                                <Copy size={12} aria-hidden="true" />
                              )}
                              {msg(svgCopied ? "copied" : "copyCode")}
                            </Button>
                          </div>
                        </div>
                        <textarea
                          value={svgDraft.text}
                          readOnly={downloadBusy}
                          spellCheck={false}
                          maxLength={SVG_BUDGETS.maxNetworkBytes}
                          onChange={(event) => {
                            setSvgCopied(false);
                            svgDraft.change(event.currentTarget.value);
                          }}
                          aria-label={msg(
                            selected.svgOriginal
                              ? "svgEditResolvedSource"
                              : "svgEditSource",
                          )}
                          aria-invalid={Boolean(svgDraft.error)}
                          className="min-h-0 w-full flex-1 resize-none rounded-md border border-input bg-background p-1.5 font-mono text-[11px]"
                        />
                        {svgDraft.dirty && (
                          <p role="status" className="text-[11px] text-muted">
                            {msg(
                              svgDraft.error ||
                                (svgDraft.current
                                  ? "svgEditModified"
                                  : "svgEditChecking"),
                            )}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <footer className="shrink-0 space-y-1.5 border-t border-border pt-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 max-w-[35%] break-words text-[11px] text-muted">
                    {selected.sources
                      .map((source) => msg(`source_${source}`))
                      .join(" · ")}
                  </span>
                  <div className="flex min-w-0 items-center justify-end gap-1.5">
                    {exportSession &&
                      exportDocument &&
                      textureBlob &&
                      rasterSize &&
                      preview &&
                      !previewError &&
                      assetTrust(selected) === "verified" &&
                      canExportRaster(
                        selected.format,
                        selected.animated,
                        rasterSize,
                      ) && (
                        <RasterExport
                          key={selected.id}
                          source={textureBlob}
                          original={rasterSize}
                          name={selected.name}
                          busy={
                            rasterExportBusy ||
                            downloadBusy ||
                            batchActive ||
                            familyBatchActive
                          }
                          slot={rasterExportSlot}
                          phase={rasterExportPhase}
                          beforeEncode={thumbnails.whenIdle}
                          confirmCurrent={(signal) =>
                            exportSession.assertCurrentDocument(
                              exportDocument,
                              signal,
                            )
                          }
                          operationClient={operationClient}
                          surface={surface}
                          tabId={tabIdRef.current ?? undefined}
                        />
                      )}
                    {svgDraft.dirty && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-auto min-h-7 min-w-0 whitespace-normal"
                        aria-label={msg("svgEditExport")}
                        tooltip={msg("svgEditExport")}
                        disabled={
                          !svgDraft.current ||
                          !exportDocument ||
                          downloadBusy ||
                          rasterExportBusy ||
                          batchActive ||
                          familyBatchActive
                        }
                        onClick={() => void downloadSelected("edited-svg")}
                      >
                        {msg("svgEditExportShort")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={
                        currentFileDownload
                          ? "h-6 min-w-0 px-1.5 text-[11px]"
                          : "h-auto min-h-7 min-w-0 whitespace-normal"
                      }
                      disabled={
                        !canReadAsset(selected) ||
                        largeMediaRoute(selected) !== "body" ||
                        Boolean(extendedFormat(selected.format)) ||
                        downloadBusy ||
                        rasterExportBusy ||
                        familyBatchActive ||
                        batchActive ||
                        exportRestricted
                      }
                      onClick={() => void downloadSelected()}
                      aria-label={detailDownloadLabel}
                      tooltip={detailDownloadLabel}
                    >
                      <Download
                        size={13}
                        className="shrink-0"
                        aria-hidden="true"
                      />
                      {currentFileDownload
                        ? msg("downloadCurrentShort")
                        : downloadLabel}
                    </Button>
                    {preview &&
                      !svgDraft.dirty &&
                      !exportRestricted &&
                      selected.format === "svg" &&
                      (selected.diagnostic?.stage === "sanitization" ||
                        selected.svgReconstructed) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-auto min-h-7 min-w-0 whitespace-normal"
                          disabled={downloadBusy}
                          aria-label={pngLabel}
                          title={pngLabel}
                          onClick={() => void downloadSelected("png")}
                        >
                          PNG
                        </Button>
                      )}
                    {canDownloadOriginal && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-auto min-h-7 min-w-0 whitespace-normal"
                        disabled={downloadBusy || rasterExportBusy}
                        onClick={() => void downloadOriginal()}
                      >
                        <Download
                          size={13}
                          className="shrink-0"
                          aria-hidden="true"
                        />
                        {msg("popupDownloadOriginal") ||
                          "Download original (unverified)"}
                      </Button>
                    )}
                  </div>
                </div>
                {rasterExportPhase === "settling" && (
                  <p role="status" className="text-xs text-muted">
                    {msg("rasterExportCancelling")}
                  </p>
                )}
                {(downloadStatus || sharedDownloadStatus) && (
                  <p role="status" className="text-xs text-muted">
                    {msg(downloadStatus || sharedDownloadStatus)}
                  </p>
                )}
              </footer>
            </section>
          )}
        </>
      )}
    </main>
  );
}
