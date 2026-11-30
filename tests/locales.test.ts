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

  it.each(["en", "ko", "ja"])("has all nonempty messages for %s", (locale) => {
    const messages = readLocale(locale);
    expect(Object.keys(messages).sort()).toEqual(keys);
    for (const value of Object.values(messages)) {
      expect(value.message.trim()).not.toBe("");
    }
  });
});
