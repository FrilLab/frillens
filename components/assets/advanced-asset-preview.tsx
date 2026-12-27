import { Box, ChevronDown } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import type { AdvancedPreview } from "../../lib/assets/advanced-inspection";
import { Button } from "../ui/button";
import { ModelDetails, TextureDetails } from "./model-details";

const InteractiveModel = lazy(() => import("./model-viewer"));
const LocalFont = lazy(() => import("./font-preview"));
const InteractiveTexture = lazy(() => import("./texture-viewer"));

export function AdvancedAssetPreview({
  value,
  name,
  loadModel,
  loadingModel,
  openModel = false,
  beforeModelRender,
  onModelSnapshot,
  showTextureInspector = true,
}: {
  value: AdvancedPreview;
  name: string;
  loadModel?: (() => void) | undefined;
  loadingModel: boolean;
  /** Show the model at once after its load progress was already visible. */
  openModel?: boolean;
  beforeModelRender?: (() => Promise<void>) | undefined;
  onModelSnapshot?: ((png: Blob) => void) | undefined;
  showTextureInspector?: boolean;
}) {
  const [show, setShow] = useState(openModel);
  const modelOpen = value.kind === "model" && show && Boolean(value.blob);
  const msg = chrome.i18n.getMessage;
  return (
    <Suspense fallback={<p role="status">{msg("previewLoading")}</p>}>
      {value.kind === "font" && <LocalFont {...value} />}
      {value.kind === "model" && (
        <>
          {(value.blob || loadModel) && !modelOpen && !loadingModel && (
            <Button
              type="button"
              variant="outline"
              className="relative h-9 w-full shrink-0 border-[#1186ce]/50 bg-[#1186ce]/10 px-8 font-medium text-foreground hover:bg-[#1186ce]/15 hover:text-foreground dark:border-[#1186ce]/60 dark:bg-[#1186ce]/15 dark:hover:bg-[#1186ce]/25"
              aria-expanded={false}
              onClick={() => {
                if (!value.blob) {
                  setShow(true);
                  loadModel?.();
                } else setShow(true);
              }}
            >
              <Box
                size={16}
                className="shrink-0 text-[#1186ce] dark:text-[#5cc0ff]"
                aria-hidden="true"
              />
              {msg("modelViewerOpen")}
              <ChevronDown
                size={14}
                className="absolute right-2.5 text-muted"
                aria-hidden="true"
              />
            </Button>
          )}
          {value.blob && show && (
            <InteractiveModel
              blob={value.blob}
              format={value.format}
              prepared={value.sourceBytes !== undefined}
              texturesReduced={value.texturesReduced}
              beforeRender={beforeModelRender}
              onSnapshot={onModelSnapshot}
              onClose={() => setShow(false)}
            />
          )}
          {value.previewUnavailable && (
            <p role="status" className="text-xs text-muted">
              {msg("modelViewer_budget")}
            </p>
          )}
          {value.reduced && (
            <p className="text-xs text-[#1186ce]">
              {msg("modelReducedDetailNotice")}
            </p>
          )}
          <ModelDetails
            details={value.details}
            hasPreview={Boolean(value.blob)}
          />
        </>
      )}
      {value.kind === "texture" && (
        <>
          <TextureDetails texture={value.details} />
          {showTextureInspector && !show && (
            <Button size="sm" variant="outline" onClick={() => setShow(true)}>
              {msg("textureViewerTitle")}
            </Button>
          )}
          {showTextureInspector && show && (
            <InteractiveTexture
              blob={value.blob}
              name={name}
              onClose={() => setShow(false)}
            />
          )}
        </>
      )}
    </Suspense>
  );
}
