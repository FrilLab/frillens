import { describe, expect, it } from "vitest";
import {
  layoutAssetGrid,
  visibleGridIndices,
} from "../lib/assets/virtual-grid";

describe("asset grid window", () => {
  const keys = Array.from({ length: 2000 }, (_, index) => String(index));

  it("renders a bounded window while retaining pinned cards", () => {
    const layout = layoutAssetGrid(keys, 360, 2, new Map());
    const visible = visibleGridIndices(
      layout.rows,
      keys,
      20000,
      20300,
      new Set(["0", "1999"]),
    );
    expect(visible.length).toBeLessThan(40);
    expect(visible.map((item) => item.index)).toContain(0);
    expect(visible.map((item) => item.index)).toContain(1999);
    expect(layout.height).toBeGreaterThan(100000);
  });

  it("uses the tallest measured card in each row only at its measured width", () => {
    const measured = new Map([
      ["0", { width: 176, height: 240 }],
      ["1", { width: 176, height: 300 }],
    ]);
    const layout = layoutAssetGrid(keys.slice(0, 4), 360, 2, measured);
    expect(layout.rows[0]?.height).toBe(300);
    expect(layout.rows[1]?.top).toBe(308);
    const resized = layoutAssetGrid(keys.slice(0, 4), 720, 3, measured);
    expect(resized.rows[0]?.height).not.toBe(300);
    expect(
      visibleGridIndices(resized.rows, keys.slice(0, 4), 0, 1, new Set()),
    ).toHaveLength(4);
  });
});
