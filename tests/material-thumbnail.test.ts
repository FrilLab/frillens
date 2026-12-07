import { describe, expect, it } from "vitest";
import {
  materialThumbnailCandidates,
  materialThumbnailKey,
} from "../lib/assets/material-thumbnail-policy";
import type { MaterialGroup } from "../types/semantic";

const group: MaterialGroup = {
  id: "material",
  name: "Lamp",
  source: "gltf",
  confidence: "confirmed",
  completeness: "complete",
  previewEligible: true,
  evidence: ["gltf:material_reference"],
  maps: [
    { assetId: 1, mapType: "unknown_texture", confidence: "confirmed" },
    { assetId: 2, mapType: "normal", confidence: "confirmed" },
    { assetId: 3, mapType: "base_color", confidence: "confirmed" },
    { assetId: 4, mapType: "orm", confidence: "confirmed" },
  ],
};

describe("material card thumbnails", () => {
  it("prioritizes actual color and recognized surface maps over unknown maps", () => {
    expect(
      materialThumbnailCandidates(group).map((map) => map.assetId),
    ).toEqual([3, 2, 4, 1]);
  });

  it("bounds the map count and prefers a non-preview color map", () => {
    const maps = [
      {
        mapType: "base_color" as const,
        confidence: "confirmed" as const,
        assetId: 50,
        isPreviewVariant: true,
      },
      ...group.maps,
      ...Array.from({ length: 20 }, (_, index) => ({
        mapType: "unknown_texture" as const,
        confidence: "confirmed" as const,
        assetId: 100 + index,
      })),
    ];
    const chosen = materialThumbnailCandidates({ ...group, maps });
    expect(chosen).toHaveLength(8);
    expect(chosen[0]?.assetId).toBe(3);
  });

  it("invalidates the snapshot on source revision or map role changes", () => {
    expect(materialThumbnailKey({ ...group })).toBe(
      materialThumbnailKey(group),
    );
    expect(
      materialThumbnailKey({
        ...group,
        maps: group.maps.map((map) => ({ ...map, revision: 1 })),
      }),
    ).not.toBe(materialThumbnailKey(group));
    expect(
      materialThumbnailKey({
        ...group,
        maps: group.maps.slice(1),
      }),
    ).not.toBe(materialThumbnailKey(group));
  });
});
