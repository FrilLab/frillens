import { CircleHelp } from "lucide-react";
import { useState } from "react";
import { AssetExplorer } from "./assets/asset-explorer";
import { ElementInspector } from "./elements/element-inspector";
import { GpuInspector } from "./gpu/gpu-inspector";
import { MotionInspector } from "./motion/motion-inspector";
import { ShaderInspector } from "./shaders/shader-inspector";
import { Button } from "./ui/button";

export function Panel() {
  const [view, setView] = useState<
    "assets" | "elements" | "motion" | "shaders" | "gpu"
  >("assets");
  const msg = (key: string) => chrome.i18n.getMessage(key);
  const helpKeys = {
    assets: ["inspectionHint", "assetCoverageHint", "exportNotice"],
    elements: ["elementHint", "elementNotice"],
    motion: ["motionHint", "motionNotice"],
    shaders: ["shaderHint", "shaderNotice"],
    gpu: ["gpuHint", "gpuNotice"],
  }[view];

  return (
    <main className="mx-auto max-w-7xl space-y-4 p-3 sm:p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-base font-semibold">
          <span className="text-[#1186ce]">Fril</span>Lens
        </h1>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7 text-muted"
          aria-label={msg("popupHelp")}
          wideTooltip
          tooltip={helpKeys.map(msg).join("\n\n")}
        >
          <CircleHelp size={15} aria-hidden="true" />
        </Button>
      </header>
      <nav className="flex flex-wrap gap-1 border-b border-border pb-2">
        <Button
          type="button"
          size="sm"
          variant={view === "assets" ? "default" : "ghost"}
          aria-pressed={view === "assets"}
          onClick={() => setView("assets")}
        >
          {chrome.i18n.getMessage("assetExplorerTitle")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={view === "elements" ? "default" : "ghost"}
          aria-pressed={view === "elements"}
          onClick={() => setView("elements")}
        >
          {chrome.i18n.getMessage("elementTitle")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={view === "motion" ? "default" : "ghost"}
          aria-pressed={view === "motion"}
          onClick={() => setView("motion")}
        >
          {chrome.i18n.getMessage("motionTitle")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={view === "shaders" ? "default" : "ghost"}
          aria-pressed={view === "shaders"}
          onClick={() => setView("shaders")}
        >
          {chrome.i18n.getMessage("shaderTitle")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={view === "gpu" ? "default" : "ghost"}
          aria-pressed={view === "gpu"}
          onClick={() => setView("gpu")}
        >
          {chrome.i18n.getMessage("gpuTitle")}
        </Button>
      </nav>
      {view === "assets" ? (
        <AssetExplorer />
      ) : view === "elements" ? (
        <ElementInspector />
      ) : view === "motion" ? (
        <MotionInspector />
      ) : view === "shaders" ? (
        <ShaderInspector />
      ) : (
        <GpuInspector />
      )}
    </main>
  );
}
