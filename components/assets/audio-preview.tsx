export function AudioPreview({
  src,
  onError,
}: {
  src: string;
  onError: () => void;
}) {
  function stop(audio: HTMLAudioElement) {
    audio.removeAttribute("src");
    audio.load();
    onError();
  }

  return (
    // biome-ignore lint/a11y/useMediaCaption: The inspected file has no supplied caption tracks.
    <audio
      src={src}
      aria-label={chrome.i18n.getMessage("previewTitle")}
      controls
      controlsList="nodownload"
      preload="metadata"
      className="w-full"
      onLoadedMetadata={({ currentTarget: audio }) => {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0)
          stop(audio);
      }}
      onEncrypted={({ currentTarget: audio }) => stop(audio)}
      onError={onError}
    />
  );
}
