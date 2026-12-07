import {
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from "../assets/thumbnail-queue";
import {
  createPbrMaterialSample,
  createPreviewGeometry,
  type PbrMaterialMaps,
} from "./material-preview";
import { projectTexture, type TexturePixels } from "./texture-view";

export async function renderMaterialSnapshot(
  maps: PbrMaterialMaps,
  signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  const sample = createPbrMaterialSample(maps);
  const geometry = createPreviewGeometry("sphere");
  let renderer: WebGLRenderer | undefined;
  let generator: PMREMGenerator | undefined;
  let room: RoomEnvironment | undefined;
  let environment: ReturnType<PMREMGenerator["fromScene"]> | undefined;
  try {
    renderer = new WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(1);
    renderer.setSize(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, false);
    const scene = new Scene();
    const camera = new PerspectiveCamera(
      40,
      THUMBNAIL_WIDTH / THUMBNAIL_HEIGHT,
      0.1,
      20,
    );
    camera.position.set(0, 0, 3.6);
    const light = new DirectionalLight(0xffffff, 2);
    light.position.set(3, 4, 4);
    scene.add(new Mesh(geometry, sample.material), light);
    generator = new PMREMGenerator(renderer);
    room = new RoomEnvironment();
    environment = generator.fromScene(room);
    scene.environment = environment.texture;
    signal.throwIfAborted();
    renderer.render(scene, camera);
    const canvas = renderer.domElement;
    const png = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    signal.throwIfAborted();
    if (!png || renderer.getContext().isContextLost()) {
      throw new Error("material thumbnail unavailable");
    }
    return png;
  } finally {
    environment?.dispose();
    room?.dispose();
    generator?.dispose();
    geometry.dispose();
    sample.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
  }
}

/** A bounded image of the actual source maps, not a fabricated material. */
export async function renderMaterialTextureFallback(
  textures: readonly TexturePixels[],
  signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  const items = textures.slice(0, 4);
  if (!items.length) throw new Error("material maps unavailable");
  const target = new OffscreenCanvas(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
  const output = target.getContext("2d");
  if (!output) throw new Error("material canvas unavailable");
  try {
    const cols = items.length === 1 ? 1 : 2;
    const rows = Math.ceil(items.length / cols);
    for (const [index, texture] of items.entries()) {
      const source = new OffscreenCanvas(texture.width, texture.height);
      try {
        const ctx = source.getContext("2d");
        if (!ctx) throw new Error("material canvas unavailable");
        ctx.putImageData(
          new ImageData(
            projectTexture(texture, "rgb", 0),
            texture.width,
            texture.height,
          ),
          0,
          0,
        );
        const cellWidth = THUMBNAIL_WIDTH / cols;
        const cellHeight = THUMBNAIL_HEIGHT / rows;
        const scale = Math.min(
          cellWidth / texture.width,
          cellHeight / texture.height,
        );
        const width = Math.max(1, Math.floor(texture.width * scale));
        const height = Math.max(1, Math.floor(texture.height * scale));
        output.drawImage(
          source,
          (index % cols) * cellWidth + (cellWidth - width) / 2,
          Math.floor(index / cols) * cellHeight + (cellHeight - height) / 2,
          width,
          height,
        );
      } finally {
        source.width = source.height = 0;
      }
    }
    const png = await target.convertToBlob({ type: "image/png" });
    signal.throwIfAborted();
    return png;
  } finally {
    target.width = target.height = 0;
  }
}
