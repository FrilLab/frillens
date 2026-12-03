export interface FontAxis {
  tag: string;
  min: number;
  default: number;
  max: number;
}

export interface FontDetails {
  format: "ttf" | "otf" | "woff" | "woff2";
  family: string;
  fullName: string;
  postscript: string;
  ascent: number;
  descent: number;
  width: number;
  style: string;
  license: string;
  glyphs: number;
  weight: number;
  unitsPerEm: number;
  sampleCoverage: string;
  axes: FontAxis[];
}
