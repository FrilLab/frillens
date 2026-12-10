import { Download } from "lucide-react";
import type {
  ComponentProps,
  Dispatch,
  RefObject,
  SetStateAction,
} from "react";
import { useCallback } from "react";
import { isAdvancedAsset } from "../../lib/assets/advanced-format";
import type { AssetFilter } from "../../lib/assets/asset-filter";
import type { FontFamilyCard } from "../../lib/assets/font-family";
import { assetDisplayName } from "../../lib/assets/font-name";
import { assetMetadata, selectedAssetBytes } from "../../lib/assets/metadata";
import type { PopupSession } from "../../lib/assets/popup";
import type { ThumbnailStore } from "../../lib/assets/thumbnail-queue";
import type { OperationClient } from "../../lib/runtime/operation-client";
import type {
  QuickDocumentScope,
  QuickSurface,
} from "../../lib/runtime/quick-operation";
import type { Asset } from "../../types/asset";
import type { ImageSequence } from "../../types/image-sequence";
import type { MaterialGroup } from "../../types/semantic";
import { Button } from "../ui/button";
import {
  AdvancedThumbnail,
  type AdvancedThumbnailRead,
} from "./advanced-thumbnail";
import { AssetCardActions } from "./asset-card-actions";
import { QuickAssetThumbnail } from "./asset-thumbnail";
import { AssetTrustLabel } from "./asset-trust";
import { MaterialGroupCard } from "./material-group-panel";
import { SequenceCard } from "./sequence-panel";
import { VirtualAssetGrid } from "./virtual-asset-grid";

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

export function fontCount(count: number) {
  return count === 1
    ? msg("fontSingleFile")
    : msg("fontFileCount", String(count));
}

type ThumbnailProps = ComponentProps<typeof QuickAssetThumbnail>;
type CardActionProps = ComponentProps<typeof AssetCardActions>;

