import { lazy, Suspense, useState } from "react";
import type { FontDetails } from "../../types/font";
import type {
  ModelDetails as ModelMetadata,
  TextureMetadata,
} from "../../types/model";
import { Button } from "../ui/button";
import { ModelDetails, TextureDetails } from "./model-details";

const InteractiveModel = lazy(() => import("./model-viewer"));
const LocalFont = lazy(() => import("./font-preview"));
const InteractiveTexture = lazy(() => import("./texture-viewer"));

export type AdvancedPreview =
  | {
      kind: "model";
      details: ModelMetadata;
      blob?: Blob;
      format: "glb" | "gltf";
    }
  | { kind: "font"; details: FontDetails; blob: Blob }
  | { kind: "texture"; details: TextureMetadata; blob: Blob };

export function AdvancedAssetPreview({
  value,
  name,
  expanded,
}: {
  value: AdvancedPreview;
  name: string;
  expanded: boolean;
}) {
  const [show, setShow] = useState(false);
  const msg = chrome.i18n.getMessage;
  return (
    <Suspense fallback={<p role="status">{msg("previewLoading")}</p>}>
      {value.kind === "font" && <LocalFont {...value} />}
      {value.kind === "model" && (
        <>
          {value.blob && expanded && (
            <Button
              size="sm"
              variant="outline"
              aria-pressed={show}
              onClick={() => setShow(!show)}
            >
              {msg("modelViewerTitle")}
            </Button>
          )}
          {value.blob && expanded && show && (
            <InteractiveModel blob={value.blob} format={value.format} />
          )}
          <ModelDetails details={value.details} />
        </>
      )}
      {value.kind === "texture" && (
        <>
          <TextureDetails texture={value.details} />
          {!show && (
            <Button size="sm" variant="outline" onClick={() => setShow(true)}>
              {msg("textureViewerTitle")}
            </Button>
          )}
          {show && (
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
