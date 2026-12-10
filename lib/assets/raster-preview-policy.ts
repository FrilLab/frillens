// This is a native compressed-input admission budget, not a download limit.
// A disk-backed Blob avoids a whole-source JS allocation, but the browser
// decoder may still buffer encoded data and full-resolution pixels.
export const MAX_DISK_RASTER_BYTES = 256 * 1024 * 1024;
export const MAX_DISK_RASTER_PREVIEW_BYTES = 5 * 1024 * 1024;
export const DISK_RASTER_THUMBNAIL_EDGE = 180;
export const DISK_RASTER_DETAIL_EDGE = 1024;
export const DISK_RASTER_WORKING_BYTES = 8 * 1024 * 1024;

export interface DiskRasterPreview {
  blob: Blob;
  sourceBytes: number;
  sourceWidth: number;
  sourceHeight: number;
  frames: number;
  previewWidth: number;
  previewHeight: number;
}

export type IsolatedRasterPreview = Blob | DiskRasterPreview;

export function reducedRasterSize(width: number, height: number, edge: number) {
  const ratio = Math.min(1, edge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}
