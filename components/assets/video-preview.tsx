export function VideoPreview({
  src,
  onDimensions,
  onError,
}: {
  src: string;
  onDimensions: (dimensions: string) => void;
  onError: () => void;
}) {
  return (
    // biome-ignore lint/a11y/useMediaCaption: The inspected file has no supplied caption tracks.
    <video
      src={src}
      aria-label={chrome.i18n.getMessage("previewTitle")}
      controls
      controlsList="nodownload"
      disablePictureInPicture
      playsInline
      preload="metadata"
      className="asset-preview-background max-h-80 w-full rounded-sm object-contain"
      onLoadedMetadata={({ currentTarget: video }) => {
        if (
          Number.isFinite(video.duration) &&
          video.videoWidth > 0 &&
          video.videoHeight > 0 &&
          video.videoWidth <= 16384 &&
          video.videoHeight <= 16384 &&
          video.videoWidth * video.videoHeight <= 40_000_000
        ) {
          onDimensions(`${video.videoWidth} × ${video.videoHeight}`);
        } else {
          video.removeAttribute("src");
          video.load();
          onError();
        }
      }}
      onEncrypted={({ currentTarget: video }) => {
        video.removeAttribute("src");
        video.load();
        onError();
      }}
      onError={onError}
    />
  );
}
