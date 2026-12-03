export const PREVIEW_BACKGROUNDS = [
  { value: "checkerboard", label: "previewCheckerboard" },
  { value: "white", label: "previewWhite" },
  { value: "gray", label: "previewGray" },
  { value: "black", label: "previewBlack" },
  { value: "blue", label: "previewBlue" },
  { value: "yellow", label: "previewYellow" },
] as const;

export type PreviewBackground = (typeof PREVIEW_BACKGROUNDS)[number]["value"];
