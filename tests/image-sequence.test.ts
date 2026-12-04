import { describe, expect, it } from "vitest";
import {
  availableAssetFilters,
  matchesAssetFilter,
} from "../lib/assets/asset-filter";
import {
  groupImageSequences,
  sequenceDimensions,
} from "../lib/assets/image-sequence";
import { createFixtureAssets } from "../scripts/fixtures/assets.mjs";
import type { SequenceSource } from "../types/image-sequence";

const sources = (names: string[]): SequenceSource[] =>
  names.map((name, id) => ({
    asset: {
      id,
      name,
      format: "png",
      category: "image",
      readable: true,
      status: "ready",
      formatConfidence: "confirmed",
      size: 100,
      sources: ["dom"],
    },
    url: new URL(name, "https://example.test/images/").href,
    width: 72,
    height: 72,
    format: "png",
  }));
const plain = (frames: number[]) =>
  sources(frames.map((index) => `frame_${String(index).padStart(4, "0")}.png`));

describe("image sequence grouping", () => {
  it("requires four distinct validated frames and sorts numerically", () => {
    const frames = plain([10, 2, 100, 1]);
    expect(groupImageSequences(frames.slice(0, 3))).toEqual([]);
    const [group] = groupImageSequences(frames);
    expect(group?.frames.map(({ index }) => index)).toEqual([1, 2, 10, 100]);
    expect(group?.kind).toBe("sequence");
    expect(group?.id).toBe(groupImageSequences([...frames].reverse())[0]?.id);
    const changedDocument = plain([200, 210, 220]);
    expect(groupImageSequences(changedDocument)).toEqual([]);
  });

  it("separates variants, origins, directories, formats, and dimensions", () => {
    const base = plain([1, 2, 3]);
    const [fourth] = plain([4]);
    if (!fourth) throw new Error("fixture");
    for (const url of [
      "https://other.test/images/frame_0004.png",
      "https://example.test/other/frame_0004.png",
      "https://example.test/images/other_0004.png",
      "https://example.test/images/frame_0004.jpg",
      "https://example.test/images/frame_0004.png?variant=2",
      "blob:https://example.test/frame_0004.png",
    ]) {
      expect(
        groupImageSequences([
          ...base,
          { ...fourth, url, asset: { ...fourth.asset, id: 7 } },
        ]),
      ).toEqual([]);
    }
    expect(
      groupImageSequences([
        ...base,
        { ...fourth, width: 73, asset: { ...fourth.asset, id: 7 } },
      ]),
    ).toEqual([]);
    const sameQuery = plain([1, 2, 3, 4]).map((source) => ({
      ...source,
      url: `${source.url}?variant=1`,
    }));
    expect(groupImageSequences(sameQuery)).toHaveLength(1);
  });

  it("rejects duplicate indices and overlapping varying positions", () => {
    expect(
      groupImageSequences(
        sources(["x_01.png", "x_1.png", "x_2.png", "x_3.png", "x_4.png"]),
      ),
    ).toEqual([]);
    const grid = Array.from(
      { length: 16 },
      (_, i) => `render_${i % 4}_${Math.floor(i / 4)}.png`,
    );
    expect(groupImageSequences(sources(grid))).toEqual([]);
    expect(
      groupImageSequences(
        sources(["x_1_1.png", "x_2_2.png", "x_3_3.png", "x_4_4.png"]),
      ),
    ).toEqual([]);
  });

  it("detects variation before fixed trailing tokens without implying angular semantics", () => {
    const frames = Array.from(
      { length: 18 },
      (_, i) => `render_720_720_0_${i * 20}_0.png`,
    );
    const [group] = groupImageSequences(sources(frames.reverse()));
    expect(group?.kind).toBe("rotation-candidate");
    expect(group?.completeness).toBe("unknown");
    expect(group?.frames.at(-1)?.index).toBe(340);
  });

  it("wraps only complete explicitly angular numbering", () => {
    const group = (values: number[]) =>
      groupImageSequences(
        sources(values.map((value) => `product_rotate_${value}.png`)),
      )[0];
    expect(group([270, 0, 90, 180])).toMatchObject({
      kind: "rotation",
      completeness: "complete",
    });
    expect(group([45, 135, 225, 315])).toMatchObject({
      kind: "rotation",
      completeness: "complete",
    });
    expect(group([0, 10, 20, 40])).toMatchObject({
      kind: "rotation-candidate",
      completeness: "partial",
    });
    expect(group([0, 10, 20, 30])).toMatchObject({
      kind: "rotation-candidate",
      completeness: "partial",
    });
    expect(group([0, 90, 180, 270, 360])).toMatchObject({ kind: "sequence" });
  });

  it("excludes unverified, unsafe and animated assets and keeps the Images filter", () => {
    const frames = plain([1, 2, 3, 4]);
    const [frame] = frames.slice(-1);
    if (!frame) throw new Error("fixture");
    for (const change of [
      { status: "loading" as const },
      { formatConfidence: "inferred" as const },
      { animated: true },
      { category: "animation" as const },
    ])
      expect(
        groupImageSequences([
          ...frames.slice(0, 3),
          { ...frame, asset: { ...frame.asset, ...change } },
        ]),
      ).toEqual([]);
    expect(availableAssetFilters([frame.asset], true).has("sequences")).toBe(
      false,
    );
    expect(
      availableAssetFilters([frame.asset], true, true).has("sequences"),
    ).toBe(true);
    expect(matchesAssetFilter(frame.asset, "all")).toBe(true);
    expect(matchesAssetFilter(frame.asset, "image")).toBe(true);
    expect(matchesAssetFilter(frame.asset, "sequences")).toBe(false);
  });

  it("recognizes static raster structure and rejects animated or truncated containers", async () => {
    const { images } = createFixtureAssets();
    const bytes = (file: string) =>
      new Uint8Array(images[file]?.[1] ?? new Uint8Array());
    expect(
      await sequenceDimensions(
        new Blob([bytes("fixture.png")], { type: "image/png" }),
        "png",
      ),
    ).toMatchObject({ width: 12, height: 8 });
    expect(
      await sequenceDimensions(
        new Blob([bytes("fixture.webp")], { type: "image/webp" }),
        "webp",
      ),
    ).toMatchObject({ width: 12, height: 8 });
    expect(
      await sequenceDimensions(
        new Blob([bytes("fixture.jpg")], { type: "image/jpeg" }),
        "jpeg",
      ),
    ).toMatchObject({ width: 12, height: 8 });
    expect(
      await sequenceDimensions(
        new Blob([bytes("animated.apng")], { type: "image/png" }),
        "png",
      ),
    ).toBeNull();
    expect(
      await sequenceDimensions(
        new Blob([bytes("animated.webp")], { type: "image/webp" }),
        "webp",
      ),
    ).toBeNull();
    expect(
      await sequenceDimensions(
        new Blob([bytes("fixture.png").slice(0, -2)], { type: "image/png" }),
        "png",
      ),
    ).toBeNull();
  });
});
