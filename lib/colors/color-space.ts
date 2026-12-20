import type { ColorSpace } from "../../types/color";

export type Triplet = readonly [number, number, number];
type Matrix = readonly [Triplet, Triplet, Triplet];

function multiply(matrix: Matrix, [x, y, z]: Triplet): Triplet {
  return [
    matrix[0][0] * x + matrix[0][1] * y + matrix[0][2] * z,
    matrix[1][0] * x + matrix[1][1] * y + matrix[1][2] * z,
    matrix[2][0] * x + matrix[2][1] * y + matrix[2][2] * z,
  ];
}

// CSS Color 4 conversion matrices (D65 unless stated otherwise).
const SRGB_TO_XYZ: Matrix = [
  [0.41239079926595934, 0.357584339383878, 0.1804807884018343],
  [0.21263900587151027, 0.715168678767756, 0.07219231536073371],
  [0.01933081871559182, 0.11919477979462598, 0.9505321522496607],
];
const XYZ_TO_SRGB: Matrix = [
  [3.2409699419045226, -1.537383177570094, -0.4986107602930034],
  [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559],
  [0.05563007969699366, -0.20397695888897652, 1.0569715142428786],
];
const P3_TO_XYZ: Matrix = [
  [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
  [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  [0, 0.04511338185890264, 1.043944368900976],
];
const A98_TO_XYZ: Matrix = [
  [0.5766690429101305, 0.1855582379065463, 0.1882286462349947],
  [0.29734497525053605, 0.6273635662554661, 0.07529145849399788],
  [0.02703136138641234, 0.07068885253582723, 0.9913375368376388],
];
const REC2020_TO_XYZ: Matrix = [
  [0.6369580483012914, 0.14461690358620832, 0.1688809751641721],
  [0.2627002120112671, 0.6779980715188708, 0.05930171646986196],
  [0, 0.028072693049087428, 1.060985057710791],
];
const PROPHOTO_TO_XYZ_D50: Matrix = [
  [0.7977666449006423, 0.13518129740053308, 0.0313477341283922],
  [0.2880748288194013, 0.711835234241873, 0.00008993693872564],
  [0, 0, 0.8251046025104602],
];
const D50_TO_D65: Matrix = [
  [0.955473421488075, -0.02309845494876471, 0.06325924320057072],
  [-0.0283697093338637, 1.0099953980813041, 0.021041441191917323],
  [0.012314014864481998, -0.020507649298898964, 1.330365926242124],
];
const XYZ_TO_LMS: Matrix = [
  [0.819022437996703, 0.3619062600528904, -0.1288737815209879],
  [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
  [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];
const LMS_TO_OKLAB: Matrix = [
  [0.210454268309314, 0.7936177747023054, -0.0040720430116193],
  [1.9779985324311684, -2.4285922420485799, 0.450593709617411],
  [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const OKLAB_TO_LMS: Matrix = [
  [1, 0.3963377773761749, 0.2158037573099136],
  [1, -0.1055613458156586, -0.0638541728258133],
  [1, -0.0894841775298119, -1.2914855480194092],
];
const LMS_TO_XYZ: Matrix = [
  [1.2268798758459243, -0.5578149944602171, 0.2813910456659647],
  [-0.0405757452148008, 1.112286803280317, -0.0717110580655164],
  [-0.0763729366746601, -0.4214933324022432, 1.5869240198367816],
];

const map = ([a, b, c]: Triplet, fn: (value: number) => number): Triplet => [
  fn(a),
  fn(b),
  fn(c),
];

/** Extended transfer functions preserve out-of-gamut (negative) channels. */
function srgbToLinear(value: number): number {
  const abs = Math.abs(value);
  return abs <= 0.04045
    ? value / 12.92
    : Math.sign(value) * ((abs + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value: number): number {
  const abs = Math.abs(value);
  return abs > 0.0031308
    ? Math.sign(value) * (1.055 * abs ** (1 / 2.4) - 0.055)
    : 12.92 * value;
}

function rec2020ToLinear(value: number): number {
  const alpha = 1.09929682680944;
  const beta = 0.018053968510807;
  const abs = Math.abs(value);
  return abs < beta * 4.5
    ? value / 4.5
    : Math.sign(value) * ((abs + alpha - 1) / alpha) ** (1 / 0.45);
}

const powerToLinear = (exponent: number) => (value: number) =>
  Math.sign(value) * Math.abs(value) ** exponent;

function prophotoToLinear(value: number): number {
  return Math.abs(value) <= 16 / 512 ? value / 16 : powerToLinear(1.8)(value);
}

function polarToRectangular([l, chroma, hue]: Triplet): Triplet {
  const radians = (hue * Math.PI) / 180;
  return [l, chroma * Math.cos(radians), chroma * Math.sin(radians)];
}

function labToXyz([l, a, b]: Triplet): Triplet {
  const kappa = 24389 / 27;
  const epsilon = 216 / 24389;
  const fy = (l + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const inverse = (f: number) =>
    f ** 3 > epsilon ? f ** 3 : (116 * f - 16) / kappa;
  return multiply(D50_TO_D65, [
    inverse(fx) * (0.3457 / 0.3585),
    l > kappa * epsilon ? fy ** 3 : l / kappa,
    inverse(fz) * ((1 - 0.3457 - 0.3585) / 0.3585),
  ]);
}

function oklabToXyz(lab: Triplet): Triplet {
  return multiply(
    LMS_TO_XYZ,
    map(multiply(OKLAB_TO_LMS, lab), (value) => value ** 3),
  );
}

export function toXyz(space: ColorSpace, channels: Triplet): Triplet {
  switch (space) {
    case "srgb":
      return multiply(SRGB_TO_XYZ, map(channels, srgbToLinear));
    case "srgb-linear":
      return multiply(SRGB_TO_XYZ, channels);
    case "display-p3":
      return multiply(P3_TO_XYZ, map(channels, srgbToLinear));
    case "a98-rgb":
      return multiply(A98_TO_XYZ, map(channels, powerToLinear(563 / 256)));
    case "prophoto-rgb":
      return multiply(
        D50_TO_D65,
        multiply(PROPHOTO_TO_XYZ_D50, map(channels, prophotoToLinear)),
      );
    case "rec2020":
      return multiply(REC2020_TO_XYZ, map(channels, rec2020ToLinear));
    case "xyz-d50":
      return multiply(D50_TO_D65, channels);
    case "xyz-d65":
      return channels;
    case "lab":
      return labToXyz(channels);
    case "lch":
      return labToXyz(polarToRectangular(channels));
    case "oklab":
      return oklabToXyz(channels);
    case "oklch":
      return oklabToXyz(polarToRectangular(channels));
  }
}

/** Gamma-encoded sRGB; channels outside 0–1 are outside the sRGB gamut. */
export function xyzToSrgb(xyz: Triplet): Triplet {
  return map(multiply(XYZ_TO_SRGB, xyz), linearToSrgb);
}

export function xyzToOklab(xyz: Triplet): Triplet {
  return multiply(LMS_TO_OKLAB, map(multiply(XYZ_TO_LMS, xyz), Math.cbrt));
}

export function hslToRgb([hue, saturation, lightness]: Triplet): Triplet {
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const a = saturation * Math.min(lightness, 1 - lightness);
    return lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

export function hwbToRgb([hue, white, black]: Triplet): Triplet {
  const total = white + black;
  if (total >= 1) {
    const gray = white / total;
    return [gray, gray, gray];
  }
  return map(hslToRgb([hue, 1, 0.5]), (value) => value * (1 - total) + white);
}

export function rgbToHsl([red, green, blue]: Triplet): Triplet {
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  const lightness = (max + min) / 2;
  if (delta === 0) return [0, 0, lightness];
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const sector =
    max === red
      ? (green - blue) / delta + (green < blue ? 6 : 0)
      : max === green
        ? (blue - red) / delta + 2
        : (red - green) / delta + 4;
  return [sector * 60, saturation, lightness];
}
