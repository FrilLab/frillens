import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quickObserver } from "../lib/assets/quick-observer";
import { colorCollector } from "../lib/colors/color-collector";
import { parseColorSnapshot } from "../lib/colors/color-session";
import { buildPalette } from "../lib/colors/palette";

const origin = "https://example.test";
const HIDDEN = "rgba(0, 0, 0, 0)";
type Scope = typeof globalThis & {
  __frillensQuickObservationV1?: { generation: string };
  __frillensColorsV1?: { elements: number; workMs: number };
};
const scope = globalThis as Scope;

describe("in-page color collector", () => {
  let dom: JSDOM;
  let styleReads = 0;
  /** Declared styles by `#id` or `#id::before`; inline style wins. */
  let sheet: Record<string, Record<string, string>> = {};

  /** Deterministic cascade: jsdom has no pseudo-elements or SVG paint. */
  function computed(element: Element, pseudo?: string | null) {
    styleReads++;
    const inherited = new Set(["color", "text-shadow", "visibility", "fill"]);
    const defaults: Record<string, string> = {
      color: "rgb(0, 0, 0)",
      display: element.isConnected ? "block" : "",
      visibility: "visible",
      fill: "rgb(0, 0, 0)",
      stroke: "none",
      "stroke-width": "1px",
      "background-color": HIDDEN,
      "background-image": "none",
      "text-shadow": "none",
      "box-shadow": "none",
      "text-decoration-line": "none",
      "outline-style": "none",
      content: pseudo ? "none" : "normal",
    };
    const own = (node: Element, name: string) =>
      (node as HTMLElement).style?.getPropertyValue(name) ||
      sheet[`#${node.id}`]?.[name];
    return {
      getPropertyValue(name: string) {
        if (pseudo) {
          const value = sheet[`#${element.id}${pseudo}`]?.[name];
          if (value) return value;
          return inherited.has(name)
            ? computed(element).getPropertyValue(name)
            : (defaults[name] ?? "");
        }
        for (
          let node: Element | null = element;
          node;
          node = inherited.has(name)
            ? (node.parentElement ??
              (node.getRootNode() as ShadowRoot).host ??
              null)
            : null
        ) {
          const value = own(node, name);
          if (value) return value;
        }
        return defaults[name] ?? "";
      },
    } as CSSStyleDeclaration;
  }

  function install(html: string) {
    dom = new JSDOM(html, { url: `${origin}/` });
    dom.window.getComputedStyle = ((element: Element, pseudo?: string) =>
      computed(element, pseudo)) as typeof getComputedStyle;
    for (const key of [
      "window",
      "document",
      "location",
      "NodeFilter",
      "Element",
      "HTMLImageElement",
      "HTMLVideoElement",
      "MutationObserver",
    ] as const)
      vi.stubGlobal(key, key === "window" ? dom.window : dom.window[key]);
    vi.stubGlobal("PerformanceObserver", undefined);
    expect(quickObserver("start", origin)).toBe(true);
  }

  const generation = () =>
    scope.__frillensQuickObservationV1?.generation ?? "missing";
  const read = () => colorCollector(origin, generation());
  function palette() {
    const result = read();
    if (!result) throw new Error("no snapshot");
    return Object.fromEntries(
      buildPalette(parseColorSnapshot(result)).colors.map((color) => [
        color.css,
        `${color.usageCount} ${color.properties.join(",")}`,
      ]),
    );
  }
  /** Renew the lease like a polling view while timers advance. */
  async function settle(ms = 6000) {
    for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      read();
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    styleReads = 0;
    sheet = {};
  });
  afterEach(() => {
    quickObserver("stop", origin);
    dom.window.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("counts painted properties, not inherited or initial values", async () => {
    install(
      `<main style="color: rgb(1, 1, 1)"><div><p>Text</p><p>More</p></div>
       <div id="box"></div><input id="field"></main>`,
    );
    sheet["#box"] = {
      "background-color": "rgb(2, 2, 2)",
      "outline-style": "solid",
      "outline-width": "0px",
      "outline-color": "rgb(9, 9, 9)",
      ...Object.fromEntries(
        ["top", "right", "bottom", "left"].flatMap((side) => [
          [`border-${side}-width`, "1px"],
          [`border-${side}-style`, "solid"],
          [`border-${side}-color`, "rgb(3, 3, 3)"],
        ]),
      ),
    };
    await settle();
    expect(palette()).toEqual({
      "#010101": "3 color",
      "#020202": "1 background-color",
      "#030303": "1 border-color",
    });
  });

  it("reads pseudo-elements, gradients, shadows and SVG paint", async () => {
    install(
      `<div id="card">x</div><svg id="icon"><defs><path id="unused"/></defs>
       <path id="shape"/><line id="line"/></svg>`,
    );
    sheet["#card"] = {
      color: "rgb(1, 1, 1)",
      "background-image":
        'url("https://secret.test/a.png?token=1"), linear-gradient(rgb(4, 4, 4), rgb(5, 5, 5))',
      "box-shadow": "rgb(6, 6, 6) 0px 1px 2px 0px",
      "text-decoration-line": "underline",
      "text-decoration-color": "rgb(7, 7, 7)",
    };
    sheet["#card::before"] = {
      content: '"label"',
      color: "rgb(8, 8, 8)",
      "background-color": "rgb(10, 10, 10)",
    };
    sheet["#card::after"] = { content: '""', color: "rgb(11, 11, 11)" };
    sheet["#unused"] = { fill: "rgb(12, 12, 12)" };
    sheet["#shape"] = { fill: "rgb(13, 13, 13)", stroke: "rgb(14, 14, 14)" };
    sheet["#line"] = { stroke: "rgb(15, 15, 15)" };
    await settle();
    expect(palette()).toEqual({
      "#010101": "1 color",
      "#040404": "1 background-image",
      "#050505": "1 background-image",
      "#060606": "1 box-shadow",
      "#070707": "1 text-decoration-color",
      "#080808": "1 color",
      "#0a0a0a": "1 background-color",
      "#0d0d0d": "1 fill",
      "#0e0e0e": "1 stroke",
      "#0f0f0f": "1 stroke",
    });
    // Source URLs, generated text and page text never leave the document.
    const raw = JSON.stringify(read());
    expect(raw).not.toMatch(/secret|token|label/);
  });

  it("does not add up repeated reads or unrelated mutations", async () => {
    install('<p id="a" style="color: rgb(1, 1, 1)">Text</p>');
    await settle();
    const first = read();
    for (let index = 0; index < 5; index++) {
      document.getElementById("a")?.setAttribute("data-tick", String(index));
      await settle(2000);
    }
    expect(palette()).toEqual({ "#010101": "1 color" });
    const unchanged = colorCollector(origin, generation(), {
      collector: first?.collector ?? "",
      revision: first?.revision ?? -1,
    });
    expect(unchanged?.revision).toBe(first?.revision);
    expect(unchanged).not.toHaveProperty("observations");
  });

  it("tracks inserted, modified, hidden and removed elements", async () => {
    install('<main id="main"><p style="color: rgb(1, 1, 1)">Text</p></main>');
    await settle();
    const section = document.createElement("section");
    section.innerHTML = '<b style="color: rgb(2, 2, 2)">A</b><i id="i">B</i>';
    document.getElementById("main")?.append(section);
    await settle();
    expect(palette()).toEqual({
      "#010101": "1 color",
      "#020202": "1 color",
      "#000000": "1 color",
    });
    document.getElementById("i")?.setAttribute("style", "color: rgb(3, 3, 3)");
    await settle();
    expect(palette()).toMatchObject({ "#030303": "1 color" });
    expect(palette()).not.toHaveProperty("#000000");
    section.style.display = "none";
    await settle();
    expect(palette()).toEqual({ "#010101": "1 color" });
    section.style.display = "";
    await settle();
    expect(Object.keys(palette())).toHaveLength(3);
    section.remove();
    await settle();
    expect(palette()).toEqual({ "#010101": "1 color" });
  });

  it("ignores changes inside a subtree that is not rendered", async () => {
    install(
      '<div style="display: none"><p id="a" style="color: rgb(1, 1, 1)">x</p></div>',
    );
    await settle();
    document.getElementById("a")?.setAttribute("style", "color: rgb(2, 2, 2)");
    await settle();
    expect(palette()).toEqual({});
  });

  it("reads open shadow roots and reacts to their mutations", async () => {
    install('<div id="open"></div><div id="closed"></div>');
    const open = document
      .getElementById("open")
      ?.attachShadow({ mode: "open" });
    const closed = document
      .getElementById("closed")
      ?.attachShadow({ mode: "closed" });
    if (!open || !closed) throw new Error("shadow roots");
    open.innerHTML = '<p id="s" style="color: rgb(1, 1, 1)">x</p>';
    closed.innerHTML = '<p style="color: rgb(9, 9, 9)">x</p>';
    await settle();
    expect(palette()).toEqual({ "#010101": "1 color" });
    open.querySelector("p")?.setAttribute("style", "color: rgb(2, 2, 2)");
    await settle();
    expect(palette()).toEqual({ "#020202": "1 color" });
  });

  it("re-reads the document after a root theme change", async () => {
    install('<p id="a">Text</p>');
    sheet["#a"] = { color: "rgb(1, 1, 1)" };
    await settle();
    sheet["#a"] = { color: "rgb(250, 250, 250)" };
    document.documentElement.className = "dark";
    await settle();
    expect(palette()).toEqual({ "#fafafa": "1 color" });
  });

  it("survives form controls that shadow element properties", async () => {
    install(
      '<form><input name="children"><input name="localName"><p style="color: rgb(1, 1, 1)">x</p></form><p style="color: rgb(2, 2, 2)">y</p>',
    );
    await settle();
    expect(palette()).toMatchObject({
      "#010101": "1 color",
      "#020202": "1 color",
    });
  });

  it("starts over after an SPA route change", async () => {
    install('<p style="color: rgb(1, 1, 1)">x</p>');
    await settle();
    const first = read();
    dom.window.history.pushState({}, "", "/next");
    document.body.innerHTML = '<p style="color: rgb(2, 2, 2)">y</p>';
    const next = read();
    expect(next?.collector).not.toBe(first?.collector);
    expect(next?.href).toBe(`${origin}/next`);
    await settle();
    expect(palette()).toEqual({ "#020202": "1 color" });
  });

  it("runs only inside the current authorized observation", async () => {
    install('<p style="color: rgb(1, 1, 1)">x</p>');
    expect(colorCollector("https://other.test", generation())).toBeNull();
    expect(colorCollector(origin, "stale")).toBeNull();
    expect(scope.__frillensColorsV1).toBeUndefined();
    await settle();
    expect(scope.__frillensColorsV1).toBeDefined();
    const previous = generation();
    quickObserver("stop", origin);
    expect(scope.__frillensColorsV1).toBeUndefined();
    expect(colorCollector(origin, previous)).toBeNull();
    const reads = styleReads;
    document.body.append(document.createElement("p"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(styleReads).toBe(reads);
  });

  it("releases all state when no view reads it", async () => {
    install('<p style="color: rgb(1, 1, 1)">x</p>');
    await settle();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(scope.__frillensColorsV1).toBeUndefined();
    expect(scope.__frillensQuickObservationV1).toBeDefined();
    await settle();
    expect(palette()).toEqual({ "#010101": "1 color" });
  });

  it("updates a large document without re-reading all of it", async () => {
    install(
      `<main>${Array.from({ length: 3000 }, (_, i) => `<p id="p${i}" style="color: rgb(${i % 50}, 0, 0)">x</p>`).join("")}</main>`,
    );
    await settle(20_000);
    expect(Object.keys(palette())).toHaveLength(50);
    expect(scope.__frillensColorsV1?.elements).toBe(3004);
    // One pass: each element and its two pseudo-elements, despite polling.
    expect(styleReads).toBeLessThan(3004 * 3 + 100);
    const reads = styleReads;
    document.getElementById("p1")?.setAttribute("style", "color: rgb(0, 9, 0)");
    await settle(20_000);
    expect(palette()).toHaveProperty("#000900", "1 color");
    expect(styleReads - reads).toBeLessThan(50);
  }, 30_000);
});
