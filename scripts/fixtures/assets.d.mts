import type { Buffer } from "node:buffer";

export type FixtureAssets = Record<string, [mime: string, bytes: Buffer]>;

export function createFixtureAssets(): {
  images: FixtureAssets;
  negatives: FixtureAssets;
  models: FixtureAssets;
};
export function makeSolidFixturePng(width: number, height: number): Buffer;
export function createSequenceFixture(): FixtureAssets;
export function createSequenceArchiveFixture(): FixtureAssets;
export function sha256(bytes: Buffer): string;
export function makeLargeFixtureGlb(
  original: Buffer,
  binSize: number,
  physicalMaterial?: boolean,
): Buffer;
export type MeshoptFixtureEncoder = (
  bytes: Uint8Array,
  count: number,
  stride: number,
  mode: "ATTRIBUTES",
  version: number,
) => Uint8Array;
export function makeMeshoptFixtureGlb(
  original: Buffer,
  encode: MeshoptFixtureEncoder,
): Buffer;

export function createCompressedFixtures(): Record<string, [string, Buffer]>;
