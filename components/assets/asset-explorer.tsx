import {
  Check,
  CircleHelp,
  Copy,
  Download,
  Image,
  RefreshCw,
  RotateCcw,
  Search,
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
import { assetTrust } from "../../lib/assets/asset-trust";
import {
  assetAllowedInMode,
  orderBatchAssets,
  pruneAssetSelection,
} from "../../lib/assets/batch";
import type { BinaryDetails } from "../../lib/assets/binary-inspection";
import {
  createInspectionSession,
  type InspectionSession,
} from "../../lib/assets/devtools";
import {
  exportName,
  prepareAssetExport,
  saveBlobUrl,
} from "../../lib/assets/export";
import { extendedFormat } from "../../lib/assets/extended-formats";
import { inspectFontBlob, isFontFormat } from "../../lib/assets/font";
import { isMediaCategory } from "../../lib/assets/media";
import { assetMetadata } from "../../lib/assets/metadata";
import { MAX_RENDER_GLB_BYTES } from "../../lib/assets/model";
import { watchImageDownload } from "../../lib/assets/native-download";
import type { PreviewBackground } from "../../lib/assets/preview-background";
import {
  canReadAsset,
  MAX_ASSETS,
  MAX_MODEL_BYTES,
} from "../../lib/assets/resource";
import { inspectSvgSprite } from "../../lib/assets/svg/resolver";
import { SVG_BUDGETS } from "../../lib/assets/svg/types";
import { isTextureFormat } from "../../lib/assets/texture";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import { createTrackedTimers } from "../../lib/runtime/session";
import { assetWorker } from "../../lib/workers/client";
import type { Asset, AssetCategory } from "../../types/asset";
import type { FontDetails } from "../../types/font";
import type {
  ModelDetails as Details,
  TextureMetadata,
} from "../../types/model";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { AssetCardActions } from "./asset-card-actions";
import { AssetDetailHeader } from "./asset-detail-header";
import { AssetDetailInfo } from "./asset-detail-info";
import { AssetDiagnostics } from "./asset-diagnostics";
import {
  AssetThumbnail,
  previewErrorKey,
  statusMessageKey,
} from "./asset-thumbnail";
import { AssetTrustLabel } from "./asset-trust";
import { AudioPreview } from "./audio-preview";
import { BatchDownload } from "./batch-download";
import { FontThumbnail } from "./font-thumbnail";
import { MediaThumbnail } from "./media-thumbnail";
import { ModelDetails, TextureDetails } from "./model-details";
import { SvgSpritePreview } from "./svg-sprite-preview";
import { VideoPreview } from "./video-preview";

const LocalFontPreview = lazy(() => import("./font-preview"));
const InteractiveModel = lazy(() => import("./model-viewer"));
const TextureViewer = lazy(() => import("./texture-viewer"));

type Filter = "all" | "texture" | AssetCategory;
const filters: { key: Filter; label: string }[] = [
  { key: "all", label: "filterAll" },
  { key: "image", label: "filterImage" },
  { key: "animation", label: "filterAnimated" },
  { key: "vector", label: "filterSvg" },
  { key: "video", label: "filterVideo" },
  { key: "audio", label: "filterAudio" },
  { key: "model", label: "filterModel" },
  { key: "font", label: "filterFont" },
  { key: "texture", label: "filterTexture" },
];
const message = (key: string, substitution?: string) =>
  chrome.i18n.getMessage(key, substitution);

export function AssetExplorer() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [active, setActive] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [safeMode, setSafeMode] = useState(true);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [localAsset, setLocalAsset] = useState<Asset | null>(null);
  const selectedAsset =
    selectedId === -1
      ? localAsset
      : (assets.find((asset) => asset.id === selectedId) ?? null);
  const hiddenDetail = Boolean(
    selectedId !== -1 &&
      selectedAsset &&
      !assetAllowedInMode(selectedAsset, safeMode),
  );
  const selected = hiddenDetail ? null : selectedAsset;
  const [batchIds, setBatchIds] = useState<number[]>([]);
  const allowedBatchIds = pruneAssetSelection(assets, batchIds, safeMode);
  useEffect(() => {
    if (allowedBatchIds !== batchIds) setBatchIds(allowedBatchIds);
  }, [allowedBatchIds, batchIds]);
  const quickActionLock = useRef<AbortController | null>(null);
  const [handedOff, setHandedOff] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [previewBackground, setPreviewBackground] =
    useState<PreviewBackground>("checkerboard");
  const [preview, setPreview] = useState<string | null>(null);
  const [binaryDetails, setBinaryDetails] = useState<BinaryDetails | null>(
    null,
  );
  const [svgCode, setSvgCode] = useState("");
  const sprite = useMemo(() => inspectSvgSprite(svgCode), [svgCode]);
  const [svgCopied, setSvgCopied] = useState(false);
  const [model, setModel] = useState<Details | null>(null);
  const [modelBlob, setModelBlob] = useState<Blob | null>(null);
  const [showModelViewer, setShowModelViewer] = useState(false);
  const [embeddedPreview, setEmbeddedPreview] = useState<{
    blob: Blob;
    name: string;
  } | null>(null);
  const [texture, setTexture] = useState<TextureMetadata | null>(null);
  const [font, setFont] = useState<{ blob: Blob; details: FontDetails } | null>(
    null,
  );
  const [downloadName, setDownloadName] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [loading, setLoading] = useState(false);
  const [reloadBusy, setReloadBusy] = useState(false);
  const [reloadError, setReloadError] = useState(false);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [error, setError] = useState("");
  const [exportRestricted, setExportRestricted] = useState(false);
  const session = useRef<InspectionSession | null>(null);
  const previewUrl = useRef<string | null>(null);
  const stopDownloadWatch = useRef<(() => void) | null>(null);
  const [originalDownloadBusy, setOriginalDownloadBusy] = useState(false);
  const [originalDownloadStatus, setOriginalDownloadStatus] = useState("");
  const revision = useRef(0);
  const detailInspection = useRef<AbortController | null>(null);
  useEffect(() => () => detailInspection.current?.abort(), []);
  const timersRef = useRef(createTrackedTimers());
  const urlsRef = useRef(new ObjectUrlRegistry());

  useEffect(() => {
    const timers = timersRef.current;
    const urls = urlsRef.current;
    const instance = createInspectionSession(setAssets, (running) => {
      setActive(running);
      if (!running) {
        quickActionLock.current?.abort();
        timers.clear(reloadTimer.current);
        reloadTimer.current = null;
        setReloadBusy(false);
        detailInspection.current?.abort();
        revision.current += 1;
        stopDownloadWatch.current?.();
        setOriginalDownloadStatus("");
        urls.clear();
        previewUrl.current = null;
        setSelectedId(null);
        setLocalAsset(null);
        setBatchIds([]);
        setHandedOff(new Set());
        setPreview(null);
        setBinaryDetails(null);
        setSvgCode("");
        setSvgCopied(false);
        setModel(null);
        setModelBlob(null);
        setShowModelViewer(false);
        setEmbeddedPreview(null);
        setTexture(null);
        setFont(null);
        setDimensions("");
        setPreviewFailed(false);
        setDownloadError("");
        setLoading(false);
        setError("");
        setExportRestricted(false);
      }
    });
    session.current = instance;
    return () => {
      stopDownloadWatch.current?.();
      instance.dispose();
      session.current = null;
      previewUrl.current = null;
      timers.dispose();
      urls.dispose();
    };
  }, []);

  const readAsset = useCallback(
    (asset: Asset) =>
      session.current?.read(asset, true) ??
      Promise.reject(new Error("unavailable")),
    [],
  );

  const readThumbnail = useCallback(
    (asset: Asset) =>
      session.current?.read(asset) ?? Promise.reject(new Error("unavailable")),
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

  function resetSelection(clearBatch = true) {
    setLocalAsset(null);
    detailInspection.current?.abort();
    revision.current += 1;
    stopDownloadWatch.current?.();
    setOriginalDownloadStatus("");
    urlsRef.current.revoke(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(null);
    if (clearBatch) setBatchIds([]);
    setPreview(null);
    setBinaryDetails(null);
    setSvgCode("");
    setSvgCopied(false);
    setModel(null);
    setModelBlob(null);
    setShowModelViewer(false);
    setEmbeddedPreview(null);
    setTexture(null);
    setFont(null);
    setDownloadName("");
    setDimensions("");
    setPreviewFailed(false);
    setDownloadError("");
    setLoading(false);
    setError("");
    setExportRestricted(false);
  }

  const closeHiddenDetail = useEffectEvent(() => resetSelection(false));
  useEffect(() => {
    if (hiddenDetail) closeHiddenDetail();
  }, [hiddenDetail]);

  function reload() {
    if (reloadTimer.current !== null || !session.current) return;
    setReloadError(false);
    try {
      session.current.reload();
      urlsRef.current.clear();
      resetSelection();
      setReloadBusy(true);
      // The DevTools API has no completion callback. Navigation releases the
      // initiating lock while inspection is active.
      reloadTimer.current = timersRef.current.set(
        () => {
          reloadTimer.current = null;
          setReloadBusy(false);
        },
        active ? 3000 : 750,
      );
    } catch {
      setReloadError(true);
    }
  }

  async function inspectLocalModel(file: File) {
    resetSelection(false);
    const controller = new AbortController();
    detailInspection.current = controller;
    const current = revision.current;
    const format = /\.gltf$/i.test(file.name) ? "gltf" : "glb";
    setLocalAsset({
      id: -1,
      name: file.name,
      category: "model",
      format,
      size: file.size,
      sources: ["file"],
      readable: true,
    });
    setSelectedId(-1);
    setLoading(true);
    try {
      const result = await assetWorker.run(
        format === "glb" && file.size > MAX_MODEL_BYTES
          ? { operation: "model.metadata", blob: file }
          : { operation: "model.inspect", blob: file, format },
        controller.signal,
      );
      if (current !== revision.current) return;
      setModel(result.details);
      if (
        file.size <= (format === "glb" ? MAX_RENDER_GLB_BYTES : MAX_MODEL_BYTES)
      )
        setModelBlob(file);
      setExportRestricted(true);
    } catch {
      if (current === revision.current) setError("modelLocalUnavailable");
    } finally {
      if (current === revision.current) setLoading(false);
    }
  }

  async function select(asset: Asset) {
    setLocalAsset(null);
    detailInspection.current?.abort();
    detailInspection.current = new AbortController();
    const signal = detailInspection.current.signal;
    const current = ++revision.current;
    stopDownloadWatch.current?.();
    setOriginalDownloadStatus("");
    urlsRef.current.revoke(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(asset.id);
    setPreview(null);
    setBinaryDetails(null);
    setSvgCode("");
    setSvgCopied(false);
    setModel(null);
    setModelBlob(null);
    setShowModelViewer(false);
    setEmbeddedPreview(null);
    setTexture(null);
    setFont(null);
    setDimensions("");
    setPreviewFailed(false);
    setDownloadError("");
    setError("");
    setLoading(false);
    setExportRestricted(false);
    if (!canReadAsset(asset) || !session.current) return;

    setLoading(true);
    try {
      const instance = session.current;
      const blob = await instance.read(asset, true);
      if (isFontFormat(asset.format)) {
        const details = await inspectFontBlob(blob, asset.format, signal);
        if (current !== revision.current) return;
        setFont({ blob, details });
        setDownloadName(exportName(asset, blob));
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
      const details =
        asset.category === "model"
          ? await instance.modelDetails(asset, blob, signal)
          : null;
      const texDetails = isTextureFormat(asset.format)
        ? await instance.textureDetails(asset, blob, signal)
        : null;
      if (current !== revision.current) return;
      setSvgCode(code);
      setExportRestricted(Boolean(svgInfo && !svgInfo.exportDecision.allowed));
      setModel(details);
      if (details) setModelBlob(blob);
      setTexture(texDetails);
      if (texDetails) {
        setDimensions(`${texDetails.width} × ${texDetails.height}`);
      }
      setDownloadName(exportName(asset, blob));
      void assetWorker
        .run({ operation: "media.inspect", blob }, signal)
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
      setPreviewFailed(false);
      setPreview(url);
    } catch (err) {
      if (current === revision.current) setError(previewErrorKey(err));
    } finally {
      if (current === revision.current) setLoading(false);
    }
  }

  async function download(representation?: "png") {
    if (!selected || (!preview && !font) || exportRestricted) return;
    const current = revision.current;
    setDownloadError("");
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
    } catch (err) {
      if (current === revision.current) setDownloadError(previewErrorKey(err));
    }
  }

  async function downloadOriginal() {
    const instance = session.current;
    if (!selected || !instance || originalDownloadBusy) return;
    if (
      !window.confirm(
        message(
          isMediaCategory(selected.category)
            ? "trustMediaNativeConfirm"
            : "trustNativeConfirm",
        ),
      )
    )
      return;
    const current = revision.current;
    setOriginalDownloadBusy(true);
    setOriginalDownloadStatus("");
    try {
      const id = await instance.downloadOriginal(selected);
      if (current !== revision.current) return;
      setOriginalDownloadStatus("popupOriginalDownloadStarted");
      stopDownloadWatch.current?.();
      stopDownloadWatch.current = watchImageDownload(id, (result) => {
        if (current === revision.current)
          setOriginalDownloadStatus(
            result === "complete"
              ? "originalDownloadComplete"
              : "originalDownloadInterrupted",
          );
      });
    } catch {
      if (current === revision.current)
        setOriginalDownloadStatus("popupOriginalDownloadFailed");
    } finally {
      setOriginalDownloadBusy(false);
    }
  }

  async function downloadModelPackage() {
    if (!selected || !model || !session.current?.modelPackage) return;
    const current = revision.current;
    try {
      const instance = session.current;
      const blob = await instance.read(selected);
      const pkg = await instance.modelPackage?.(selected, blob);
      if (!pkg) return;
      if (current !== revision.current) return;
      const url = urlsRef.current.create(pkg.blob);
      try {
        saveBlobUrl(url, pkg.filename);
      } finally {
        urlsRef.current.scheduleRevoke(url, 30000);
      }
    } catch (err) {
      if (current === revision.current) setError(previewErrorKey(err));
    }
  }

  async function downloadEmbeddedTexture(
    imageIndex: number,
    previewOnly = false,
  ) {
    if (!selected || !session.current?.extractModelTextures) return;
    const current = revision.current;
    try {
      const instance = session.current;
      const blob = await instance.read(selected);
      const extracted = await instance.extractModelTextures?.(selected, blob);
      const target = extracted?.find((item) => item.index === imageIndex);
      if (!target) return;
      const texBlob = new Blob([target.bytes], { type: target.mimeType });
      if (current !== revision.current) return;
      if (previewOnly) {
        setEmbeddedPreview({ blob: texBlob, name: target.name });
        return;
      }
      const url = urlsRef.current.create(texBlob);
      try {
        saveBlobUrl(url, target.name);
      } finally {
        urlsRef.current.scheduleRevoke(url, 30000);
      }
    } catch (err) {
      if (current === revision.current) setError(previewErrorKey(err));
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
    assets.filter(
      (asset) =>
        assetAllowedInMode(asset, safeMode) &&
        (filter === "all" ||
          asset.category === filter ||
          (filter === "texture" &&
            (["hdr", "ktx2"].includes(asset.format) ||
              (asset.category === "image" &&
                (Boolean(asset.textureUsage?.length) ||
                  Boolean(asset.semantic?.isTexture)))))) &&
        `${asset.name} ${asset.format}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    ),
    handedOff,
  );
  const selectable = visible.filter(
    (asset) =>
      canReadAsset(asset) || session.current?.canDownloadOriginal(asset),
  );
  const batchSelected = selectable.filter((asset) =>
    batchIds.includes(asset.id),
  );

  const nativeSource =
    selected &&
    !previewFailed &&
    (isMediaCategory(selected.category) ||
      (!loading &&
        assetTrust(selected) !== "unsafe" &&
        (selected.status === "source_unavailable" || !canReadAsset(selected))))
      ? session.current?.previewSource(selected)
      : null;
  const displayPreview =
    selected && !previewFailed ? (preview ?? nativeSource) : null;

  return (
    <section className="space-y-3" data-preview-background={previewBackground}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="font-medium">{message("assetExplorerTitle")}</h2>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7"
            aria-label={message("refreshAssets")}
            title={message("refreshAssets")}
            disabled={!active || reloadBusy}
            onClick={() => session.current?.scan()}
          >
            <RefreshCw size={15} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7"
            aria-label={message("reloadWithoutCache")}
            title={message("reloadWithoutCache")}
            disabled={reloadBusy}
            onClick={reload}
          >
            <RotateCcw size={15} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 text-muted"
            aria-label={message("popupHelp")}
            wideTooltip
            tooltip={[
              message("assetCoverageHint"),
              message("exportNotice"),
            ].join("\n\n")}
          >
            <CircleHelp size={15} aria-hidden="true" />
          </Button>
          <span className="text-xs text-muted">
            {message(active ? "popupOn" : "popupOff")}
          </span>
          <Switch
            aria-label={message("popupDetection")}
            checked={active}
            onCheckedChange={(next) => {
              if (next) session.current?.start();
              else session.current?.stop();
            }}
          />
        </div>
      </div>
      {reloadError && <p role="status">{message("popupReloadFailed")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-36 flex-1">
          <Search
            className="pointer-events-none absolute top-2 left-2 text-muted"
            size={14}
            aria-hidden="true"
          />
          <Input
            className="w-full pl-7"
            type="search"
            value={query}
            onChange={(event) => {
              resetSelection();
              setQuery(event.target.value);
            }}
            aria-label={message("searchAssets")}
            placeholder={message("searchAssets")}
          />
        </div>
        <div className="flex flex-wrap gap-1">
          {filters.map((item) => (
            <Button
              key={item.key}
              type="button"
              size="sm"
              variant={filter === item.key ? "outline" : "ghost"}
              className={
                filter === item.key
                  ? "border-[#1186ce] text-foreground"
                  : "text-muted"
              }
              aria-pressed={filter === item.key}
              onClick={() => {
                if (filter === item.key) return;
                resetSelection();
                setFilter(item.key);
              }}
            >
              {message(item.label)}
            </Button>
          ))}
        </div>
      </div>
      {filter === "model" && (
        <label
          htmlFor="local-model-file"
          className="flex w-fit items-center gap-2 text-xs text-muted"
        >
          {message("modelChooseLocal")}
          <Input
            type="file"
            id="local-model-file"
            accept=".glb,.gltf"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void inspectLocalModel(file);
            }}
          />
        </label>
      )}
      <div
        className="flex items-center justify-between text-xs text-muted"
        role="status"
      >
        <span>{message(active ? "inspectionActive" : "inspectionIdle")}</span>
      </div>
      {active && (
        <BatchDownload
          selected={batchSelected}
          visible={selectable}
          safeMode={safeMode}
          onSafeModeChange={(safe) => {
            setSafeMode(safe);
            setBatchIds((ids) => pruneAssetSelection(assets, ids, safe));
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
          onPreviewBackgroundChange={setPreviewBackground}
        />
      )}
      {assets.length >= MAX_ASSETS && (
        <p className="text-xs text-muted">{message("assetLimit")}</p>
      )}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0">
          {visible.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted">
              {message(active ? "noAssets" : "assetExplorerStatus")}
            </p>
          ) : (
            <ul className="grid auto-rows-max grid-cols-[repeat(auto-fill,minmax(132px,1fr))] items-start gap-2">
              {visible.map((asset) => (
                <li key={asset.id} className="flex min-w-0 items-start gap-1">
                  <input
                    type="checkbox"
                    className="mt-2 accent-[#1186ce]"
                    aria-label={`${message("selectAsset")} ${asset.name}`}
                    checked={batchSelected.some((item) => item.id === asset.id)}
                    disabled={
                      !canReadAsset(asset) &&
                      !session.current?.canDownloadOriginal(asset)
                    }
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setBatchIds((ids) =>
                        checked
                          ? [...new Set([...ids, asset.id])]
                          : ids.filter((id) => id !== asset.id),
                      );
                    }}
                  />
                  <div
                    className={`relative flex min-w-0 flex-1 flex-col gap-1 rounded-md border p-2 ${selected?.id === asset.id ? "border-[#1186ce]" : "border-border hover:bg-accent"}`}
                  >
                    <button
                      type="button"
                      aria-pressed={selected?.id === asset.id}
                      className="flex w-full min-w-0 shrink-0 flex-col gap-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => void select(asset)}
                    >
                      {isMediaCategory(asset.category) && (
                        <MediaThumbnail
                          key={asset.id}
                          asset={asset}
                          source={session.current?.previewSource(asset) ?? null}
                        />
                      )}
                      {asset.category === "font" && (
                        <FontThumbnail asset={asset} read={readThumbnail} />
                      )}
                      {asset.category !== "model" &&
                        asset.category !== "font" &&
                        !isTextureFormat(asset.format) &&
                        !isMediaCategory(asset.category) && (
                          <AssetThumbnail
                            asset={asset}
                            read={readThumbnail}
                            onDimensions={reportDimensions}
                          />
                        )}
                      <span className="flex items-center justify-between gap-1 text-xs text-muted">
                        <Image size={14} aria-hidden="true" />
                        {asset.format.toUpperCase()}
                      </span>
                      <span
                        className="truncate text-xs font-medium"
                        title={asset.name}
                      >
                        {asset.name}
                      </span>
                      <span className="text-xs text-muted">
                        {assetMetadata(asset)}
                      </span>
                      <span className="text-xs text-muted">
                        {asset.sources
                          .map((source) => message(`source_${source}`))
                          .join(" · ")}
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
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="min-w-0 space-y-2 border-t border-border pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
          <h3 className="font-medium">{message("previewTitle")}</h3>
          {!selected ? (
            <p className="py-6 text-sm text-muted">{message("selectAsset")}</p>
          ) : (
            <>
              <AssetDetailHeader
                asset={selected}
                metadata={assetMetadata(selected, dimensions)}
                onClose={() => resetSelection(false)}
              />
              {loading && (
                <p role="status" className="py-6 text-sm text-muted">
                  {message("previewLoading")}
                </p>
              )}
              {selected.mediaStatus && (
                <p className="text-xs text-muted">
                  {message(`media_${selected.mediaStatus}`)}
                </p>
              )}
              {!displayPreview && !canReadAsset(selected) && (
                <p className="text-sm text-muted">
                  {message(
                    selected.status && selected.status !== "ready"
                      ? statusMessageKey(selected.status)
                      : selected.size === null
                        ? "bodyUnavailable"
                        : "assetTooLarge",
                  )}
                </p>
              )}
              {error && !displayPreview && (
                <p role="status" className="text-sm text-muted">
                  {message(error)}
                </p>
              )}
              {displayPreview && selected.category === "video" && (
                <VideoPreview
                  key={displayPreview}
                  src={displayPreview}
                  onDimensions={setDimensions}
                  onError={() => setPreviewFailed(true)}
                />
              )}
              {displayPreview && selected.category === "audio" && (
                <AudioPreview
                  key={displayPreview}
                  src={displayPreview}
                  onError={() => setPreviewFailed(true)}
                />
              )}
              {sprite && <SvgSpritePreview sprite={sprite} />}
              {displayPreview &&
                !sprite &&
                !isMediaCategory(selected.category) &&
                !model &&
                !texture && (
                  <img
                    key={displayPreview}
                    src={displayPreview}
                    referrerPolicy="no-referrer"
                    alt={message("previewTitle")}
                    className="h-80 w-full shrink-0 rounded-sm object-contain asset-preview-background"
                    onLoad={(event) => {
                      const image = event.currentTarget;
                      if (
                        !image.naturalWidth ||
                        !image.naturalHeight ||
                        image.naturalWidth * image.naturalHeight >
                          SVG_BUDGETS.maxDecodedPixels
                      ) {
                        setPreviewFailed(true);
                        return;
                      }
                      setDimensions(
                        `${image.naturalWidth} × ${image.naturalHeight}`,
                      );
                    }}
                    onError={() => setPreviewFailed(true)}
                  />
                )}
              <AssetDetailInfo
                key={selected.id}
                asset={selected}
                binaryDetails={binaryDetails}
                read={readAsset}
                inspectSvg={inspectSvg}
                source={session.current?.sourceDetails(selected) ?? null}
              />
              {import.meta.env.DEV && (
                <AssetDiagnostics
                  asset={selected}
                  preview={
                    previewFailed
                      ? "failed"
                      : dimensions
                        ? "rendered"
                        : displayPreview
                          ? "loading"
                          : "unavailable"
                  }
                  download={originalDownloadStatus || downloadError}
                />
              )}
              {font && (
                <Suspense
                  fallback={<p role="status">{message("previewLoading")}</p>}
                >
                  <LocalFontPreview key={selected.id} {...font} />
                </Suspense>
              )}
              {modelBlob &&
                (selected.format === "glb" || selected.format === "gltf") && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      aria-pressed={showModelViewer}
                      onClick={() => {
                        if (showModelViewer) {
                          setShowModelViewer(false);
                          return;
                        }
                        const original = modelBlob;
                        const active = detailInspection.current;
                        if (
                          selected.format !== "gltf" ||
                          !model?.dependencies.some(
                            (item) => item.sourceKind === "external",
                          ) ||
                          !active ||
                          !session.current?.modelRenderSource
                        ) {
                          setShowModelViewer(true);
                          return;
                        }
                        const current = revision.current;
                        void session.current
                          .modelRenderSource(selected, original, active.signal)
                          .then((resolved) => {
                            if (
                              current !== revision.current ||
                              active.signal.aborted
                            )
                              return;
                            setModelBlob(resolved);
                            setShowModelViewer(true);
                          })
                          .catch(() => {
                            if (
                              current === revision.current &&
                              !active.signal.aborted
                            )
                              setError("modelViewer_dependencies");
                          });
                      }}
                    >
                      {message("modelViewerTitle")}
                    </Button>
                    {showModelViewer && (
                      <Suspense
                        fallback={
                          <p role="status">{message("previewLoading")}</p>
                        }
                      >
                        <InteractiveModel
                          key={selected.id}
                          blob={modelBlob}
                          format={selected.format}
                        />
                      </Suspense>
                    )}
                  </>
                )}
              {model && (
                <ModelDetails
                  details={model}
                  {...(selectedId !== -1
                    ? { onDownloadPackage: () => void downloadModelPackage() }
                    : {})}
                  {...(selectedId !== -1
                    ? {
                        onDownloadEmbeddedTexture: (idx: number) =>
                          void downloadEmbeddedTexture(idx),
                        onPreviewEmbeddedTexture: (idx: number) =>
                          void downloadEmbeddedTexture(idx, true),
                      }
                    : {})}
                />
              )}
              {embeddedPreview && (
                <Suspense
                  fallback={<p role="status">{message("previewLoading")}</p>}
                >
                  <TextureViewer
                    key={embeddedPreview.name}
                    {...embeddedPreview}
                    onClose={() => setEmbeddedPreview(null)}
                  />
                </Suspense>
              )}
              {texture && <TextureDetails texture={texture} />}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted">
                  {sprite
                    ? `SVG · ${sprite.count} ${message("spriteSymbols")}`
                    : dimensions}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={(!preview && !font) || exportRestricted}
                  onClick={() => void download()}
                >
                  <Download size={14} aria-hidden="true" />
                  {message(
                    selected.diagnostic?.stage === "sanitization"
                      ? "downloadSanitizedSvg"
                      : selected.svgReconstructed
                        ? "downloadReconstructedSvg"
                        : "downloadAsset",
                  )}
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
                      onClick={() => void download("png")}
                    >
                      {message("downloadSvgPng")}
                    </Button>
                  )}
              </div>
              {!preview &&
                !loading &&
                session.current?.canDownloadOriginal(selected) && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={originalDownloadBusy}
                    onClick={() => void downloadOriginal()}
                  >
                    {message("popupDownloadOriginal")}
                  </Button>
                )}
              {originalDownloadStatus && (
                <p role="status" className="text-xs text-muted">
                  {message(originalDownloadStatus)}
                </p>
              )}
              {(previewFailed || downloadError) && (
                <p role="status" className="text-xs text-muted">
                  {message(downloadError || "statusRenderingFailed")}
                </p>
              )}
              {selected.svgOriginal && (
                <details className="space-y-1 text-xs text-muted">
                  <summary className="cursor-pointer">
                    {msgLabel("svgOriginalSource")}
                  </summary>
                  <textarea
                    readOnly
                    value={selected.svgOriginal}
                    rows={4}
                    aria-label={message("svgOriginalSource")}
                    className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
                  />
                </details>
              )}
              {svgCode && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="svg-source" className="text-xs font-medium">
                      {message(
                        selected.svgOriginal
                          ? "svgResolvedSource"
                          : "svgSource",
                      )}
                      {selected.svgAnimationReconstructed
                        ? ` · ${message("svgAnimationReconstructedNote")}`
                        : ""}
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void copySvg()}
                    >
                      {svgCopied ? (
                        <Check size={14} aria-hidden="true" />
                      ) : (
                        <Copy size={14} aria-hidden="true" />
                      )}
                      {message(svgCopied ? "copied" : "copyCode")}
                    </Button>
                  </div>
                  <textarea
                    id="svg-source"
                    readOnly
                    value={svgCode}
                    rows={8}
                    className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
                  />
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function msgLabel(key: string) {
  return message(key);
}
