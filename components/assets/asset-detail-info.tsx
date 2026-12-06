import { Check, Copy, ExternalLink, Search } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { BinaryDetails } from "../../lib/assets/binary-inspection";
import {
  type AssetSourceDetails,
  aspectRatio,
  displayAssetSize,
  formatAssetBytes,
  formatMediaDuration,
} from "../../lib/assets/metadata";
import {
  copyAssetImage,
  openLensTab,
  openOriginalTab,
  originalTabBlockReason,
  supportsImageActions,
} from "../../lib/assets/quick-actions";
import { canReadAsset } from "../../lib/assets/resource";
import { isRasterFormat } from "../../lib/assets/signatures";
import type { SvgPipelineResult } from "../../lib/assets/svg/types";
import { isTextureFormat } from "../../lib/assets/texture";
import { httpUrl } from "../../lib/runtime/http-url";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";

const TextureViewer = lazy(() => import("./texture-viewer"));

const msg = (key: string) => chrome.i18n.getMessage(key);

export function AssetDetailInfo({
  asset,
  source,
  binaryDetails,
  read,
  inspectSvg,
  showTextureInspector = true,
}: {
  asset: Asset;
  source: AssetSourceDetails | null;
  binaryDetails?: BinaryDetails | null;
  showTextureInspector?: boolean;
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
}) {
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyOperation = useRef<AbortController | null>(null);
  useEffect(() => () => copyOperation.current?.abort(), []);
  const [error, setError] = useState(false);
  const [texture, setTexture] = useState<Blob | null>(null);
  const textureRead = useRef<AbortController | null>(null);
  const [textureLoading, setTextureLoading] = useState(false);
  useEffect(() => () => textureRead.current?.abort(), []);
  const url = httpUrl(source?.url);
  const blockedReason = originalTabBlockReason(asset, url?.href);
  const size = displayAssetSize(asset);
  const ratio = asset.dimensions
    ? aspectRatio(asset.dimensions.width, asset.dimensions.height)
    : null;
  const rows = [
    {
      label: asset.size === null ? "detailObservedSize" : "detailFileSize",
      value: size === null ? "—" : `${formatAssetBytes(size)} · ${size} B`,
    },
    { label: "detailMime", value: source?.mime },
    { label: "detailDetectedFormat", value: binaryDetails?.detected },
    { label: "imageBitDepth", value: binaryDetails?.bitDepth },
    {
      label: "imageAlpha",
      value:
        binaryDetails?.alpha === undefined
          ? null
          : msg(binaryDetails.alpha ? "imagePresent" : "imageAbsent"),
    },
    {
      label: "imageAnimation",
      value:
        binaryDetails?.animated === undefined
          ? null
          : msg(binaryDetails.animated ? "imagePresent" : "imageAbsent"),
    },
    { label: "imageFrameCount", value: binaryDetails?.frames },
    { label: "imageColorSpace", value: binaryDetails?.srgb ? "sRGB" : null },
    {
      label: "imageDecodedEstimate",
      value: binaryDetails?.rgba8Bytes
        ? formatAssetBytes(binaryDetails.rgba8Bytes)
        : null,
    },
    { label: "detailContainer", value: binaryDetails?.container },
    {
      label: "mediaStructureLabel",
      value: binaryDetails?.structure
        ? msg(
            binaryDetails.structure.status === "valid"
              ? "mediaStructureComplete"
              : "mediaStructureUnavailable",
          )
        : null,
    },
    { label: "detailVideoCodec", value: binaryDetails?.videoCodec },
    { label: "detailAudioCodec", value: binaryDetails?.audioCodec },
    {
      label: "detailBitrate",
      value: binaryDetails?.bitrate ? `${binaryDetails.bitrate} bps` : null,
    },
    {
      label: "detailFrameRate",
      value: binaryDetails?.frameRate ? `${binaryDetails.frameRate} FPS` : null,
    },
    {
      label: "detailSampleRate",
      value: binaryDetails?.sampleRate
        ? `${binaryDetails.sampleRate} Hz`
        : null,
    },
    { label: "detailChannels", value: binaryDetails?.channels },
    { label: "detailHttpStatus", value: source?.httpStatus?.toString() },
    { label: "detailAspectRatio", value: ratio },
    {
      label: "detailDuration",
      value: asset.duration ? formatMediaDuration(asset.duration) : null,
    },
    {
      label: "detailSource",
      value: asset.sources.map((item) => msg(`source_${item}`)).join(" · "),
    },
  ].filter((row) => row.value);

  async function copyImage() {
    if (copyOperation.current || !canReadAsset(asset)) return;
    const controller = new AbortController();
    copyOperation.current = controller;
    setCopying(true);
    setCopied(false);
    try {
      await copyAssetImage(asset, read, inspectSvg, controller.signal);
      if (!controller.signal.aborted) {
        setCopied(true);
        setError(false);
      }
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      copyOperation.current = null;
      if (!controller.signal.aborted) setCopying(false);
    }
  }

  async function openTexture() {
    if (textureRead.current) return;
    const controller = new AbortController();
    textureRead.current = controller;
    setTextureLoading(true);
    try {
      const blob = await read(asset);
      if (!controller.signal.aborted) setTexture(blob);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      textureRead.current = null;
      if (!controller.signal.aborted) setTextureLoading(false);
    }
  }

  function openSource() {
    void openOriginalTab(asset, url?.href).catch(() => setError(true));
  }

  function searchImage() {
    void openLensTab(url?.href ?? null).catch(() => setError(true));
  }

  return (
    <div className="shrink-0 space-y-2 rounded-md border border-border p-2">
      <div className="flex items-center justify-between gap-1">
        <span className="text-xs font-medium">{msg("detailSourceUrl")}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          {supportsImageActions(asset) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              disabled={copying || !canReadAsset(asset)}
              title={msg("quickCopyImage")}
              aria-label={msg("quickCopyImage")}
              onClick={() => void copyImage()}
            >
              {copied ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
            </Button>
          )}
          {url && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              disabled={Boolean(blockedReason)}
              tooltip={
                blockedReason ? msg("detailBlocked") : msg("detailOpenSource")
              }
              dangerTooltip={Boolean(blockedReason)}
              aria-label={
                blockedReason
                  ? msg("detailOpenBlocked")
                  : msg("detailOpenSource")
              }
              onClick={openSource}
            >
              <ExternalLink size={13} aria-hidden="true" />
            </Button>
          )}
          {["image", "animation", "vector"].includes(asset.category) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              title={msg("detailGoogleImages")}
              aria-label={msg("detailGoogleImages")}
              onClick={searchImage}
            >
              <Search size={13} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      <p className="select-all break-all font-mono text-[11px] text-muted">
        {url?.href ?? msg("detailNoSourceUrl")}
      </p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
        {rows.map(({ label, value }) => (
          <div key={label} className="contents">
            <dt className="text-muted">{msg(label)}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
      {asset.semantic &&
        (asset.semantic.isTexture ||
          asset.semantic.roles.some((role) => role !== "image")) && (
          <div className="space-y-1 border-t border-border pt-2 text-[11px]">
            <h4 className="font-medium">{msg("semanticHeading")}</h4>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              {asset.semantic.textureMapType && (
                <div className="contents">
                  <dt className="text-muted">{msg("semanticMapType")}</dt>
                  <dd>
                    {msg(`textureMap_${asset.semantic.textureMapType}`) ||
                      asset.semantic.textureMapType}
                  </dd>
                </div>
              )}
              <div className="contents">
                <dt className="text-muted">{msg("semanticRoles")}</dt>
                <dd>
                  {asset.semantic.roles
                    .map((role) => msg(`semanticRole_${role}`) || role)
                    .join(" · ")}
                </dd>
              </div>
              <div className="contents">
                <dt className="text-muted">{msg("semanticConfidence")}</dt>
                <dd>
                  {msg(`semanticConfidence_${asset.semantic.confidence}`) ||
                    asset.semantic.confidence}
                  {asset.semantic.isPreviewVariant
                    ? ` · ${msg("semanticPreviewVariant")}`
                    : ""}
                </dd>
              </div>
            </dl>
          </div>
        )}
      {!!asset.textureUsage?.length && (
        <div className="space-y-1 border-t border-border pt-2 text-[11px]">
          <h4 className="font-medium">{msg("textureUsageHeading")}</h4>
          {asset.embeddedTexture && (
            <p className="text-muted">{msg("textureEmbeddedSource")}</p>
          )}
          <ul className="max-h-40 space-y-1 overflow-y-auto">
            {asset.textureUsage.map((usage) => (
              <li
                key={`${usage.modelAssetId}:${usage.imageIndex}:${usage.materialIndex}:${usage.role}`}
                className="break-words"
              >
                <span className="font-medium">{usage.role}</span>
                {" · "}
                {usage.modelName}
                {" · "}
                {usage.materialName || `#${usage.materialIndex + 1}`}
                <p className="text-muted">
                  {msg("textureExpectedColorSpace")}:{" "}
                  {usage.expectedColorSpace === "srgb" ? "sRGB" : "Linear"}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
      {showTextureInspector &&
        (texture ? (
          <Suspense fallback={<p role="status">{msg("previewLoading")}</p>}>
            <TextureViewer
              blob={texture}
              name={asset.name}
              textureUsage={asset.textureUsage}
              semantic={asset.semantic}
              onClose={() => setTexture(null)}
            />
          </Suspense>
        ) : (
          (isRasterFormat(asset.format) || isTextureFormat(asset.format)) &&
          canReadAsset(asset) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={textureLoading}
              onClick={() => void openTexture()}
            >
              {msg("textureViewerTitle")}
            </Button>
          )
        ))}
      {error && (
        <p role="status" className="text-xs text-muted">
          {msg("detailActionFailed")}
        </p>
      )}
    </div>
  );
}
