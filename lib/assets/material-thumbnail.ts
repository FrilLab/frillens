import type { MaterialGroup } from "../../types/semantic";
import type { PbrMaterialMaps } from "../rendering/material-preview";
import type { TexturePixels } from "../rendering/texture-view";
import { assetTrust } from "./asset-trust";
import {
  MATERIAL_THUMBNAIL_MAP_SIZE,
  mapTypeToPbrSlot,
  materialThumbnailCandidates,
} from "./material-thumbnail-policy";
import type { PopupSession } from "./popup";
import { completeBufferLimitForFormat } from "./processing-policy";
import { canReadAsset } from "./resource";

const SUPPORTED = new Set(["png", "jpeg", "webp", "ktx2"]);

export async function buildMaterialThumbnail(
  group: MaterialGroup,
  session: PopupSession,
  signal: AbortSignal,
): Promise<Blob> {
  const scope = session.documentScope();
  if (!scope) throw new Error("material document unavailable");
  await session.assertCurrentDocument(scope, signal);
  const { texturePixels } = await import("../rendering/texture-view");
  const maps: PbrMaterialMaps = {};
  const fallback: TexturePixels[] = [];
  for (const entry of materialThumbnailCandidates(group)) {
    signal.throwIfAborted();
    const asset = session.sequenceAsset(entry.assetId);
    if (
      !asset ||
      asset.declaredImage ||
      asset.revision !== entry.revision ||
      !SUPPORTED.has(asset.format) ||
      asset.animated ||
      !canReadAsset(asset) ||
      assetTrust(asset) === "unsafe" ||
      asset.diagnostic
    ) {
      continue;
    }
    const knownSize = asset.size ?? asset.observedSize;
    if (
      knownSize != null &&
      knownSize > completeBufferLimitForFormat(asset.format)
    ) {
      continue;
    }
    // Only observed same-origin sources and embedded/local sources may be
    // acquired here. Cross-origin cards use the existing ready preview path.
    const source = session.sourceDetails(asset)?.url;
    const local =
      asset.embeddedTexture ||
      asset.sources.includes("data") ||
      asset.sources.includes("file");
    const observedSameOrigin =
      source &&
      session.observedUrls().has(source) &&
      new URL(source).origin === scope.origin;
    const slot =
      entry.mapType === "packed" ? null : mapTypeToPbrSlot(entry.mapType);
    if (slot && maps[slot]) continue;
    try {
      await session.assertCurrentDocument(scope, signal);
      const blob =
        local || observedSameOrigin
          ? await session.read(asset)
          : await session.readThumbnail(asset);
      signal.throwIfAborted();
      const current = session.sequenceAsset(asset.id);
      if (
        !current ||
        current.revision !== entry.revision ||
        assetTrust(current) === "unsafe" ||
        !["image/png", "image/jpeg", "image/webp", "image/ktx2"].includes(
          blob.type,
        ) ||
        blob.size > completeBufferLimitForFormat(asset.format)
      ) {
        continue;
      }
      const pixels = await texturePixels(
        blob,
        {
          width: MATERIAL_THUMBNAIL_MAP_SIZE,
          height: MATERIAL_THUMBNAIL_MAP_SIZE,
        },
        signal,
      );
      // KTX2 mip selection may return a larger admitted level. Do not keep
      // that level in a multi-map thumbnail's decoded working set.
      if (
        pixels.encoding === "hdr" ||
        pixels.width > MATERIAL_THUMBNAIL_MAP_SIZE * 2 ||
        pixels.height > MATERIAL_THUMBNAIL_MAP_SIZE * 2
      ) {
        continue;
      }
      if (slot) maps[slot] = pixels;
      if (fallback.length < 4) fallback.push(pixels);
    } catch {
      signal.throwIfAborted();
    }
  }
  await session.assertCurrentDocument(scope, signal);
  const { renderMaterialSnapshot, renderMaterialTextureFallback } =
    await import("../rendering/material-thumbnail");
  let result: Blob | undefined;
  // Without real color evidence, use actual maps instead of a generic sphere.
  if (group.previewEligible && maps.baseColor) {
    try {
      result = await renderMaterialSnapshot(maps, signal);
    } catch {
      signal.throwIfAborted();
    }
  }
  result ??= await renderMaterialTextureFallback(
    maps.baseColor ? [maps.baseColor] : fallback,
    signal,
  );
  await session.assertCurrentDocument(scope, signal);
  if (
    group.maps.some((map) => {
      const current = session.sequenceAsset(map.assetId);
      return !current || current.revision !== map.revision;
    })
  ) {
    throw new Error("stale material thumbnail");
  }
  return result;
}
