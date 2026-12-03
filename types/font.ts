export interface FontAxis {
  tag: string;
  min: number;
  default: number;
  max: number;
}

export interface FontDetails {
  format: "ttf" | "otf" | "woff";
  family: string;
  style: string;
  license: string;
  glyphs: number;
  weight: number;
  unitsPerEm: number;
  sampleCoverage: string;
  axes: FontAxis[];
}
