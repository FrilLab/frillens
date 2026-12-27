// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelLoadProgress } from "../components/assets/model-load-progress";
import { useObservedModel } from "../components/assets/use-observed-model";
import type { AdvancedPreview } from "../lib/assets/advanced-inspection";
import {
  createModelProgressStore,
  type ModelProgress,
} from "../lib/assets/model-progress";
import type { PopupSession } from "../lib/assets/popup-state";
import type { OperationClient } from "../lib/runtime/operation-client";
import type { Asset } from "../types/asset";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("chrome", { i18n: { getMessage: (key: string) => key } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows the step, completed share and transferred size", async () => {
  const store = createModelProgressStore();
  const cancel = vi.fn();
  await act(async () =>
    root.render(<ModelLoadProgress store={store} onCancel={cancel} />),
  );
  expect(host.textContent).toBe("");
  await act(async () =>
    store.set({
      stage: "download",
      completed: 10 * 1024 * 1024,
      total: 20 * 1024 * 1024,
    }),
  );
  const bar = host.querySelector('[role="progressbar"]');
  expect(bar?.getAttribute("aria-valuenow")).toBe("35");
  expect(host.querySelector('[role="status"]')?.textContent).toBe(
    "modelProgress_download",
  );
  expect(host.textContent).toContain("35%");
  expect(host.textContent).toContain("10 MiB / 20 MiB");
  host.querySelector("button")?.click();
  expect(cancel).toHaveBeenCalledOnce();
});

type ObservedModel = ReturnType<typeof useObservedModel>;

function Harness({
  read,
  client,
  onRender,
}: {
  read: PopupSession["readObservedGlbPreview"];
  client: OperationClient;
  onRender: (model: ObservedModel) => void;
}) {
  onRender(
    useObservedModel({
      session: { current: { readObservedGlbPreview: read } as PopupSession },
      tabId: { current: 1 },
      surface: "popup",
      operationClient: client,
    }),
  );
  return null;
}

function setup(read: PopupSession["readObservedGlbPreview"]) {
  const operations = {
    start: vi.fn(() => ({ id: "op" })),
    update: vi.fn(),
    complete: vi.fn(),
    fail: vi.fn(),
  };
  const model: { current: ObservedModel | null } = { current: null };
  const harness = (
    <Harness
      read={read}
      client={operations as unknown as OperationClient}
      onRender={(value) => {
        model.current = value;
      }}
    />
  );
  return {
    operations,
    render: () => act(async () => root.render(harness)),
    model: () => {
      if (!model.current) throw new Error("not rendered");
      return model.current;
    },
  };
}
const asset: Asset = {
  id: 1,
  revision: 0,
  format: "glb",
  category: "model",
  name: "scan.glb",
  size: 100,
} as Asset;

it("reports progress and clears it once the model is ready", async () => {
  const value = { kind: "model", format: "glb" } as AdvancedPreview;
  let progress: (value: ModelProgress) => void = () => {};
  let finish: (value: AdvancedPreview) => void = () => {};
  const view = setup((_asset, _signal, report) => {
    progress = report;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  await view.render();
  let result: Promise<AdvancedPreview | null> | undefined;
  await act(async () => {
    result = view.model().load(asset, new AbortController().signal);
  });
  expect(view.model().loading).toBe(true);
  progress({ stage: "verify", completed: 1, total: 2 });
  expect(view.model().progress.get()?.stage).toBe("verify");
  await act(async () => finish(value));
  await expect(result).resolves.toBe(value);
  expect(view.model().loading).toBe(false);
  expect(view.model().progress.get()).toBeNull();
  expect(view.operations.complete).toHaveBeenCalledWith("op");
});

it("treats cancelling as a choice and reports only real failures", async () => {
  const view = setup(
    (_asset, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  );
  await view.render();
  let result: Promise<AdvancedPreview | null> | undefined;
  await act(async () => {
    result = view.model().load(asset, new AbortController().signal);
  });
  await act(async () => view.model().cancel());
  await expect(result).resolves.toBeNull();
  expect(view.operations.fail).not.toHaveBeenCalled();
  expect(view.model().loading).toBe(false);

  const broken = setup(async () => {
    throw new Error("network");
  });
  await broken.render();
  await act(async () => {
    await expect(
      broken.model().load(asset, new AbortController().signal),
    ).rejects.toThrow("network");
  });
  expect(broken.operations.fail).toHaveBeenCalledOnce();
});
