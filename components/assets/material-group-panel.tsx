import { Download, Eye, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { exportName } from "../../lib/assets/export";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import type { PopupSession } from "../../lib/assets/popup";
import type { PreviewBackground } from "../../lib/assets/preview-background";
import { canReadAsset, sanitizeLeafFilename } from "../../lib/assets/resource";
import type {
  createPbrMaterialPreview,
  MaterialGeometry,
  PbrMaterialMaps,
} from "../../lib/rendering/material-preview";
import type { QuickOperationRequest } from "../../lib/runtime/quick-operation";
import type { Asset } from "../../types/asset";
import type { MaterialGroup, TextureMapType } from "../../types/semantic";
import { Button } from "../ui/button";
import { DetailHeader } from "./asset-detail-header";
import { BatchDownload } from "./batch-download";

const msg = (key: string, values?: string[]) =>
  chrome.i18n.getMessage(key, values);

function mapTypeLabel(type: TextureMapType): string {
  return msg(`textureMap_${type}`) || type;
}

function mapTypeToPbrSlot(type: TextureMapType): keyof PbrMaterialMaps | null {
  switch (type) {
    case "base_color":
    case "diffuse":
      return "baseColor";
    case "normal":
      return "normal";
    case "roughness":
      return "roughness";
    case "metalness":
      return "metalness";
    case "ambient_occlusion":
      return "ambientOcclusion";
    case "displacement":
    case "height":
      return "displacement";
    case "emissive":
      return "emissive";
    case "opacity":
      return "opacity";
    case "orm":
    case "packed":
      return "orm";
    case "bump":
      return "bump";
    default:
      return null;
  }
}

export function MaterialGroupCard({
  group,
  open,
}: {
  group: MaterialGroup;
  open: () => void;
}) {
  const uniqueMapTypes = [...new Set(group.maps.map((m) => m.mapType))];
  const hasPreviewVariant = group.maps.some((m) => m.isPreviewVariant);
  return (
    <li className="flex min-w-0 flex-col rounded-md border border-border p-1.5 hover:bg-accent">
      <button
        type="button"
        onClick={open}
        className="flex min-w-0 flex-col gap-1 rounded-sm text-left text-xs focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex h-16 w-full flex-wrap content-center justify-center gap-1 overflow-hidden rounded bg-accent/50 p-1.5">
          {uniqueMapTypes.slice(0, 5).map((type) => (
            <span
              key={type}
              className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium"
            >
              {mapTypeLabel(type)}
            </span>
          ))}
        </div>
        <span className="w-full truncate font-medium" title={group.name}>
          {group.name}
        </span>
        <span className="text-[11px] text-muted">
          {msg("materialMapCount", [String(group.maps.length)])}
          {" · "}
          {msg(`semanticConfidence_${group.confidence}`) || group.confidence}
          {hasPreviewVariant ? ` · ${msg("semanticPreviewVariant")}` : ""}
        </span>
      </button>
    </li>
  );
}

const GEOMETRIES: readonly MaterialGeometry[] = ["sphere", "cube", "plane"];
const noop = () => {};
const NO_HANDED_OFF: ReadonlySet<number> = new Set();

export function MaterialGroupPanel({
  group,
  assets,
  session,
  safeMode,
  background,
  close,
  onInspectAsset,
  route,
  filePreferred,
  onHandedOff,
  beforeRender,
}: {
  group: MaterialGroup;
  assets: readonly Asset[];
  session: PopupSession;
  safeMode: boolean;
  background: PreviewBackground;
  close: () => void;
  onInspectAsset: (assetId: number) => void;
  route: (
    request: QuickOperationRequest,
    proceed: () => void,
    contextFailure?: boolean,
  ) => boolean;
  filePreferred: boolean;
  onHandedOff: (ids: number[]) => void;
  beforeRender?: () => Promise<void>;
}) {
  const host = useRef<HTMLElement>(null);
  const viewer = useRef<ReturnType<typeof createPbrMaterialPreview> | null>(
    null,
  );
  const [geometry, setGeometry] = useState<MaterialGeometry>("sphere");
  const currentGeometry = useRef(geometry);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [downloadingId, setDownloadingId] = useState<number | null>(null);
  const downloadOp = useRef<AbortController | null>(null);

  const assetById = useMemo(
    () => new Map(assets.map((asset) => [asset.id, asset])),
    [assets],
  );

  const mapEntries = useMemo(
    () =>
      group.maps.flatMap((entry) => {
        const asset = assetById.get(entry.assetId);
        return asset ? [{ entry, asset }] : [];
      }),
    [group.maps, assetById],
  );

  const groupAssets = useMemo(
    () => mapEntries.map(({ asset }) => asset),
    [mapEntries],
  );
  const [selectedIds, setSelectedIds] = useState<number[]>(() =>
    groupAssets.map((a) => a.id),
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedAssets = useMemo(
    () => groupAssets.filter((asset) => selectedIdSet.has(asset.id)),
    [groupAssets, selectedIdSet],
  );
  const prevGroupId = useRef(group.id);
  useEffect(() => {
    if (prevGroupId.current !== group.id) {
      prevGroupId.current = group.id;
      setSelectedIds(groupAssets.map((a) => a.id));
      setPreviewOpen(false);
      setPreviewStatus("idle");
    }
  }, [group.id, groupAssets]);

  useEffect(
    () => () => {
      downloadOp.current?.abort();
      downloadOp.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!previewOpen || !group.previewEligible) return;
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    setPreviewStatus("loading");
    void (async () => {
      try {
        await beforeRender?.();
        controller.signal.throwIfAborted();
        const [{ createPbrMaterialPreview: mountPbr }, { texturePixels }] =
          await Promise.all([
            import("../../lib/rendering/material-preview"),
            import("../../lib/rendering/texture-view"),
          ]);
        controller.signal.throwIfAborted();
        const maps: PbrMaterialMaps = {};
        let loaded = 0;
        for (const { entry, asset } of mapEntries) {
          if (loaded >= 8) break;
          const slot = mapTypeToPbrSlot(entry.mapType);
          if (!slot || maps[slot] || !canReadAsset(asset)) continue;
          try {
            const blob = await session.read(asset);
            controller.signal.throwIfAborted();
            if (
              !["image/png", "image/jpeg", "image/webp", "image/ktx2"].includes(
                blob.type,
              )
            )
              continue;
            const decoded = await texturePixels(blob, 0, controller.signal);
            if (decoded.encoding !== "hdr") {
              maps[slot] = decoded;
              loaded += 1;
            }
          } catch {
            // Graceful fallback when individual maps are unavailable.
          }
        }
        controller.signal.throwIfAborted();
        if (loaded === 0) {
          setPreviewStatus("error");
          return;
        }
        viewer.current = mountPbr(
          element,
          maps,
          controller.signal,
          () => {
            viewer.current = null;
            setPreviewStatus("error");
          },
          currentGeometry.current,
        );
        setPreviewStatus("ready");
      } catch {
        if (!controller.signal.aborted) setPreviewStatus("error");
      }
    })();
    return () => {
      controller.abort();
      viewer.current?.dispose();
      viewer.current = null;
    };
  }, [previewOpen, group.previewEligible, mapEntries, session, beforeRender]);

  function changeGeometry(next: MaterialGeometry) {
    currentGeometry.current = next;
    setGeometry(next);
    if (!viewer.current) return;
    try {
      viewer.current.setGeometry(next);
    } catch {
      viewer.current.dispose();
      viewer.current = null;
      setPreviewStatus("error");
    }
  }

  async function downloadSingle(asset: Asset) {
    if (downloadingId !== null || !canReadAsset(asset)) return;
    const controller = new AbortController();
    downloadOp.current = controller;
    setDownloadingId(asset.id);
    try {
      const blob = await session.read(asset);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename: exportName(asset, blob),
          conflictAction: "uniquify",
        });
        await waitForDownloadCompletion(id, controller.signal);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      // Ignore user cancellation or transient failure.
    } finally {
      if (downloadOp.current === controller) {
        downloadOp.current = null;
        setDownloadingId(null);
      }
    }
  }

  const archiveFilename = `${sanitizeLeafFilename(group.name.replace(/ +/g, "-")).slice(0, 80)}-material.zip`;
  const hasPreviewVariant = group.maps.some((m) => m.isPreviewVariant);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
      <DetailHeader
        name={group.name}
        metadata={`${msg("materialMapCount", [String(group.maps.length)])} · ${msg(`semanticConfidence_${group.confidence}`) || group.confidence}`}
        onClose={close}
      />

      {hasPreviewVariant && (
        <p className="rounded border border-border bg-accent/40 p-2 text-[11px] text-muted">
          {msg("materialPreviewVariantNote")}
        </p>
      )}

      {group.previewEligible ? (
        <div className="space-y-2 rounded-md border border-border p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">
              {msg("materialPreviewTitle")}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => setPreviewOpen((open) => !open)}
            >
              {previewOpen
                ? msg("cancelBatch")
                : msg("materialGeneratePreview")}
            </Button>
          </div>
          {previewOpen && (
            <div className="space-y-2">
              <div className="relative mx-auto aspect-square w-full max-w-64 overflow-hidden rounded asset-preview-background">
                <section
                  ref={host}
                  className="absolute inset-0"
                  aria-label={msg("materialPreviewTitle")}
                  data-material-preview=""
                />
                {previewStatus !== "ready" && (
                  <p
                    role="status"
                    className="absolute inset-x-2 top-2 rounded bg-background p-2 text-xs"
                  >
                    {msg(
                      previewStatus === "error"
                        ? "materialPreviewUnavailable"
                        : "previewLoading",
                    )}
                  </p>
                )}
              </div>
              <label className="flex items-center gap-2 text-xs">
                {msg("materialPreviewGeometry")}
                <select
                  value={geometry}
                  disabled={previewStatus !== "ready"}
                  className="min-w-0 flex-1 rounded border border-border bg-background p-1"
                  onChange={(event) =>
                    changeGeometry(
                      event.currentTarget.value as MaterialGeometry,
                    )
                  }
                >
                  {GEOMETRIES.map((item) => (
                    <option key={item} value={item}>
                      {msg(`materialGeometry_${item}`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </div>
      ) : (
        <p className="rounded border border-border p-2 text-[11px] text-muted">
          {msg("materialPreviewIncomplete")}
        </p>
      )}

      <div className="space-y-1.5 rounded-md border border-border p-2">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-medium">{msg("materialMapsHeading")}</span>
          <span className="text-[11px] text-muted">{mapEntries.length}</span>
        </div>
        <ul className="space-y-1">
          {mapEntries.map(({ entry, asset }) => (
            <li
              key={asset.id}
              className="flex items-center gap-1.5 rounded border border-border/60 px-2 py-1 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-accent px-1 py-0.5 text-[10px] font-medium">
                    {mapTypeLabel(entry.mapType)}
                  </span>
                  <span className="truncate font-medium" title={asset.name}>
                    {asset.name}
                  </span>
                </div>
                <div className="text-[10px] text-muted">
                  {asset.format.toUpperCase()}
                  {asset.dimensions
                    ? ` · ${asset.dimensions.width} × ${asset.dimensions.height}`
                    : ""}
                  {entry.resolutionVariant
                    ? ` · ${entry.resolutionVariant}`
                    : ""}
                  {entry.isPreviewVariant
                    ? ` · ${msg("semanticPreviewVariant")}`
                    : ""}
                </div>
              </div>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 shrink-0"
                title={msg("materialInspectMap")}
                aria-label={msg("materialInspectMap")}
                onClick={() => onInspectAsset(asset.id)}
              >
                <Eye size={13} aria-hidden="true" />
              </Button>
              {canReadAsset(asset) && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-6 shrink-0"
                  disabled={downloadingId !== null}
                  title={msg("download")}
                  aria-label={msg("download")}
                  onClick={() => void downloadSingle(asset)}
                >
                  {downloadingId === asset.id ? (
                    <LoaderCircle
                      size={13}
                      className="animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Download size={13} aria-hidden="true" />
                  )}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </div>

      {group.variants && group.variants.length > 1 && (
        <div className="space-y-1 rounded-md border border-border p-2 text-[11px]">
          <span className="font-medium">{msg("materialVariantsHeading")}</span>
          <div className="flex flex-wrap gap-1">
            {group.variants.map((variant) => (
              <span
                key={variant.label}
                className="rounded border border-border px-1.5 py-0.5 text-[10px]"
              >
                {variant.label} ({variant.assetIds.length})
              </span>
            ))}
          </div>
        </div>
      )}

      {groupAssets.length > 0 && (
        <BatchDownload
          selected={selectedAssets}
          visible={groupAssets}
          onSelect={setSelectedIds}
          read={(asset) => session.read(asset)}
          inspectSvg={(asset) => session.inspectSvg(asset)}
          safeMode={safeMode}
          onSafeModeChange={noop}
          handedOff={NO_HANDED_OFF}
          sequenceArchive={archiveFilename}
          filePreferred={filePreferred}
          onRoute={route}
          onHandedOff={onHandedOff}
          previewBackground={background}
          onPreviewBackgroundChange={noop}
        />
      )}
    </div>
  );
}