export function QuickAssetGrid({
  activeFilter,
  sessionRef,
  scope,
  expanded,
  enabled,
  surface,
  tabId,
  materialGroupOpen,
  sequenceOpen,
  visibleMaterials,
  visibleSequences,
  visibleCards,
  selectedId,
  batchActive,
  batchIds,
  selectableIds,
  thumbnails,
  sequenceQueue,
  quickActionLock,
  operationClient,
  readAsset,
  inspectSvg,
  reportDimensions,
  setBatchIds,
  openAsset,
  openMaterial,
  openSequence,
  downloadFontFamily,
  onDownloaded,
}: {
  activeFilter: AssetFilter;
  sessionRef: RefObject<PopupSession | null>;
  scope: QuickDocumentScope | null | undefined;
  expanded: boolean;
  enabled: boolean;
  surface: QuickSurface;
  tabId: number | undefined;
  materialGroupOpen: boolean;
  sequenceOpen: boolean;
  visibleMaterials: MaterialGroup[];
  visibleSequences: ImageSequence[];
  visibleCards: FontFamilyCard[];
  selectedId: number | undefined;
  batchActive: boolean;
  batchIds: number[];
  selectableIds: ReadonlySet<number>;
  thumbnails: ThumbnailStore;
  sequenceQueue: ComponentProps<typeof SequenceCard>["queue"];
  quickActionLock: CardActionProps["lock"];
  operationClient: OperationClient;
  readAsset: CardActionProps["read"];
  inspectSvg: CardActionProps["inspectSvg"];
  reportDimensions: ThumbnailProps["onDimensions"];
  setBatchIds: Dispatch<SetStateAction<number[]>>;
  openAsset: (asset: Asset) => void;
  openMaterial: (id: string) => void;
  openSequence: (id: string) => void;
  downloadFontFamily: (asset: Asset, memberIds: number[]) => void;
  onDownloaded: CardActionProps["onDownloaded"];
}) {
  const readThumbnail = useCallback(
    (asset: Asset) =>
      sessionRef.current?.readThumbnail(asset) ??
      Promise.reject(new Error("unavailable")),
    [sessionRef],
  );
  const readIsolatedPreview = useCallback(
    (asset: Asset, signal: AbortSignal) =>
      sessionRef.current?.readIsolatedPreview?.(asset, signal) ??
      Promise.reject(new Error("unavailable")),
    [sessionRef],
  );
  const verifyPreview = useCallback(
    (asset: Asset) =>
      sessionRef.current?.verifyPreview(asset) ?? Promise.resolve(undefined),
    [sessionRef],
  );
  const reportDecodedFrame = useCallback(
    (asset: Asset, blob: Blob, width: number, height: number) =>
      sessionRef.current?.reportDecodedFrame(asset, blob, width, height) ??
      Promise.resolve(),
    [sessionRef],
  );
  const renderThumbnail = useCallback<AdvancedThumbnailRead>(
    (asset, signal, render) =>
      sessionRef.current?.renderThumbnail(asset, signal, render) ??
      Promise.reject(new Error("unavailable")),
    [sessionRef],
  );
  const instance = sessionRef.current;
  return activeFilter === "materials" &&
    instance &&
    visibleMaterials.length > 0 ? (
    <VirtualAssetGrid
      items={materialGroupOpen ? [] : visibleMaterials}
      itemKey={(item) => item.id}
      expanded={expanded}
      renderItem={(item) => (
        <MaterialGroupCard
          group={item}
          session={instance}
          store={thumbnails}
          open={() => openMaterial(item.id)}
        />
      )}
    />
  ) : activeFilter === "sequences" &&
    scope &&
    instance &&
    visibleSequences.length > 0 ? (
    <VirtualAssetGrid
      items={sequenceOpen ? [] : visibleSequences}
      itemKey={(item) => `${item.id}:${item.frames[0]?.assetId}`}
      expanded={expanded}
      renderItem={(item) => (
        <SequenceCard
          sequence={item}
          document={scope}
          session={instance}
          queue={sequenceQueue}
          open={() => openSequence(item.id)}
        />
      )}
    />
  ) : visibleCards.length === 0 ? (
    <p className="py-4 text-center text-xs text-muted">{msg("noAssets")}</p>
  ) : (
    <VirtualAssetGrid
      items={visibleCards}
      itemKey={(item) => item.key}
      expanded={expanded}
      pinnedKey={
        visibleCards.find((item) =>
          item.members.some((member) => member.id === selectedId),
        )?.key
      }
      renderItem={({ asset, key, members, family }, onBusyChange) => {
        const grouped = members.length > 1;
        const name = grouped && family ? family : assetDisplayName(asset);
        const nameTitle = name === asset.name ? name : `${name}\n${asset.name}`;
        const formats = [
          ...new Set(members.map((member) => member.format.toUpperCase())),
        ].join(" / ");
        const metadata =
          asset.category === "font"
            ? `${formats} · ${fontCount(members.length)} · ${selectedAssetBytes(members)}`
            : assetMetadata(asset);
        const candidateHint = [
          asset.declaredImage?.width ? `${asset.declaredImage.width}w` : "",
          asset.declaredImage?.density ? `${asset.declaredImage.density}x` : "",
        ]
          .filter(Boolean)
          .join(" / ");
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
            className={`relative flex min-w-0 flex-col gap-1 rounded-md border p-1.5 ${selectedId === asset.id ? "border-[#1186ce] bg-accent" : "border-border hover:bg-accent"}`}
          >
            <input
              type="checkbox"
              className="absolute top-2 left-2 z-10 accent-[#1186ce]"
              aria-label={`${msg("selectAsset")} ${name}`}
              checked={allSelected}
              ref={(node) => {
                if (node)
                  node.indeterminate = selectedCount > 0 && !allSelected;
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
              data-source-name={asset.name}
              aria-pressed={members.some((member) => member.id === selectedId)}
              onClick={() => openAsset(asset)}
              className="flex w-full min-w-0 shrink-0 flex-col gap-1 rounded-sm text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {isAdvancedAsset(asset) ? (
                <AdvancedThumbnail
                  asset={asset}
                  store={thumbnails}
                  read={renderThumbnail}
                  paused={selectedId !== undefined}
                />
              ) : (
                <QuickAssetThumbnail
                  asset={asset}
                  read={readThumbnail}
                  paused={selectedId !== undefined || batchActive}
                  readIsolatedPreview={readIsolatedPreview}
                  verifyPreview={verifyPreview}
                  onDimensions={reportDimensions}
                  onDecoded={reportDecodedFrame}
                  source={
                    enabled
                      ? (sessionRef.current?.previewSource(asset) ?? null)
                      : null
                  }
                />
              )}
              <span className="w-full truncate font-medium" title={nameTitle}>
                {name}
              </span>
              <span
                className="w-full break-words text-[11px] text-muted"
                title={metadata}
              >
                {metadata}
              </span>
              {candidateHint && (
                <span className="w-full truncate text-[11px] text-muted">
                  {msg("imageCandidateHint", candidateHint)}
                </span>
              )}
              {asset.textureUsage?.length ? (
                <span className="w-full truncate text-[11px] text-muted">
                  {[
                    ...new Set(asset.textureUsage.map((usage) => usage.role)),
                  ].join(" / ")}
                </span>
              ) : (
                asset.semantic?.isTexture &&
                asset.semantic.textureMapType && (
                  <span className="w-full truncate text-[11px] text-muted">
                    {msg(`textureMap_${asset.semantic.textureMapType}`) ||
                      asset.semantic.textureMapType}
                  </span>
                )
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
                  onClick={() => downloadFontFamily(asset, memberIds)}
                >
                  <Download size={13} aria-hidden="true" />
                </Button>
              </div>
            )}
            {!grouped && (
              <AssetCardActions
                asset={asset}
                source={sessionRef.current?.sourceDetails(asset)?.url ?? null}
                read={readAsset}
                inspectSvg={inspectSvg}
                canDownloadOriginal={(item) =>
                  sessionRef.current?.canDownloadOriginal(item) ?? false
                }
                downloadOriginal={(item) =>
                  sessionRef.current?.downloadOriginal(item) ??
                  Promise.reject(new Error("unavailable"))
                }
                onDownloaded={onDownloaded}
                onBusyChange={onBusyChange}
                lock={quickActionLock}
                operationClient={operationClient}
                surface={surface}
                tabId={tabId}
              />
            )}
            <AssetTrustLabel
              asset={asset}
              progressStore={instance?.verificationProgress}
            />
          </li>
        );
      }}
    />
  );
}
