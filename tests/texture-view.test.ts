import { describe, expect, it } from "vitest";
import { gifFrameBudget, gifFrameDelay } from "../lib/rendering/gif-frames";
import {
  projectTexture,
  textureSnapshotFilename,
} from "../lib/rendering/texture-view";

describe("texture inspector snapshots", () => {
  const texture = {
    width: 1,
    height: 1,
    levels: 1,
    pixels: new Uint8ClampedArray([200, 80, 30, 128]),
    encoding: "srgb" as const,
  };

  it("preserves the RGB projection and isolates each channel", () => {
    expect([...projectTexture(texture, "rgb", 0)]).toEqual([200, 80, 30, 128]);
    for (const [channel, value] of [
      ["red", 200],
      ["green", 80],
      ["blue", 30],
      ["alpha", 128],
    ] as const) {
      expect([...projectTexture(texture, channel, 0)]).toEqual([
        value,
        value,
        value,
        255,
      ]);
    }
  });

  it("names snapshots independently of the original format", () => {
    expect(textureSnapshotFilename("happy-dance.gif", "red", 0)).toBe(
      "happy-dance-red.png",
    );
    expect(textureSnapshotFilename("../texture.ktx2", "alpha", 2)).toBe(
      "texture-alpha-mip2.png",
    );
    expect(textureSnapshotFilename("sky.hdr", "rgb", 0)).toBe("sky-rgb.png");
    expect(textureSnapshotFilename("dance.gif", "red", 0, 19)).toBe(
      "dance-red-frame020.png",
    );
  });
});

describe("GIF frame limits and timing", () => {
  it("bounds frames, dimensions, and cumulative pixel cost", () => {
    expect(gifFrameBudget(220, 166, 20)).toBe(true);
    expect(gifFrameBudget(4097, 1, 1)).toBe(false);
    expect(gifFrameBudget(100, 100, 241)).toBe(false);
    expect(gifFrameBudget(1000, 1000, 17)).toBe(false);
    expect(gifFrameBudget(0, 100, 1)).toBe(false);
  });

  it("uses frame durations with a minimum delay and safe default", () => {
    expect(gifFrameDelay(250000)).toBe(250);
    expect(gifFrameDelay(1000)).toBe(20);
    expect(gifFrameDelay(null)).toBe(100);
  });
});
