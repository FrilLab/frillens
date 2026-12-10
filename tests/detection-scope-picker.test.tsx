// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { detectionHelpText } from "../components/assets/detection-help";
import { DetectionScopePicker } from "../components/assets/detection-scope-picker";
import type { PopupInspectionState } from "../lib/assets/popup-state";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("minimal detection UI", () => {
  it("preserves scope selection and the disabled fieldset without visible hints", async () => {
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => key },
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const change = vi.fn();
    try {
      await act(async () => {
        root.render(
          <DetectionScopePicker
            value={13}
            onChange={change}
            disabled={false}
          />,
        );
      });
      const fieldset = container.querySelector("fieldset");
      const inputs = container.querySelectorAll("input");
      expect(fieldset?.classList.contains("border-0")).toBe(true);
      expect(container.querySelector("legend")?.className).toBe("sr-only");
      expect(inputs).toHaveLength(3);
      expect([...inputs].every((input) => input.checked)).toBe(true);
      await act(async () => inputs[0]?.click());
      expect(change).toHaveBeenCalledWith(12);
      await act(async () => {
        root.render(
          <DetectionScopePicker value={1} onChange={change} disabled={false} />,
        );
      });
      expect(inputs[0]?.disabled).toBe(true);
      await act(async () => {
        root.render(
          <DetectionScopePicker value={13} onChange={change} disabled />,
        );
      });
      expect(fieldset?.disabled).toBe(true);
      expect(container.textContent).not.toContain("detectionScopePausedHint");
      change.mockClear();
      await act(async () => inputs[1]?.click());
      expect(change).not.toHaveBeenCalled();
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
    expect(active).toContain("detectionScopePausedHint");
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
