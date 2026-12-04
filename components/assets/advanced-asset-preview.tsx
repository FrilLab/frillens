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
  showTextureInspector = true,
}: {
  value: AdvancedPreview;
  name: string;
  loadModel?: (() => void) | undefined;
  loadingModel: boolean;
  beforeModelRender?: (() => Promise<void>) | undefined;
  showTextureInspector?: boolean;
}) {
  const [show, setShow] = useState(false);
  const msg = chrome.i18n.getMessage;
  return (
    <Suspense fallback={<p role="status">{msg("previewLoading")}</p>}>
      {value.kind === "font" && <LocalFont {...value} />}
      {value.kind === "model" && (
        <>
          {(value.blob || loadModel) && (
            <Button
              size="sm"
              variant="outline"
              aria-pressed={show && Boolean(value.blob)}
              disabled={loadingModel}
              onClick={() => {
                if (!value.blob) {
                  setShow(true);
                  loadModel?.();
                } else setShow(!show);
              }}
            >
              {msg("modelViewerTitle")}
            </Button>
          )}
          {value.blob && show && (
            <InteractiveModel
              blob={value.blob}
              format={value.format}
              beforeRender={beforeModelRender}
            />
          )}
          <ModelDetails details={value.details} />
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
