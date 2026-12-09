/** A transparent background alone is not a rendered model. */
export function hasVisibleModelPixels(pixels: Uint8Array): boolean {
  for (let offset = 3; offset < pixels.length; offset += 4) {
    if ((pixels[offset] ?? 0) > 0) return true;
  }
  return false;
}

export function hasRenderedModel(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
) {
  if (gl.isContextLost()) return false;
  const width = gl.drawingBufferWidth;
  const height = gl.drawingBufferHeight;
  if (!width || !height || width * height > 192 * 112) return false;
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(
    0,
    0,
    gl.drawingBufferWidth,
    gl.drawingBufferHeight,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixels,
  );
  return hasVisibleModelPixels(pixels);
}
