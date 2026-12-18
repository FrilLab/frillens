// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { DetectionEmptyState } from "../components/assets/detection-empty-state";
import { detectionHelpText } from "../components/assets/detection-help";
import type { PopupInspectionState } from "../lib/assets/popup-state";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("minimal detection UI", () => {
  it("shows a compact localized guide without additional detection controls", async () => {
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => key },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<DetectionEmptyState />);
      });
      expect(container.querySelector("[data-detection-empty]")).not.toBeNull();
      expect(container.querySelector("h2")?.textContent).toBe("popupIdleTitle");
      expect(container.textContent).toContain("popupIdleHint");
      expect(container.textContent).toContain("popupIdleNext");
      expect(container.querySelector("input, button, fieldset")).toBeNull();
      expect(container.querySelector('div[aria-hidden="true"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("includes conditional scan information only in the existing help text", () => {
    const state: PopupInspectionState = {
      assets: [],
      host: "example.test",
      supported: true,
      scanned: true,
      error: null,
      skippedCrossOriginFrames: 1,
      discoveryScanning: true,
      scanTruncated: true,
      discoveryLimitReached: true,
    };
    const message = (key: string, substitution?: string) =>
      substitution === undefined ? key : `${key}:${substitution}`;
    const active = detectionHelpText(state, true, message);
    expect(active).not.toContain("detectionScopePausedHint");
    expect(active).toContain("embeddedFramesNotInspected:1");
    expect(active).toContain("discoveryScanning:0");
    expect(active).toContain("discoveryPartialScan");
    expect(active).toContain("discoveryLimitHelp");
    const inactive = detectionHelpText(state, false, message);
    expect(inactive).not.toContain("detectionScopePausedHint");
    expect(inactive).not.toContain("embeddedFramesNotInspected");
    expect(inactive).not.toContain("discoveryLimitHelp");
    expect(inactive).toContain("exportNotice");
  });
});
