import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readLocale = (locale: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../public/_locales/${locale}/messages.json`, import.meta.url),
      "utf8",
    ),
  ) as Record<string, { message: string }>;

describe("extension localization", () => {
  const keys = Object.keys(readLocale("en")).sort();

  it("does not advertise retired video or DevTools workflows", () => {
    for (const locale of ["en", "ko", "ja"]) {
      const messages = readLocale(locale);
      expect(messages.extensionDescription?.message).not.toMatch(
        /video|audio|DevTools|동영상|오디오|動画|音声/i,
      );
      expect(messages.assetProcessingProgress?.message).toBeTruthy();
      expect(messages.fileDestinationUnavailable?.message).toBeTruthy();
      expect(messages.fileDestinationWriteFailed?.message).toBeTruthy();
      expect(messages.trustMediaNativeConfirm).toBeUndefined();
      expect(
        Object.keys(messages).filter((key) => /^video[A-Z]/.test(key)),
      ).toEqual([]);
    }
  });

  it("describes the extension without a keyword list", () => {
    for (const locale of ["en", "ko", "ja"]) {
      const description = readLocale(locale).extensionDescription?.message;
      expect(description?.length).toBeLessThanOrEqual(132);
      // Chrome Web Store rejected a comma-separated list of asset types.
      expect(description?.split(/[,、，・]/).length).toBeLessThanOrEqual(3);
    }
  });

  it("preserves GIFs and Frames filter names in all locales", () => {
    for (const [locale, gif, frames] of [
      ["en", "GIFs", "Frames"],
      ["ko", "GIF", "프레임"],
      ["ja", "GIF", "フレーム"],
    ] as const) {
      const messages = readLocale(locale);
      expect(messages.filterAnimated?.message).toBe(gif);
      expect(messages.filterSequences?.message).toBe(frames);
      expect(messages.filterAnimatedTooltip?.message).toMatch(
        /WebP.*APNG.*AVIF/,
      );
    }
  });

  it.each(["en", "ko", "ja"])("has all nonempty messages for %s", (locale) => {
    const messages = readLocale(locale);
    expect(Object.keys(messages).sort()).toEqual(keys);
    for (const [key, value] of Object.entries(messages)) {
      expect(key).toMatch(/^[a-zA-Z0-9_]+$/);
      expect(value.message.trim()).not.toBe("");
    }
  });
});
