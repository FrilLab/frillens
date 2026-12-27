import {
  type Box3,
  DirectionalLight,
  type PerspectiveCamera,
  PMREMGenerator,
  type Scene,
  type Texture,
  Vector3,
  type WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

/** Shared three-quarter view, so a card and its 3D view show the same side. */
export const STUDIO_VIEW = new Vector3(1, 0.65, 1).normalize();

/**
 * Generated image-based lighting. Metallic surfaces only reflect their
 * surroundings and render black under punctual lights alone. The room is
 * procedural geometry: no HDR file is packaged or requested.
 */
export function createStudioEnvironment(renderer: WebGLRenderer) {
  const generator = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  try {
    return generator.fromScene(room);
  } finally {
    room.dispose();
    generator.dispose();
  }
}

/**
 * Light a scene for inspection. With neutral tone mapping, these intensities
 * keep a matte surface within a few levels of its authored base color, and the
 * soft key keeps form readable on rough, untextured surfaces.
 */
export function applyStudioLighting(scene: Scene, environment: Texture) {
  scene.environment = environment;
  scene.environmentIntensity = 0.6;
  const key = new DirectionalLight(0xffffff, 0.6);
  key.position.set(3, 5, 4);
  scene.add(key);
}

/** Distance at which every corner of the box fits the camera frustum. */
export function fitDistance(
  bounds: Box3,
  center: Vector3,
  direction: Vector3,
  fov: number,
  aspect: number,
  margin = 1.18,
) {
  const right = new Vector3(0, 1, 0).cross(direction).normalize();
  const up = new Vector3().crossVectors(direction, right);
  const vertical = Math.tan((fov * Math.PI) / 360);
  const corner = new Vector3();
  let distance = bounds.getSize(corner).length() / 2;
  for (const x of [bounds.min.x, bounds.max.x])
    for (const y of [bounds.min.y, bounds.max.y])
      for (const z of [bounds.min.z, bounds.max.z]) {
        corner.set(x, y, z).sub(center);
        const fit = Math.max(
          Math.abs(corner.dot(up)) / vertical,
          Math.abs(corner.dot(right)) / (vertical * Math.max(0.1, aspect)),
        );
        distance = Math.max(distance, corner.dot(direction) + fit * margin);
      }
  return distance;
}

/**
 * Fit the clip planes to the orbit distance. A fixed range wide enough for
 * every zoom level leaves too little depth precision and surfaces flicker.
 */
export function updateClipPlanes(
  camera: PerspectiveCamera,
  distance: number,
  size: number,
) {
  // Twice the bounds covers the floor grid and animated poses.
  const reach = size * 2;
  camera.near = Math.max(distance - reach, distance / 500);
  camera.far = distance + reach;
  camera.updateProjectionMatrix();
}
