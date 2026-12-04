const COLOR_ICONS = {
  16: "/icon/icon-16.png",
  32: "/icon/icon-32.png",
};

// Decode only packaged icons. OffscreenCanvas is a transient drawing surface,
// not an offscreen document or a persistent background page.
let grayscale: Promise<Record<number, ImageData>> | undefined;

async function grayscaleIcons(): Promise<Record<number, ImageData>> {
  grayscale ??= (async () => {
    const icons: Record<number, ImageData> = {};
    for (const size of [16, 32] as const) {
      const response = await fetch(chrome.runtime.getURL(COLOR_ICONS[size]));
      if (!response.ok) throw new Error("icon unavailable");
      const bitmap = await createImageBitmap(await response.blob());
      try {
        const canvas = new OffscreenCanvas(size, size);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("icon canvas unavailable");
        ctx.drawImage(bitmap, 0, 0, size, size);
        const pixels = ctx.getImageData(0, 0, size, size);
        for (let i = 0; i < pixels.data.length; i += 4) {
          const gray = Math.round(
            (pixels.data[i] ?? 0) * 0.299 +
              (pixels.data[i + 1] ?? 0) * 0.587 +
              (pixels.data[i + 2] ?? 0) * 0.114,
          );
          pixels.data[i] = gray;
          pixels.data[i + 1] = gray;
          pixels.data[i + 2] = gray;
        }
        icons[size] = pixels;
      } finally {
        bitmap.close();
      }
    }
    return icons;
  })().catch((error: unknown) => {
    grayscale = undefined;
    throw error;
  });
  return grayscale;
}

/** A cosmetic indicator of the committed tab-scoped detection state. */
export async function setQuickActionIcon(
  tabId?: number,
  enabled = false,
): Promise<void> {
  try {
    const target = tabId === undefined ? {} : { tabId };
    if (enabled) {
      await chrome.action.setIcon({ ...target, path: COLOR_ICONS });
    } else {
      await chrome.action.setIcon({
        ...target,
        imageData: await grayscaleIcons(),
      });
    }
  } catch {
    // Icon rendering failures must never affect detection or permissions.
  }
}
