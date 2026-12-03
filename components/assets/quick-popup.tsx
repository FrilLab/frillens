import {
  Check,
  ChevronRight,
  CircleHelp,
  Copy,
  Download,
  PanelRight,
  RefreshCw,
  Search,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAdvancedAsset } from "../../lib/assets/advanced-format";
import { orderBatchAssets } from "../../lib/assets/batch";
import type { BinaryDetails } from "../../lib/assets/binary-inspection";
import {
  exportName,
  prepareAssetExport,
  saveBlobUrl,
} from "../../lib/assets/export";
import { extendedFormat } from "../../lib/assets/extended-formats";
import {
  chooseFileDestination,
  FileDestinationError,
  supportsFileDestination,
} from "../../lib/assets/file-destination";
import { inspectFontBlob, isFontFormat } from "../../lib/assets/font";
import { isMediaCategory } from "../../lib/assets/media";
import {
  assetMetadata,
  displayAssetSize,
  formatAssetBytes,
} from "../../lib/assets/metadata";
import { watchImageDownload } from "../../lib/assets/native-download";
import {
  createPopupSession,
  type PopupInspectionState,
  type PopupSession,
} from "../../lib/assets/popup";
import type { PreviewBackground } from "../../lib/assets/preview-background";
import {
  detectionKey,
  detectionOrigin,
  requestQuickDetection,
} from "../../lib/assets/quick-detection";
import {
  canReadAsset,
  MAX_MEDIA_BYTES,
  MAX_MODEL_BYTES,
} from "../../lib/assets/resource";
import { inspectSvgSprite } from "../../lib/assets/svg/resolver";
import { SVG_BUDGETS, SvgStageError } from "../../lib/assets/svg/types";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import {
  authorizeQuickTab,
  type QuickTabAccess,
  quickTabAccess,
} from "../../lib/runtime/quick-access";
import { createTrackedTimers } from "../../lib/runtime/session";
import {
  devtoolsShortcut,
  openQuickSidePanel,
  reloadCurrentTab,
} from "../../lib/runtime/tab-controls";
import { assetWorker } from "../../lib/workers/client";
import type { Asset, AssetCategory } from "../../types/asset";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  AdvancedAssetPreview,
  type AdvancedPreview,
} from "./advanced-asset-preview";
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
import { MediaThumbnail } from "./media-thumbnail";
import { SvgSpritePreview } from "./svg-sprite-preview";
import { VideoPreview } from "./video-preview";

type QuickFilter = "all" | "texture" | AssetCategory;

const filters: { key: QuickFilter; label: string }[] = [
  { key: "all", label: "filterAll" },
  { key: "image", label: "filterImage" },
  { key: "animation", label: "filterGif" },
  { key: "vector", label: "filterSvg" },
  { key: "video", label: "filterVideo" },
  { key: "audio", label: "filterAudio" },
  { key: "model", label: "filterModel" },
  { key: "texture", label: "filterTexture" },
  { key: "font", label: "filterFont" },
];

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

