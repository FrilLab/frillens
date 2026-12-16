import type { Asset } from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import { httpUrl } from "../runtime/http-url";
import {
  classifyAssetsSemantically,
  semanticClassificationKey,
} from "./semantic-classify";
import { roleFromModelUsage } from "./texture-classification";

export interface ModelTextureEvidence {
  source: WeakRef<Blob>;
  usages: NonNullable<Asset["textureUsage"]>;
  external: Map<number, string>;
  children: Map<number, number>;
}

export function refreshSemanticClassifications(
  assets: Map<number, Asset>,
  sourceIdentities: ReadonlyMap<number, string>,
  domContexts: ReadonlyMap<number, AssetDomContext>,
  previousKeys: string[],
): string[] {
  if (assets.size === 0) return [];
  const inputs = [...assets.values()].map((asset) => {
    const identity = sourceIdentities.get(asset.id);
    const url = identity?.startsWith("resource:")
      ? identity.slice("resource:".length)
      : undefined;
    const domContext = domContexts.get(asset.id);
    return {
      asset,
      ...(url ? { url } : {}),
      ...(domContext ? { domContext } : {}),
    };
  });
  const keys = inputs.map(semanticClassificationKey);
  if (
    keys.length === previousKeys.length &&
    keys.every((key, index) => key === previousKeys[index])
  ) {
    return previousKeys;
  }
  const classified = classifyAssetsSemantically(inputs);
  for (const [id, item] of assets) {
    const semantic = classified.get(id);
    const meaningful =
      semantic &&
      (semantic.isTexture ||
        semantic.evidence.length > 0 ||
        semantic.roles.some((r) => r !== "image"));
    const nextSemantic = meaningful ? semantic : undefined;
    const textureRole =
      semantic?.isTexture || item.textureUsage?.length
        ? item.textureRole
        : undefined;
    if (
      JSON.stringify(item.semantic) === JSON.stringify(nextSemantic) &&
      item.textureRole === textureRole
    )
      continue;
    const { semantic: _old, textureRole: _role, ...rest } = item;
    assets.set(id, {
      ...rest,
      ...(nextSemantic ? { semantic: nextSemantic } : {}),
      ...(textureRole ? { textureRole } : {}),
    });
  }
  return keys;
}

export function refreshTextureUsages(
  assets: Map<number, Asset>,
  sourceIdentities: ReadonlyMap<number, string>,
  modelTextures: ReadonlyMap<number, ModelTextureEvidence>,
) {
  const byAsset = new Map<number, NonNullable<Asset["textureUsage"]>>();
  const byUrl = new Map<string, number>();
  for (const [id, identity] of sourceIdentities) {
    const item = assets.get(id);
    if (
      item?.category === "image" &&
      ["png", "jpeg", "webp", "ktx2"].includes(item.format) &&
      identity.startsWith("resource:")
    ) {
      const url = httpUrl(identity.slice("resource:".length));
      if (url) byUrl.set(url.href, id);
    }
  }
  for (const [modelId, evidence] of modelTextures) {
    if (!assets.has(modelId)) continue;
    for (const usage of evidence.usages) {
      const external = evidence.external.get(usage.imageIndex);
      const id =
        evidence.children.get(usage.imageIndex) ??
        (external ? byUrl.get(external) : undefined);
      if (id === undefined || !assets.has(id)) continue;
      const list = byAsset.get(id) ?? [];
      if (list.length < 128) list.push(usage);
      byAsset.set(id, list);
    }
  }
  for (const [id, item] of assets) {
    const usage = byAsset.get(id);
    const modelRole = roleFromModelUsage(usage);
    const nextRole = modelRole ?? item.textureRole;
    if (
      JSON.stringify(item.textureUsage) === JSON.stringify(usage) &&
      item.textureRole === nextRole
    )
      continue;
    const { textureUsage: _old, ...rest } = item;
    assets.set(id, {
      ...rest,
      ...(usage ? { textureUsage: usage } : {}),
      ...(nextRole ? { textureRole: nextRole } : {}),
    });
  }
}
