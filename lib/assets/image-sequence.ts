import type { Asset } from "../../types/asset";
import type {
  ImageSequence,
  SequenceFormat,
  SequenceSource,
} from "../../types/image-sequence";
import { assetTrust } from "./asset-trust";
import { isWithinRasterBounds, parseRasterDimensions } from "./dimensions";
import { imageFormat } from "./local";
import { MAX_ASSET_BYTES, sanitizeLeafFilename } from "./resource";
import { matchesRasterSignature } from "./signatures";

export function isSequenceFormat(
  format: Asset["format"],
): format is SequenceFormat {
  return format === "png" || format === "jpeg" || format === "webp";
}

export function eligibleSequenceAsset(asset: Asset) {
  return (
    asset.category === "image" &&
    isSequenceFormat(asset.format) &&
    asset.animated !== true &&
    assetTrust(asset) === "verified"
  );
}

// A bounded complete chunk walk rules out APNG or animated WebP even when
// their animation metadata is beyond the generic dimension parser's prefix.
function staticContainer(bytes: Uint8Array, format: SequenceFormat) {
  if (format === "jpeg") return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  const png = format === "png";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = png ? 8 : 12;
  if (
    !png &&
    (bytes.length < 12 || view.getUint32(4, true) !== bytes.length - 8)
  )
    return false;
  for (let chunks = 0; offset + 8 <= bytes.length && chunks < 4096; chunks++) {
    const tag = view.getUint32(offset + (png ? 4 : 0), false);
    const length = view.getUint32(offset + (png ? 0 : 4), !png);
    const next = offset + (png ? 12 : 8) + length + (png ? 0 : length % 2);
    if (next > bytes.length) return false;
    // acTL / fcTL / fdAT / ANIM / ANMF
    if (
      [0x6163544c, 0x6663544c, 0x66644154, 0x414e494d, 0x414e4d46].includes(tag)
    )
      return false;
    if (png && tag === 0x49454e44) return length === 0 && next === bytes.length;
    offset = next;
  }
  return !png && offset === bytes.length;
}

export async function sequenceDimensions(blob: Blob, format: SequenceFormat) {
  if (
    imageFormat(blob.type) !== format ||
    !blob.size ||
    blob.size > MAX_ASSET_BYTES
  )
    return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const dimensions = parseRasterDimensions(bytes, format);
  return dimensions &&
    !dimensions.animated &&
    isWithinRasterBounds(dimensions) &&
    matchesRasterSignature(bytes, format) &&
    staticContainer(bytes, format)
    ? dimensions
    : null;
}

function angularStatus(
  pattern: string,
  index: number,
  values: readonly number[],
) {
  const tokens = pattern.split(/\d+/);
  const explicit =
    /(?:^|[-_ ])(?:rot(?:ate|ation)?|angle|azimuth|deg(?:rees)?)[-_ ]*$/i.test(
      tokens[index] ?? "",
    ) || /^[-_ ]*deg(?:rees)?(?:[-_. ]|$)/i.test(tokens[index + 1] ?? "");
  const positional = /^render[_-]/i.test(pattern) && tokens.length >= 5;
  if ((!explicit && !positional) || values.some((value) => value >= 360)) {
    return { kind: "sequence", completeness: "unknown" } as const;
  }
  const step = (values[1] ?? 0) - (values[0] ?? 0);
  const regular =
    step >= 1 &&
    values.every(
      (value, i) => i === 0 || value - (values[i - 1] ?? 0) === step,
    );
  const wraps = regular && step * values.length === 360;
  return {
    kind: explicit && wraps ? "rotation" : "rotation-candidate",
    completeness:
      explicit && wraps ? "complete" : wraps ? "unknown" : "partial",
  } as const;
}

export function groupImageSequences(
  sources: readonly SequenceSource[],
): ImageSequence[] {
  const groups = new Map<
    string,
    {
      source: SequenceSource;
      leaf: string;
      position: number;
      start: number;
      end: number;
      frames: ImageSequence["frames"];
    }
  >();
  for (const source of sources) {
    if (!eligibleSequenceAsset(source.asset)) continue;
    const url = URL.parse(source.url);
    if (
      !url ||
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      url.hash
    )
      continue;
    const slash = url.pathname.lastIndexOf("/");
    let leaf: string;
    try {
      leaf = decodeURIComponent(url.pathname.slice(slash + 1));
    } catch {
      continue;
    }
    const extension = /\.(?:png|jpe?g|webp)$/i.exec(leaf)?.[0];
    if (
      !extension ||
      !/\p{L}/u.test(leaf.slice(0, -extension.length)) ||
      leaf.length > 180 ||
      /[/\\]/.test(leaf)
    )
      continue;
    const numbers = [...leaf.matchAll(/\d+/g)];
    if (!numbers.length || numbers.length > 8) continue;
    for (const [position, number] of numbers.entries()) {
      const index = Number(number[0]);
      if (!Number.isSafeInteger(index)) continue;
      const start = number.index;
      const end = start + number[0].length;
      const id = JSON.stringify([
        url.origin,
        url.pathname.slice(0, slash),
        url.search,
        source.format,
        source.width,
        source.height,
        position,
        leaf.slice(0, start),
        leaf.slice(end),
      ]);
      const group = groups.get(id) ?? {
        source,
        leaf,
        position,
        start,
        end,
        frames: [],
      };
      group.frames.push({
        assetId: source.asset.id,
        ...(source.asset.revision === undefined
          ? {}
          : { revision: source.asset.revision }),
        index,
      });
      groups.set(id, group);
    }
  }
  const candidates = [...groups].filter(([, { frames }]) => frames.length >= 4);
  const appearances = new Map<number, number>();
  for (const [, { frames }] of candidates)
    for (const { assetId } of frames)
      appearances.set(assetId, (appearances.get(assetId) ?? 0) + 1);

  return candidates.flatMap(
    ([id, { source, leaf, position, start, end, frames }]) => {
      if (
        new Set(frames.map(({ index }) => index)).size !== frames.length ||
        frames.some(({ assetId }) => appearances.get(assetId) !== 1)
      )
        return [];
      frames.sort((a, b) => a.index - b.index);
      const suffix = leaf
        .slice(end, leaf.lastIndexOf("."))
        .replace(/^[-_. ]+/, "");
      const prefix = leaf.slice(0, start).replace(/[-_. ]+$/, "");
      const name = sanitizeLeafFilename(
        [prefix, suffix].filter(Boolean).join(" ") || "frames",
      );
      const { format, width, height } = source;
      return [
        {
          id,
          name,
          format,
          width,
          height,
          frames,
          ...angularStatus(
            leaf,
            position,
            frames.map(({ index }) => index),
          ),
        },
      ];
    },
  );
}
