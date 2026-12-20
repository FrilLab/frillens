// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColorPaletteView } from "../components/colors/color-palette";
import { useColorPalette } from "../components/colors/use-color-palette";
import { buildPalette } from "../lib/colors/palette";
import type { QuickDocumentScope } from "../lib/runtime/quick-operation";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const observations = [
  { property: "color", value: "rgb(24, 24, 27)", count: 5 },
  { property: "background-color", value: "rgba(17, 134, 206, 0.5)", count: 3 },
  { property: "border-color", value: "color(display-p3 1 0 0)", count: 1 },
];
const state = {
  palette: buildPalette({
    observations,
    variables: [{ name: "--unused", value: "hotpink" }],
    uses: [],
    limited: false,
  }),
  scanning: false,
};
const scopeFor = (generation: string): QuickDocumentScope => ({
  tabId: 1,
  windowId: 1,
  documentId: `doc-${generation}`,
  origin: "https://example.test",
  href: "https://example.test/",
  generation,
});

function Probe({
  document,
  enabled,
  onRender,
}: {
  document: QuickDocumentScope;
  enabled: boolean;
  onRender: (colors: string[]) => void;
}) {
  const { palette } = useColorPalette(document, enabled);
  onRender(palette.colors.map((color) => color.css));
  return null;
}

describe("color palette view", () => {
  let container: HTMLElement;
  let root: Root;
  const writeText = vi.fn(async (_text: string) => {});
  const executeScript = vi.fn();
  const download = vi.fn(
    async (_options: chrome.downloads.DownloadOptions) => 7,
  );

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      i18n: {
        getMessage: (key: string, sub?: string) =>
          sub ? `${key}:${sub}` : key,
      },
      scripting: { executeScript },
      downloads: {
        download,
        search: async () => [{ id: 7, state: "complete" }],
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const render = (expanded = false, query = "") =>
    act(async () =>
      root.render(
        <ColorPaletteView state={state} query={query} expanded={expanded} />,
      ),
    );
  const swatches = () =>
    [...container.querySelectorAll<HTMLElement>("[data-color]")].map(
      (item) => item.dataset.color,
    );
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes(text),
    );
  const click = (element: Element | null | undefined) =>
    act(async () => (element as HTMLElement).click());
  async function choose(label: string, value: string) {
    const select = container.querySelector<HTMLSelectElement>(
      `select[aria-label="${label}"]`,
    );
    if (!select) throw new Error(label);
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("shows applied colors and no binary asset controls", async () => {
    await render();
    expect(swatches()).toEqual([
      "#18181b",
      "rgba(17, 134, 206, 0.5)",
      "color(display-p3 1 0 0)",
    ]);
    expect(container.querySelector("[data-color-count]")?.textContent).toBe(
      "colorCount:3",
    );
    expect(container.textContent).not.toMatch(/ZIP|Safe|size/i);
    await choose("colorFilterLabel", "variables");
    expect(swatches()).toEqual(["#ff69b4"]);
    expect(
      container.querySelector("[data-color]")?.getAttribute("title"),
    ).toContain("colorNotApplied");
  });

  it("copies one swatch in the selected format with alpha", async () => {
    await render();
    const swatch = () =>
      container.querySelector('[data-color="rgba(17, 134, 206, 0.5)"]');
    await click(swatch());
    expect(writeText).toHaveBeenLastCalledWith("#1186CE80");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "colorCopied",
    );
    await choose("colorFormatLabel", "rgb");
    await click(swatch());
    expect(writeText).toHaveBeenLastCalledWith("rgba(17, 134, 206, 0.5)");
    await click(container.querySelector('[data-color^="color("]'));
    expect(writeText).toHaveBeenLastCalledWith("color(display-p3 1 0 0)");
  });

  it("copies and exports the selection, or everything visible", async () => {
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return "blob:test";
    });
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
    await render(true);
    await click(button("colorCopyAll"));
    expect(writeText).toHaveBeenLastCalledWith(
      "#18181B\n#1186CE80\ncolor(display-p3 1 0 0)",
    );
    await click(container.querySelector('input[type="checkbox"]'));
    await click(button("colorCopySelected:1"));
    expect(writeText).toHaveBeenLastCalledWith("#18181B");
    await click(button("colorExport"));
    await click(button("CSS"));
    expect(download).toHaveBeenCalledWith({
      url: "blob:test",
      filename: "frillens-colors.css",
      conflictAction: "uniquify",
    });
    expect(blobs[0]?.size).toBe(":root {\n  --color-1: #18181b;\n}\n".length);
    expect(revoke).toHaveBeenCalledWith("blob:test");
  });

  it("applies search and renders the same colors in both layouts", async () => {
    await render(false, "display-p3");
    expect(swatches()).toEqual(["color(display-p3 1 0 0)"]);
    await render(false);
    const compact = swatches();
    await render(true);
    expect(swatches()).toEqual(compact);
  });

  it("never shows a previous document's palette", async () => {
    const reply = (document: QuickDocumentScope, value: string) => [
      {
        result: {
          origin: document.origin,
          href: document.href,
          generation: document.generation,
          collector: document.generation,
          revision: 1,
          scanning: false,
          limited: false,
          observations: [{ property: "color", value, count: 1 }],
          variables: [],
          uses: [],
        },
      },
    ];
    const a = scopeFor("a");
    const b = scopeFor("b");
    let finishA: (value: unknown) => void = () => {};
    executeScript.mockImplementation(({ args }: { args: string[] }) =>
      args[1] === "a"
        ? new Promise((resolve) => {
            finishA = resolve;
          })
        : Promise.resolve(reply(b, "rgb(2, 2, 2)")),
    );
    const seen: string[][] = [];
    const record = (colors: string[]) => seen.push(colors);
    await act(async () =>
      root.render(<Probe document={a} enabled onRender={record} />),
    );
    await act(async () =>
      root.render(<Probe document={b} enabled onRender={record} />),
    );
    expect(seen.at(-1)).toEqual(["#020202"]);
    await act(async () => finishA(reply(a, "rgb(1, 1, 1)")));
    expect(seen.flat()).not.toContain("#010101");
    await act(async () =>
      root.render(<Probe document={b} enabled={false} onRender={record} />),
    );
    expect(seen.at(-1)).toEqual([]);
    const calls = executeScript.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(executeScript).toHaveBeenCalledTimes(calls);
  });

  it("clears the palette when the document no longer matches", async () => {
    const document = scopeFor("a");
    const result = {
      origin: document.origin,
      href: document.href,
      generation: "a",
      collector: "c",
      revision: 1,
      scanning: false,
      observations: [{ property: "color", value: "rgb(1, 1, 1)", count: 1 }],
    };
    executeScript.mockResolvedValueOnce([{ result }]);
    executeScript.mockResolvedValue([
      { result: { ...result, href: "https://example.test/next" } },
    ]);
    const seen: string[][] = [];
    const record = (colors: string[]) => seen.push(colors);
    await act(async () =>
      root.render(<Probe document={document} enabled onRender={record} />),
    );
    expect(seen.at(-1)).toEqual(["#010101"]);
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(seen.at(-1)).toEqual([]);
  });
});