export function QuickAssetExplorer({
  layout = "compact",
}: {
  layout?: "compact" | "expanded";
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
  const [reloadBusy, setReloadBusy] = useState(false);
  const reloadPending = useRef(false);
  const [reloadError, setReloadError] = useState(false);
  const [filter, setFilter] = useState<QuickFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selected = state.assets.find((asset) => asset.id === selectedId);
  const [batchIds, setBatchIds] = useState<number[]>([]);
  const quickActionLock = useRef<AbortController | null>(null);
  const [handedOff, setHandedOff] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [previewBackground, setPreviewBackground] =
    useState<PreviewBackground>("checkerboard");
  const [advancedPreview, setAdvancedPreview] =
    useState<AdvancedPreview | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [binaryDetails, setBinaryDetails] = useState<BinaryDetails | null>(
    null,
  );
  const [svgCode, setSvgCode] = useState("");
  const sprite = useMemo(() => inspectSvgSprite(svgCode), [svgCode]);
  const [originalOpen, setOriginalOpen] = useState(false);
  const [svgCopied, setSvgCopied] = useState(false);
  const [downloadName, setDownloadName] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [largeProgress, setLargeProgress] = useState<number | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [nativeFailed, setNativeFailed] = useState(false);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState("");
  const [permissionBusy, setPermissionBusy] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [exportRestricted, setExportRestricted] = useState(false);

  const session = useRef<PopupSession | null>(null);
  const previewUrl = useRef<string | null>(null);
  const stopDownloadWatch = useRef<(() => void) | null>(null);
  const revision = useRef(0);
  const detailInspection = useRef<AbortController | null>(null);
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
    detailInspection.current?.abort();
    revision.current += 1;
    stopDownloadWatch.current?.();
    urlsRef.current.revoke(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(null);
    setPreview(null);
    setBinaryDetails(null);
    setAdvancedPreview(null);
    setSvgCode("");
    setOriginalOpen(false);
    setSvgCopied(false);
    setDownloadName("");
    setDimensions("");
    setLargeProgress(null);
    setPreviewLoading(false);
    setPreviewError("");
    setNativeFailed(false);
    setDownloadStatus("");
    setPermissionDenied(false);
    setExportRestricted(false);
  }

  useEffect(() => {
    let disposed = false;
    const timers = timersRef.current;
    const urls = urlsRef.current;
    const instance = createPopupSession((next) => {
      if (disposed) return;
      setState(next);
      if (!next.scanned) {
        quickActionLock.current?.abort();
        detailInspection.current?.abort();
        revision.current += 1;
        stopDownloadWatch.current?.();
        urls.clear();
        previewUrl.current = null;
        setSelectedId(null);
        setBatchIds([]);
        setHandedOff(new Set());
        setPreview(null);
        setBinaryDetails(null);
        setAdvancedPreview(null);
        setSvgCode("");
        setOriginalOpen(false);
        setSvgCopied(false);
        setDownloadName("");
        setDimensions("");
        setLargeProgress(null);
        setPreviewLoading(false);
        setPreviewError("");
        setNativeFailed(false);
        setDownloadStatus("");
        setExportRestricted(false);
      }
    });
    session.current = instance;
    void chrome.runtime
      .getPlatformInfo()
      .then(({ os }) => {
        if (!disposed) setShortcut(devtoolsShortcut(os));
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
    void sync();
    return () => {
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
      timers.dispose();
      urls.dispose();
    };
  }, []);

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

  async function reloadPage() {
    const tabId = tabIdRef.current;
    if (tabId === null || reloadPending.current) return;
    reloadPending.current = true;
    setReloadError(false);
    setReloadBusy(true);
    try {
      if (!(await reloadCurrentTab(tabId))) {
        setReloadError(true);
      }
    } catch {
      setReloadError(true);
    } finally {
      reloadPending.current = false;
      setReloadBusy(false);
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

  async function selectAsset(asset: Asset) {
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
    setSvgCode("");
    setOriginalOpen(false);
    setSvgCopied(false);
    setDimensions("");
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
      setLargeProgress(0);
      const details = await instance?.inspectLargeMedia(
        asset,
        signal,
        (bytes) => {
          if (current === revision.current) setLargeProgress(bytes);
        },
      );
      if (current !== revision.current) return;
      setLargeProgress(null);
      if (!signal.aborted)
        setBinaryDetails({
          structure: details ?? {
            scope: "container",
            status: "unavailable",
            bytes: 0,
          },
        });
    }

    if (
      isMediaCategory(asset.category) &&
      (displayAssetSize(asset) ?? 0) > MAX_MEDIA_BYTES
    ) {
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
      if (isAdvancedAsset(asset)) {
        const format = asset.format;
        let result: AdvancedPreview | undefined;
        if (format === "glb" || format === "gltf") {
          const { details } = await assetWorker.run(
            { operation: "model.inspect", blob, format },
            signal,
          );
          result = { kind: "model", details, blob, format };
        } else if (format === "hdr" || format === "ktx2") {
          const details = await assetWorker.run(
            { operation: "texture.inspect", blob, format },
            signal,
          );
          result = { kind: "texture", details, blob };
        } else if (isFontFormat(format)) {
          const details = await inspectFontBlob(blob, format, signal);
          result = { kind: "font", details, blob };
        }
        if (result && current === revision.current) setAdvancedPreview(result);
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
      setSvgCode(code);
      setExportRestricted(Boolean(svgInfo && !svgInfo.exportDecision.allowed));
      setDownloadName(exportName(asset, blob));
      void assetWorker
        .run(
          { operation: "media.inspect", blob },
          detailInspection.current?.signal,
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
          ].includes(error.diagnostic.reason ?? "")
        ) {
          setPreviewLoading(false);
          await inspectLarge();
        }
      }
    } finally {
      if (current === revision.current) setPreviewLoading(false);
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
        setDownloadStatus("mediaFileDestinationUnavailable");
        return;
      }
      const result = await instance.inspectLargeMedia(
        asset,
        controller.signal,
        (bytes) => {
          if (current === revision.current) setLargeProgress(bytes);
        },
        destination,
      );
      if (current === revision.current && !controller.signal.aborted)
        setDownloadStatus(
          result?.status === "valid" ? "mediaFileSaved" : "mediaFileSaveFailed",
        );
    } catch (error) {
      if (
        current === revision.current &&
        !(error instanceof DOMException && error.name === "AbortError")
      )
        setDownloadStatus(
          error instanceof FileDestinationError
            ? "mediaFileDestinationWriteFailed"
            : "mediaFileSaveFailed",
        );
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
      setPermissionBusy(false);
    }
  }

  async function downloadSelected(representation?: "png") {
    if (!selected || !canReadAsset(selected) || downloadBusy) return;
    setDownloadBusy(true);
    setDownloadStatus("");
    const current = revision.current;
    try {
      const prepared = await prepareAssetExport(
        selected,
        readAsset,
        inspectSvg,
        representation,
      );
      if (current !== revision.current) return;
      const url = urlsRef.current.create(prepared.blob);
      try {
        saveBlobUrl(url, prepared.filename || downloadName || selected.name);
      } finally {
        urlsRef.current.scheduleRevoke(url, 30000);
      }
    } catch (error) {
      if (current === revision.current) {
        setDownloadStatus(previewErrorKey(error));
      }
    } finally {
      setDownloadBusy(false);
    }
  }

  async function downloadOriginal() {
    const instance = session.current;
    if (!selected || !instance || !enabled || downloadBusy) return;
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
    try {
      const id = await instance.downloadOriginal(selected);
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
      if (current === revision.current) {
        setDownloadStatus("popupOriginalDownloadFailed");
      }
    } finally {
      setDownloadBusy(false);
    }
  }

  async function copySvg() {
    if (!svgCode) return;
    try {
      await navigator.clipboard.writeText(svgCode);
      setSvgCopied(true);
      timersRef.current.set(() => setSvgCopied(false), 1500);
    } catch {}
  }

  const visible = orderBatchAssets(
    state.assets.filter(
      (asset) =>
        (filter === "all" ||
          asset.category === filter ||
          (filter === "texture" && ["hdr", "ktx2"].includes(asset.format))) &&
        `${asset.name} ${asset.format}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    ),
    handedOff,
  );

  const nativeSource =
    selected && enabled && !nativeFailed
      ? session.current?.previewSource(selected)
      : null;
  const displayPreview = preview || nativeSource;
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
  const pngLabel = msg("downloadSvgPng") || "Save PNG snapshot";
  const canDownloadOriginal =
    selected &&
    enabled &&
    (!preview || previewError || exportRestricted) &&
    session.current?.canDownloadOriginal(selected);
  const hasSvgEditor = Boolean(selected?.svgOriginal || svgCode);
  const largePreview = Boolean(
    displayPreview &&
      !hasSvgEditor &&
      !sprite &&
      selected &&
      !isMediaCategory(selected.category),
  );

  return (
    <main
      data-preview-background={previewBackground}
      className={`p-3 ${selected ? "flex flex-col gap-2.5 overflow-hidden" : "space-y-2.5 overflow-y-auto"} ${expanded ? `w-full min-w-0 ${selected ? "h-dvh" : ""}` : `w-[400px] max-h-[580px] ${selected ? "h-[580px]" : ""}`}`}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border pb-2">
        <div className="min-w-0">
          <h1 className="text-sm font-semibold leading-tight">
            <span className="text-[#1186ce]">Fril</span>Lens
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
            className="size-7"
            aria-label={msg("reloadWithoutCache")}
            title={msg("reloadWithoutCache")}
            disabled={controlBusy || reloadBusy || !state.supported}
            onClick={() => void reloadPage()}
          >
            <RefreshCw
              size={15}
              aria-hidden="true"
              className={reloadBusy ? "animate-spin" : ""}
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
            aria-label={msg("popupHelp")}
            wideTooltip
            tooltip={[
              shortcut
                ? msg("popupDevtoolsHint", shortcut)
                : msg("popupDevtoolsMenuHint"),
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

      {sidePanelError && (
        <p role="status" className="text-xs text-muted">
          {msg("popupSidePanelFailed")}
        </p>
      )}
      {reloadError && (
        <p role="status" className="text-xs text-muted">
          {msg("popupReloadFailed")}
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
          <div className={selected ? "hidden" : "space-y-2.5"}>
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
                  variant={filter === item.key ? "outline" : "ghost"}
                  className={`h-6 px-2 text-xs ${
                    filter === item.key
                      ? "border-[#1186ce] text-foreground"
                      : "text-muted"
                  }`}
                  aria-pressed={filter === item.key}
                  onClick={() => {
                    if (filter === item.key) return;
                    resetPreview();
                    setBatchIds([]);
                    setFilter(item.key);
                  }}
                >
                  {msg(item.label)}
                </Button>
              ))}
            </div>

            {state.assets.length > 0 && (
              <BatchDownload
                fileDestination={layout === "expanded"}
                canStreamArchive={(asset) =>
                  session.current?.canStreamArchive(asset) ?? false
                }
                archiveMediaParts={(asset, signal) => {
                  const current = session.current;
                  if (!current) throw new Error("unavailable");
                  return current.archiveMediaParts(asset, signal);
                }}
                selected={state.assets.filter((asset) =>
                  batchIds.includes(asset.id),
                )}
                visible={visible.filter(
                  (asset) =>
                    canReadAsset(asset) ||
                    session.current?.canDownloadOriginal(asset),
                )}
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
                onPreviewBackgroundChange={setPreviewBackground}
              />
            )}

            {visible.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted">
                {msg("noAssets")}
              </p>
            ) : (
              <ul
                className={`grid auto-rows-max grid-cols-2 items-start gap-2 ${expanded ? "sm:grid-cols-3" : "max-h-72 overflow-y-auto pr-0.5"}`}
              >
                {visible.map((asset) => {
                  const readable =
                    canReadAsset(asset) ||
                    Boolean(session.current?.canDownloadOriginal(asset));
                  return (
                    <li
                      key={asset.id}
                      className={`relative flex min-w-0 flex-col gap-1 rounded-md border p-1.5 ${selected?.id === asset.id ? "border-[#1186ce] bg-accent" : "border-border hover:bg-accent"}`}
                    >
                      <input
                        type="checkbox"
                        className="absolute top-2 left-2 z-10 accent-[#1186ce]"
                        aria-label={`${msg("selectAsset")} ${asset.name}`}
                        checked={batchIds.includes(asset.id)}
                        disabled={!readable}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setBatchIds((ids) =>
                            checked
                              ? [...new Set([...ids, asset.id])]
                              : ids.filter((id) => id !== asset.id),
                          );
                        }}
                      />
                      <button
                        type="button"
                        aria-pressed={selected?.id === asset.id}
                        onClick={() => void selectAsset(asset)}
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
                          <span className="asset-preview-background flex aspect-[3/2] w-full items-center justify-center rounded-sm text-muted">
                            {asset.format.toUpperCase()}
                          </span>
                        ) : (
                          <QuickAssetThumbnail
                            asset={asset}
                            read={readThumbnail}
                            verifyPreview={verifyPreview}
                            preferValidated={
                              session.current?.hasCachedSvg(asset) ?? false
                            }
                            onDimensions={reportDimensions}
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
                          title={asset.name}
                        >
                          {asset.name}
                        </span>
                        <span
                          className="w-full break-words text-[11px] text-muted"
                          title={assetMetadata(asset)}
                        >
                          {assetMetadata(asset)}
                        </span>
                      </button>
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
                          setHandedOff((previous) => new Set([...previous, id]))
                        }
                        lock={quickActionLock}
                      />
                      <AssetTrustLabel asset={asset} />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {selected && (
            <section className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
              <AssetDetailHeader
                asset={selected}
                metadata={
                  sprite
                    ? `SVG · ${sprite.count} ${msg("spriteSymbols")} · ${displayAssetSize(selected) === null ? "—" : formatAssetBytes(displayAssetSize(selected) ?? 0)}`
                    : assetMetadata(selected, dimensions)
                }
                onClose={resetPreview}
              />

              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
                <div
                  className={
                    largePreview
                      ? "flex shrink-0 flex-col gap-2"
                      : "shrink-0 space-y-2"
                  }
                >
                  {advancedPreview && (
                    <AdvancedAssetPreview
                      key={selected.id}
                      value={advancedPreview}
                      name={selected.name}
                      expanded={expanded}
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
                  {sprite && <SvgSpritePreview sprite={sprite} />}
                  {displayPreview &&
                    !sprite &&
                    !isMediaCategory(selected.category) && (
                      <img
                        key={displayPreview}
                        src={displayPreview}
                        referrerPolicy="no-referrer"
                        alt={msg("previewTitle")}
                        className={`w-full rounded-sm object-contain asset-preview-background ${largePreview ? (expanded ? "h-[clamp(320px,45dvh,560px)] shrink-0" : "h-80 shrink-0") : "max-h-36"}`}
                        onLoad={(event) => {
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
                          setDimensions(
                            `${img.naturalWidth} × ${img.naturalHeight}`,
                          );
                        }}
                        onError={() => {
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

                {expanded &&
                  binaryDetails?.structure?.status === "valid" &&
                  supportsFileDestination() && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={largeProgress !== null}
                      onClick={() => void saveInspectedMedia(selected)}
                    >
                      {msg("mediaFileSave")}
                    </Button>
                  )}
                <AssetDetailInfo
                  key={selected.id}
                  asset={selected}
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
                                ? "svgResolvedSource"
                                : "svgSource",
                            )}
                            {selected.svgAnimationReconstructed
                              ? ` · ${msg("svgAnimationReconstructedNote")}`
                              : ""}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 shrink-0 px-1.5 text-xs"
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
                        <textarea
                          readOnly
                          value={svgCode}
                          aria-label={msg(
                            selected.svgOriginal
                              ? "svgResolvedSource"
                              : "svgSource",
                          )}
                          className="min-h-0 w-full flex-1 resize-none rounded-md border border-input bg-background p-1.5 font-mono text-[11px]"
                        />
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
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-auto min-h-7 min-w-0 whitespace-normal"
                      disabled={
                        !canReadAsset(selected) ||
                        Boolean(extendedFormat(selected.format)) ||
                        downloadBusy ||
                        exportRestricted
                      }
                      onClick={() => void downloadSelected()}
                      aria-label={downloadLabel}
                      title={downloadLabel}
                    >
                      <Download
                        size={13}
                        className="shrink-0"
                        aria-hidden="true"
                      />
                      {downloadLabel}
                    </Button>
                    {preview &&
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
                        disabled={downloadBusy}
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
                {downloadStatus && (
                  <p role="status" className="text-xs text-muted">
                    {msg(downloadStatus)}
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
