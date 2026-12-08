// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { AssetRefinementControls } from "../components/assets/asset-refinement-controls";
import {
  type AssetRefinement,
  DEFAULT_ASSET_REFINEMENT,
} from "../lib/assets/asset-refinement";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ changed }: { changed: (next: AssetRefinement) => void }) {
  const [value, setValue] = useState(DEFAULT_ASSET_REFINEMENT);
  return (
    <AssetRefinementControls
      value={value}
      formats={["png", "webp"]}
      disabled={false}
      onChange={(next) => {
        changed(next);
        setValue(next);
      }}
    />
  );
}

describe("asset refinement controls", () => {
  it("updates filters and sorting, then resets all controls", async () => {
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => key },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const changed = vi.fn();

    try {
      await act(async () => {
        root.render(<Harness changed={changed} />);
      });
      const controls = container.querySelectorAll("select");
      const choose = async (index: number, value: string) => {
        const select = controls[index];
        if (!select) throw new Error("missing filter control");
        await act(async () => {
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      };
      await choose(0, "webp");
      await choose(1, "720");
      await choose(2, "100");
      await choose(3, "size-desc");
      expect(changed).toHaveBeenLastCalledWith({
        format: "webp",
        resolution: "720",
        size: "100",
        sort: "size-desc",
      });
      await act(async () => {
        container.querySelector("button")?.click();
      });
      expect(changed).toHaveBeenLastCalledWith(DEFAULT_ASSET_REFINEMENT);
      expect([...controls].map((control) => control.value)).toEqual([
        "all",
        "all",
        "all",
        "discovered",
      ]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});
