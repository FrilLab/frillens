import {
  Check,
  Copy,
  Download,
  RefreshCw,
  ScanLine,
  Search,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { exportName, saveBlobUrl } from "../../lib/assets/export";
import {
  createPopupSession,
  type PopupInspectionState,
  type PopupSession,
} from "../../lib/assets/popup";
import { canReadAsset } from "../../lib/assets/resource";
import { MAX_BATCH_FILES } from "../../lib/assets/zip";
import type { Asset, AssetCategory } from "../../types/asset";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { AssetThumbnail } from "./asset-thumbnail";
import { BatchDownload } from "./batch-download";

type QuickFilter = "all" | Exclude<AssetCategory, "model">;

const filters: { key: QuickFilter; label: string }[] = [
  { key: "all", label: "filterAll" },
  { key: "image", label: "filterImage" },
  { key: "animation", label: "filterGif" },
  { key: "vector", label: "filterSvg" },
];

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

function sizeLabel(size: number | null) {
  if (size === null) return msg("sizeUnknown");
  return new Intl.NumberFormat(chrome.i18n.getUILanguage(), {
    style: "unit",
    unit: "kilobyte",
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(size / 1024);
}

export function QuickPopup() {
  const [state, setState] = useState<PopupInspectionState>({
    assets: [],
    host: "",
    supported: true,
    scanned: false,
    error: null,
  });
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<QuickFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selected = state.assets.find((asset) => asset.id === selectedId);
  const [batchIds, setBatchIds] = useState<number[]>([]);
  const [preview, setPreview] = useState<string | null>(null);
  const [svgCode, setSvgCode] = useState("");
  const [svgCopied, setSvgCopied] = useState(false);
  const [downloadName, setDownloadName] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(false);

  const session = useRef<PopupSession | null>(null);
  const previewUrl = useRef<string | null>(null);
  const revision = useRef(0);

  function resetPreview() {
    revision.current += 1;
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(null);
    setPreview(null);
    setSvgCode("");
    setSvgCopied(false);
    setDownloadName("");
    setDimensions("");
    setPreviewLoading(false);
    setPreviewError(false);
  }

  useEffect(() => {
    const instance = createPopupSession((next) => {
      setState(next);
      if (!next.scanned) {
        revision.current += 1;
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        previewUrl.current = null;
        setSelectedId(null);
        setBatchIds([]);
        setPreview(null);
        setSvgCode("");
        setSvgCopied(false);
        setDownloadName("");
        setDimensions("");
        setPreviewLoading(false);
        setPreviewError(false);
      }
    });
    session.current = instance;
    void instance.getTabHost().catch(() => {});
    return () => {
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = null;
      instance.dispose();
      session.current = null;
    };
  }, []);

  const readAsset = useCallback(
    (asset: Asset) =>
      session.current?.read(asset) ?? Promise.reject(new Error("unavailable")),
    [],
  );

  async function runInspect(includeExternal = false) {
    if (!session.current || busy) return;
    resetPreview();
    setBatchIds([]);
    setBusy(true);
    try {
      await session.current.inspect(includeExternal);
    } finally {
      setBusy(false);
    }
  }

  function clearAll() {
    resetPreview();
    setBatchIds([]);
    session.current?.clear();
  }

  async function selectAsset(asset: Asset) {
    const current = ++revision.current;
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    previewUrl.current = null;
    setSelectedId(asset.id);
    setPreview(null);
    setSvgCode("");
    setSvgCopied(false);
    setDimensions("");
    setPreviewError(false);
    setPreviewLoading(false);
    if (!canReadAsset(asset) || !session.current) return;

    setPreviewLoading(true);
    try {
      const blob = await session.current.read(asset);
      const code = blob.type === "image/svg+xml" ? await blob.text() : "";
      if (current !== revision.current) return;
      setSvgCode(code);
      setDownloadName(exportName(asset, blob));
      const url = URL.createObjectURL(blob);
      previewUrl.current = url;
      setPreview(url);
    } catch {
      if (current === revision.current) setPreviewError(true);
    } finally {
      if (current === revision.current) setPreviewLoading(false);
    }
  }

  async function copySvg() {
    if (!svgCode) return;
    try {
      await navigator.clipboard.writeText(svgCode);
      setSvgCopied(true);
      setTimeout(() => setSvgCopied(false), 1500);
    } catch {}
  }

  const visible = state.assets.filter(
    (asset) =>
      (filter === "all" || asset.category === filter) &&
      `${asset.name} ${asset.format}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );

  return (
    <main className="w-[400px] max-h-[580px] overflow-y-auto space-y-2.5 p-3">
      <header className="flex items-center justify-between gap-2 border-b border-border pb-2">
        <div className="min-w-0">
          <h1 className="text-sm font-semibold leading-tight">
            <span className="text-[#1186ce]">Fril</span>Lens
          </h1>
          <p className="truncate text-[11px] text-muted">
            {state.host || msg("popupQuickSubtitle")}
          </p>
        </div>
        <div className="flex items-center gap-1">
          {state.scanned && state.assets.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={msg("clearSelection")}
              onClick={clearAll}
            >
              <Trash2 size={13} aria-hidden="true" />
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={busy || !state.supported}
            onClick={() => void runInspect()}
          >
            {state.scanned ? (
              <RefreshCw size={13} aria-hidden="true" />
            ) : (
              <ScanLine size={13} aria-hidden="true" />
            )}
            {msg(state.scanned ? "popupRefresh" : "popupInspectTab")}
          </Button>
        </div>
      </header>

      {!state.supported && (
        <p className="py-4 text-xs text-muted">{msg("popupUnsupportedPage")}</p>
      )}

      {state.supported && !state.scanned && (
        <div className="space-y-1.5 py-2">
          <p className="text-xs text-muted">{msg("popupQuickHint")}</p>
        </div>
      )}

      {state.error && (
        <p role="status" className="text-xs text-muted">
          {msg(state.error)}
        </p>
      )}

      {state.supported && state.scanned && !state.error && (
        <>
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
                onChange={(event) => setQuery(event.target.value)}
                aria-label={msg("searchAssets")}
                placeholder={msg("searchAssets")}
              />
            </div>
            <span className="shrink-0 text-[11px] text-muted">
              {msg("assetCount", String(visible.length))}
            </span>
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
                onClick={() => setFilter(item.key)}
              >
                {msg(item.label)}
              </Button>
            ))}
          </div>

          {state.assets.some(
            (asset) => !canReadAsset(asset) && !asset.sources.includes("blob"),
          ) && (
            <div className="space-y-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void runInspect(true)}
              >
                {msg("popupExternalOptIn")}
              </Button>
              <p className="text-[11px] text-muted">
                {msg("popupExternalExplanation")}
              </p>
            </div>
          )}
          {state.assets.length > 0 && (
            <BatchDownload
              selected={state.assets.filter((asset) =>
                batchIds.includes(asset.id),
              )}
              visible={visible.filter(canReadAsset)}
              onSelect={setBatchIds}
              read={readAsset}
            />
          )}

          {visible.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted">
              {msg("noAssets")}
            </p>
          ) : (
            <ul className="grid max-h-72 grid-cols-2 gap-2 overflow-y-auto pr-0.5">
              {visible.map((asset) => {
                const readable = canReadAsset(asset);
                return (
                  <li key={asset.id} className="relative min-w-0">
                    <input
                      type="checkbox"
                      className="absolute top-2 left-2 z-10 accent-[#1186ce]"
                      aria-label={`${msg("selectAsset")} ${asset.name}`}
                      checked={batchIds.includes(asset.id)}
                      disabled={
                        !readable ||
                        (batchIds.length >= MAX_BATCH_FILES &&
                          !batchIds.includes(asset.id))
                      }
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setBatchIds((ids) =>
                          checked
                            ? [...ids, asset.id].slice(0, MAX_BATCH_FILES)
                            : ids.filter((id) => id !== asset.id),
                        );
                      }}
                    />
                    <button
                      type="button"
                      aria-pressed={selected?.id === asset.id}
                      onClick={() => void selectAsset(asset)}
                      className={`flex w-full min-w-0 flex-col gap-1 rounded-md border p-1.5 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        selected?.id === asset.id
                          ? "border-[#1186ce] bg-accent"
                          : "border-border hover:bg-accent"
                      }`}
                    >
                      <AssetThumbnail asset={asset} read={readAsset} />
                      <span
                        className="w-full truncate font-medium"
                        title={asset.name}
                      >
                        {asset.name}
                      </span>
                      <span className="w-full truncate text-[11px] text-muted">
                        {asset.format === "unknown"
                          ? msg("popupTypePending")
                          : asset.format.toUpperCase()}
                        {asset.formatConfidence === "inferred" ? " ?" : ""}
                        {asset.dimensions
                          ? ` · ${asset.dimensions.width}×${asset.dimensions.height}`
                          : ""}
                        {asset.size !== null
                          ? ` · ${sizeLabel(asset.size)}`
                          : ""}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {selected && (
            <div className="space-y-2 border-t border-border pt-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-medium" title={selected.name}>
                  {selected.name}
                </span>
                <span className="shrink-0 text-[11px] text-muted">
                  {selected.size !== null ? sizeLabel(selected.size) : ""}
                  {dimensions
                    ? `${selected.size !== null ? " · " : ""}${dimensions}`
                    : ""}
                </span>
              </div>

              {!canReadAsset(selected) && (
                <p className="text-xs text-muted">
                  {msg("popupCrossOriginUnavailable")}
                </p>
              )}

              {previewLoading && (
                <p role="status" className="text-xs text-muted">
                  {msg("previewLoading")}
                </p>
              )}

              {previewError && (
                <p role="status" className="text-xs text-muted">
                  {msg("previewUnavailable")}
                </p>
              )}

              {preview && !previewError && (
                <img
                  src={preview}
                  alt={msg("previewTitle")}
                  className="max-h-36 w-full rounded-sm bg-accent object-contain"
                  onLoad={(event) => {
                    const img = event.currentTarget;
                    if (img.naturalWidth * img.naturalHeight > 40_000_000) {
                      setPreviewError(true);
                      return;
                    }
                    setDimensions(`${img.naturalWidth} × ${img.naturalHeight}`);
                  }}
                  onError={() => setPreviewError(true)}
                />
              )}

              {svgCode && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-muted">
                      {msg("svgSource")}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-xs"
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
                    rows={4}
                    aria-label={msg("svgSource")}
                    className="w-full rounded-md border border-input bg-background p-1.5 font-mono text-[11px]"
                  />
                </div>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted">
                  {selected.sources
                    .map((source) => msg(`source_${source}`))
                    .join(" · ")}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!preview || previewError || !dimensions}
                  onClick={() => {
                    if (preview) {
                      saveBlobUrl(preview, downloadName || selected.name);
                    }
                  }}
                >
                  <Download size={13} aria-hidden="true" />
                  {msg("downloadAsset")}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      <details className="border-t border-border pt-2 text-[11px] text-muted">
        <summary className="cursor-pointer">{msg("popupHelp")}</summary>
        <p className="mt-1">{msg("popupDevtoolsHint")}</p>
        <p className="mt-1">{msg("popupExternalExplanation")}</p>
      </details>
    </main>
  );
}
