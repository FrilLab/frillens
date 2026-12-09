import { Box, ChevronDown, ChevronUp, LoaderCircle } from "lucide-react";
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
  beforeModelRender,
  onModelSnapshot,
  showTextureInspector = true,
}: {
  value: AdvancedPreview;
  name: string;
  loadModel?: (() => void) | undefined;
  loadingModel: boolean;
  beforeModelRender?: (() => Promise<void>) | undefined;
  onModelSnapshot?: ((png: Blob) => void) | undefined;
  showTextureInspector?: boolean;
}) {
  const [show, setShow] = useState(false);
  const modelOpen = value.kind === "model" && show && Boolean(value.blob);
  const msg = chrome.i18n.getMessage;
  return (
    <Suspense fallback={<p role="status">{msg("previewLoading")}</p>}>
      {value.kind === "font" && <LocalFont {...value} />}
      {value.kind === "model" && (
        <>
          {(value.blob || loadModel) && (
            <Button
              type="button"
              variant="outline"
              className="relative h-9 w-full shrink-0 border-[#1186ce] bg-[#1186ce]/10 px-8 text-foreground hover:bg-[#1186ce]/20 hover:text-foreground"
              aria-expanded={modelOpen}
              aria-busy={loadingModel}
              disabled={loadingModel}
              onClick={() => {
                if (!value.blob) {
                  setShow(true);
                  loadModel?.();
                } else setShow(!show);
              }}
            >
              {loadingModel ? (
                <LoaderCircle
                  size={16}
                  className="shrink-0 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Box
                  size={16}
                  className="shrink-0 text-[#856000] dark:text-[#ffcd49]"
                  aria-hidden="true"
                />
              )}
              {msg(
                loadingModel
                  ? "previewLoading"
                  : modelOpen
                    ? "modelViewerClose"
                    : "modelViewerOpen",
              )}
              {modelOpen ? (
                <ChevronUp
                  size={14}
                  className="absolute right-2"
                  aria-hidden="true"
                />
              ) : (
                <ChevronDown
                  size={14}
                  className="absolute right-2"
                  aria-hidden="true"
                />
              )}
            </Button>
          )}
          {value.blob && show && (
            <InteractiveModel
              blob={value.blob}
              format={value.format}
              beforeRender={beforeModelRender}
              onSnapshot={onModelSnapshot}
            />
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
