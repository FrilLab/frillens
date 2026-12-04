import { describe, expect, it } from "vitest";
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
  });
});
