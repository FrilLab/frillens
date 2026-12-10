// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { VirtualAssetGrid } from "../components/assets/virtual-asset-grid";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("virtual asset grid integration", () => {
  it("mounts viewport cards and preserves an active card while scrolling", async () => {
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => key },
    });
    vi.stubGlobal("ResizeObserver", undefined);
    let scroll = 0;
    let frame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(360);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.classList.contains("relative")) {
          return new DOMRect(0, -scroll, 360, 400000);
        }
        return new DOMRect(0, 0, 176, 180);
      },
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const items = Array.from({ length: 2000 }, (_, index) => String(index));

    try {
      await act(async () => {
        root.render(
          <VirtualAssetGrid
            items={items}
            itemKey={(item) => item}
            expanded={false}
            renderItem={(item, pin) => (
              <li>
                <button type="button" onClick={() => pin(true)}>
                  Start {item}
                </button>
                <button type="button" onClick={() => pin(false)}>
                  Stop {item}
                </button>
              </li>
            )}
          />,
        );
      });
      expect(container.querySelectorAll("li").length).toBeLessThan(40);
      const first = container.querySelector("button");
      expect(first?.textContent).toBe("Start 0");
      await act(async () => first?.click());
      await act(async () => {
        scroll = 20000;
        window.dispatchEvent(new Event("scroll"));
        frame?.(0);
      });
      expect(first?.isConnected).toBe(true);
      expect(container.textContent).not.toContain("Start 1Stop 1");
      expect(container.querySelectorAll("li").length).toBeLessThan(40);
      const stop = first?.nextElementSibling;
      await act(async () => {
        if (stop instanceof HTMLButtonElement) stop.click();
      });
      expect(first?.isConnected).toBe(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
