// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RasterExport } from "../components/assets/raster-export";
import {
  createRasterExportSlot,
  type RasterExportPhase,
} from "../lib/rendering/raster-export";

const sourceSize = { width: 12, height: 8 };

function makePngBlob(width: number, height: number) {
  // Minimal valid static PNG signature + IHDR + IDAT + IEND for header/signature validation.
  const bytes = new Uint8Array(57);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13); // IHDR length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8; // bit depth
  bytes[25] = 6; // RGBA
  // IDAT chunk at offset 33 (required for static PNG confirmation)
  view.setUint32(33, 0);
  bytes.set([0x49, 0x44, 0x41, 0x54], 37);
  // IEND chunk at offset 45
  view.setUint32(45, 0);
  bytes.set([0x49, 0x45, 0x4e, 0x44], 49);
  return new Blob([bytes], { type: "image/png" });
}

function fixtureBlob() {
  return makePngBlob(sourceSize.width, sourceSize.height);
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

let container: HTMLDivElement;
let root: Root;

const messages: Record<string, string> = {
  rasterExportTitle: "Export",
  rasterExportFormat: "Format",
  rasterExportWidth: "Width",
  rasterExportHeight: "Height",
  rasterExportAspect: "Lock aspect ratio",
  rasterExportQuality: "Quality",
  rasterExportJpegBackground: "JPEG fills transparent areas with white.",
  rasterExportSizeError: "Use whole pixel dimensions within the original size.",
  rasterExportProcessing: "Preparing export…",
  rasterExportCancelling: "Finishing cancelled export…",
  rasterExportComplete: "Export complete.",
  rasterExportFailed: "Could not export with these settings.",
  rasterExportOutput: "Output",
  rasterExportOutputLimit: "Exported image exceeds the size limit.",
  cancelBatch: "Cancel",
};

beforeEach(() => {
  (
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  vi.stubGlobal("chrome", {
    i18n: {
      getMessage: (key: string) => messages[key] ?? key,
    },
    downloads: {
      download: vi.fn().mockResolvedValue(1),
      cancel: vi.fn().mockResolvedValue(undefined),
      search: vi.fn().mockResolvedValue([{ id: 1, state: "complete" }]),
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type HarnessState = {
  setAssetId: (id: string | null) => void;
  slot: ReturnType<typeof createRasterExportSlot> | null;
  phase: RasterExportPhase;
};

function HarnessHost({
  initialAsset,
  confirmCurrent,
  state,
}: {
  initialAsset: string;
  confirmCurrent: (signal: AbortSignal) => Promise<void>;
  state: HarnessState;
}) {
  const [assetId, setAssetId] = useState<string | null>(initialAsset);
  const [phase, setPhase] = useState<RasterExportPhase>("idle");
  const [slot] = useState(() =>
    createRasterExportSlot((next) => {
      state.phase = next;
      setPhase(next);
    }),
  );
  state.setAssetId = setAssetId;
  state.slot = slot;
  const busy = phase !== "idle";

  return (
    <main>
      <section>
        <button type="button" data-testid="close-detail">
          Close details
        </button>
        {assetId && (
          <RasterExport
            key={assetId}
            source={fixtureBlob()}
            original={sourceSize}
            name={`${assetId}.png`}
            busy={busy}
            slot={slot}
            phase={phase}
            confirmCurrent={confirmCurrent}
          />
        )}
        {phase === "settling" && (
          <p role="status">{messages.rasterExportCancelling}</p>
        )}
      </section>
    </main>
  );
}

function createHarness({
  initialAsset = "a",
  confirmCurrent = async () => {},
}: {
  initialAsset?: string;
  confirmCurrent?: (signal: AbortSignal) => Promise<void>;
} = {}) {
  const state: HarnessState = {
    setAssetId: () => {},
    slot: null,
    phase: "idle",
  };

  return {
    element: (
      <HarnessHost
        initialAsset={initialAsset}
        confirmCurrent={confirmCurrent}
        state={state}
      />
    ),
    setAsset: (id: string | null) => state.setAssetId(id),
    getSlot: () => {
      if (!state.slot) throw new Error("Slot not initialized");
      return state.slot;
    },
    getPhase: () => state.phase,
  };
}

describe("RasterExport cancellation and processing ownership", () => {
  it("prevents overlapping native encodes when cancelled during convertToBlob and releases slot only after settlement", async () => {
    const firstEncode = deferred<Blob>();
    let activeNativeJobs = 0;
    let maxConcurrentJobs = 0;
    const bitmaps: { close: ReturnType<typeof vi.fn> }[] = [];
    const canvases: { width: number; height: number }[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:test-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockImplementation(async () => {
        const bitmap = { ...sourceSize, close: vi.fn() };
        bitmaps.push(bitmap);
        return bitmap;
      }),
    );

    let encodeCount = 0;
    class SimulatedCanvas {
      width: number;
      height: number;
      getContext = () => ({
        imageSmoothingQuality: "high",
        fillStyle: "",
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      });
      convertToBlob = vi.fn().mockImplementation(async () => {
        encodeCount += 1;
        activeNativeJobs += 1;
        maxConcurrentJobs = Math.max(maxConcurrentJobs, activeNativeJobs);
        try {
          if (encodeCount === 1) {
            return await firstEncode.promise;
          }
          return fixtureBlob();
        } finally {
          activeNativeJobs -= 1;
        }
      });
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        canvases.push(this);
      }
    }
    vi.stubGlobal("OffscreenCanvas", SimulatedCanvas);

    const harness = createHarness();
    await act(async () => {
      root.render(harness.element);
    });

    // 1. Open dialog and start Export A.
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="dialog"]',
      );
    await act(async () => {
      trigger()?.click();
    });
    const submitButton = () =>
      container.querySelector<HTMLButtonElement>(
        'dialog button[type="submit"]',
      );
    await act(async () => {
      submitButton()?.click();
    });
    await flushMicrotasks();

    expect(harness.getPhase()).toBe("processing");
    expect(encodeCount).toBe(1);
    expect(activeNativeJobs).toBe(1);

    // 2. Cancel Export A via Cancel button (closes dialog immediately).
    const cancelButton = container.querySelector<HTMLButtonElement>(
      'dialog button[type="button"]',
    );
    await act(async () => {
      cancelButton?.click();
    });
    await flushMicrotasks();

    // Dialog is closed, but slot MUST remain settling while native encode is active.
    expect(container.querySelector("dialog")).toBeNull();
    expect(harness.getPhase()).toBe("settling");
    expect(harness.getSlot().busy).toBe(true);
    expect(trigger()?.disabled).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      messages.rasterExportCancelling,
    );

    // 3. Attempt to acquire slot for Export B before A settles -> blocked.
    expect(harness.getSlot().acquire()).toBeNull();
    expect(encodeCount).toBe(1);

    // 4. Resolve A's encoder -> A must NOT download, resources released, slot returns to idle.
    await act(async () => {
      firstEncode.resolve(fixtureBlob());
    });
    await flushMicrotasks();

    expect(chrome.downloads.download).not.toHaveBeenCalled();
    expect(createdUrls).toHaveLength(0);
    expect(bitmaps[0]?.close).toHaveBeenCalledOnce();
    expect(canvases[0]).toMatchObject({ width: 0, height: 0 });
    expect(harness.getPhase()).toBe("idle");
    expect(harness.getSlot().busy).toBe(false);
    expect(trigger()?.disabled).toBe(false);

    // 5. Start and complete Export B successfully.
    await act(async () => {
      trigger()?.click();
    });
    await act(async () => {
      submitButton()?.click();
    });
    await flushMicrotasks();

    expect(encodeCount).toBe(2);
    expect(maxConcurrentJobs).toBe(1);
    expect(chrome.downloads.download).toHaveBeenCalledOnce();
    expect(revokedUrls).toEqual(createdUrls);
    expect(harness.getPhase()).toBe("idle");
  });

  it("holds processing lock across decode cancellation, asset replacement, OFF/navigation, and rapid submit", async () => {
    const firstDecode = deferred<{
      width: number;
      height: number;
      close: () => void;
    }>();
    let decodeCalls = 0;
    let activeDecodes = 0;
    let maxConcurrent = 0;
    const closeFirst = vi.fn();

    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockImplementation(async () => {
        decodeCalls += 1;
        activeDecodes += 1;
        maxConcurrent = Math.max(maxConcurrent, activeDecodes);
        try {
          if (decodeCalls === 1) return await firstDecode.promise;
          return { ...sourceSize, close: vi.fn() };
        } finally {
          activeDecodes -= 1;
        }
      }),
    );

    class SimulatedCanvas {
      width: number;
      height: number;
      getContext = () => ({
        imageSmoothingQuality: "high",
        fillStyle: "",
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      });
      convertToBlob = vi.fn().mockResolvedValue(fixtureBlob());
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    }
    vi.stubGlobal("OffscreenCanvas", SimulatedCanvas);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ok");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const harness = createHarness({ initialAsset: "asset-1" });
    await act(async () => {
      root.render(harness.element);
    });

    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="dialog"]',
      );
    await act(async () => {
      trigger()?.click();
    });

    // Rapid repeated submit should only start one native job.
    const submit = container.querySelector<HTMLButtonElement>(
      'dialog button[type="submit"]',
    );
    await act(async () => {
      submit?.click();
      submit?.click();
    });
    await flushMicrotasks();
    expect(decodeCalls).toBe(1);
    expect(harness.getPhase()).toBe("processing");

    // Replace selected asset (unmounts asset-1 RasterExport, mounts asset-2 RasterExport).
    await act(async () => {
      harness.setAsset("asset-2");
    });
    await flushMicrotasks();

    // Asset 2's Export button must remain disabled while Asset 1 is settling.
    expect(harness.getPhase()).toBe("settling");
    expect(trigger()?.disabled).toBe(true);
    expect(harness.getSlot().acquire()).toBeNull();

    // Calling cancelActive again (e.g. OFF / navigation) stays settling safely.
    await act(async () => {
      harness.getSlot().cancelActive();
    });
    expect(harness.getPhase()).toBe("settling");

    // Settle Asset 1 decode -> closes bitmap, no download, frees slot for Asset 2.
    await act(async () => {
      firstDecode.resolve({ ...sourceSize, close: closeFirst });
    });
    await flushMicrotasks();

    expect(closeFirst).toHaveBeenCalledOnce();
    expect(chrome.downloads.download).not.toHaveBeenCalled();
    expect(harness.getPhase()).toBe("idle");
    expect(trigger()?.disabled).toBe(false);

    // Now Asset 2 exports cleanly.
    await act(async () => {
      trigger()?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('dialog button[type="submit"]')
        ?.click();
    });
    await flushMicrotasks();

    expect(decodeCalls).toBe(2);
    expect(maxConcurrent).toBe(1);
    expect(chrome.downloads.download).toHaveBeenCalledOnce();
    expect(harness.getPhase()).toBe("idle");
  });

  it("releases ownership on encoder failure and ignores stale handle callbacks", async () => {
    const slot = createRasterExportSlot();
    const handleA = slot.acquire();
    expect(handleA).not.toBeNull();
    handleA?.release();
    expect(slot.phase).toBe("idle");

    const handleB = slot.acquire();
    expect(handleB).not.toBeNull();
    // Stale handle A cannot cancel or release handle B!
    handleA?.cancel();
    handleA?.release();
    expect(slot.phase).toBe("processing");
    expect(slot.busy).toBe(true);
    expect(handleB?.signal.aborted).toBe(false);
    handleB?.release();
    expect(slot.phase).toBe("idle");

    // Encoder failure releases slot and reports accessible alert status.
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockRejectedValue(new Error("decode failed")),
    );
    class SimulatedCanvas {
      width = 12;
      height = 8;
      getContext = () => ({ drawImage: vi.fn(), fillRect: vi.fn() });
      convertToBlob = vi.fn();
    }
    vi.stubGlobal("OffscreenCanvas", SimulatedCanvas);

    const harness = createHarness();
    await act(async () => {
      root.render(harness.element);
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
        ?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('dialog button[type="submit"]')
        ?.click();
    });
    await flushMicrotasks();

    expect(harness.getPhase()).toBe("idle");
    const alert = container.querySelector('dialog [role="alert"]');
    expect(alert?.textContent).toBe(messages.rasterExportFailed);
  });

  it("traps keyboard focus inside the modal dialog and restores focus on Escape or fallback when trigger is disabled", async () => {
    const pendingEncode = deferred<Blob>();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ ...sourceSize, close: vi.fn() }),
    );
    class SimulatedCanvas {
      width = 12;
      height = 8;
      getContext = () => ({
        imageSmoothingQuality: "high",
        fillStyle: "",
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      });
      convertToBlob = vi.fn().mockImplementation(() => pendingEncode.promise);
    }
    vi.stubGlobal("OffscreenCanvas", SimulatedCanvas);

    const harness = createHarness();
    await act(async () => {
      root.render(harness.element);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="dialog"]',
    );
    expect(trigger).not.toBeNull();
    trigger?.focus();
    await act(async () => {
      trigger?.click();
    });

    const dialog = container.querySelector<HTMLDialogElement>("dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog?.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy ?? "")?.textContent).toBe(
      "Export",
    );

    // Initial focus lands on the Format select.
    const select = dialog?.querySelector<HTMLSelectElement>("select");
    expect(document.activeElement).toBe(select);

    // Shift+Tab from first control wraps to the last control (Export submit button).
    const submit = dialog?.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    );
    await act(async () => {
      dialog?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(submit);

    // Tab from last control wraps back to the first control (Format select).
    await act(async () => {
      dialog?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(select);

    // Escape closes dialog and restores focus to the Export trigger button.
    await act(async () => {
      dialog?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushMicrotasks();
    expect(container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopen, start encoding, then press Escape while encoding is pending:
    // trigger is disabled while settling, so focus must fall back to an enabled
    // control inside the detail section (e.g. Close details).
    await act(async () => {
      trigger?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('dialog button[type="submit"]')
        ?.click();
    });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector("dialog")?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushMicrotasks();

    const closeDetail = container.querySelector<HTMLButtonElement>(
      '[data-testid="close-detail"]',
    );
    expect(trigger?.disabled).toBe(true);
    expect(document.activeElement).toBe(closeDetail);

    // Clean up pending encode.
    await act(async () => {
      pendingEncode.resolve(fixtureBlob());
    });
    await flushMicrotasks();
    expect(harness.getPhase()).toBe("idle");
  });
});
