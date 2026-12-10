import { describe, expect, it, vi } from "vitest";
import { assetTrust, trustReason } from "../lib/assets/asset-trust";
import {
  allowQuickNativeFallback,
  openLensTab,
  originalTabBlockReason,
  originalTabUrl,
  supportsImageActions,
} from "../lib/assets/quick-actions";
import { SvgStageError } from "../lib/assets/svg/types";
import type { Asset } from "../types/asset";

const asset: Asset = {
  id: 1,
  name: "image.webp",
  format: "webp",
  category: "image",
  size: null,
  sources: ["dom"],
};

describe("thumbnail actions", () => {
  it("accepts image cards but not video or texture metadata", () => {
    expect(supportsImageActions(asset)).toBe(true);
    expect(supportsImageActions({ ...asset, format: "ktx2" })).toBe(false);
    expect(supportsImageActions({ ...asset, category: "video" })).toBe(false);
  });

  it("rejects retired media even with an image category or source label", () => {
    const retired: Asset = { ...asset, format: "mp4" };
    expect(supportsImageActions(retired)).toBe(false);
    expect(
      assetTrust({
        ...retired,
        status: "ready",
        formatConfidence: "confirmed",
      }),
    ).toBe("unverified");
    expect(originalTabUrl(retired, "https://example.com/image.png")).toBeNull();
    expect(originalTabUrl(asset, "https://example.com/movie.MP4")).toBeNull();
    expect(allowQuickNativeFallback(retired, new Error("unavailable"))).toBe(
      false,
    );
  });

  it("only opens observed HTTP URLs and rejects unsafe assets", () => {
    expect(originalTabUrl(asset, "https://example.com/image.webp")).toBe(
      "https://example.com/image.webp",
    );
    expect(originalTabUrl(asset, "data:image/png;base64,AA==")).toBeNull();
    expect(originalTabUrl(asset, "javascript:alert(1)")).toBeNull();
    expect(
      originalTabUrl(
        {
          ...asset,
          diagnostic: {
            stage: "sanitization",
            status: "ready",
            reason: "sanitized:event_handler_attribute",
          },
        },
        "https://example.com/image.svg",
      ),
    ).toBeNull();
  });

  it("distinguishes a byte limit from a real signature mismatch", () => {
    const url = "https://example.com/image.webp";
    const limited: Asset = {
      ...asset,
      status: "size_limit_exceeded",
      diagnostic: {
        stage: "response_availability",
        status: "size_limit_exceeded",
        reason: "response_oversize",
      },
    };
    expect(assetTrust(limited)).toBe("unverified");
    expect(trustReason(limited)).toBe("trustLimitReason");
    expect(originalTabBlockReason(limited, url)).toBeNull();
    const mismatch: Asset = {
      ...asset,
      status: "invalid_svg",
      diagnostic: {
        stage: "mime_classification",
        status: "invalid_svg",
        reason: "signature_mismatch",
      },
    };
    expect(assetTrust(mismatch)).toBe("unsafe");
    expect(originalTabBlockReason(mismatch, url)).toBe(
      "trustSignatureMismatchReason",
    );
    expect(originalTabUrl(mismatch, url)).toBeNull();
    expect(originalTabBlockReason(asset, null)).toBe("detailNoSourceUrl");
  });

  it("does not label unsupported formats or resource limits unsafe", () => {
    const url = "https://example.com/image.webp";
    const unsupported: Asset = {
      ...asset,
      status: "invalid_svg",
      diagnostic: {
        stage: "mime_classification",
        status: "invalid_svg",
        reason: "unsupported_image_format",
      },
    };
    expect(assetTrust(unsupported)).toBe("unverified");
    expect(originalTabUrl(unsupported, url)).toBeNull();
    expect(
      assetTrust({
        ...asset,
        status: "size_limit_exceeded",
        diagnostic: {
          stage: "security_validation",
          status: "size_limit_exceeded",
          reason: "svg_dimensions_exceeded",
        },
      }),
    ).toBe("unverified");
  });

  it("blocks restricted originals even when the asset has no diagnostic", () => {
    const restricted: Asset = {
      ...asset,
      originalDownloadState: "restricted",
    };
    expect(originalTabUrl(restricted, "https://example.com/a.webp")).toBeNull();
    expect(allowQuickNativeFallback(restricted, new Error("unavailable"))).toBe(
      false,
    );
  });

  it("shows the exact URL before sharing and never transfers query URLs", async () => {
    const confirm = vi.fn().mockReturnValue(false);
    const create = vi.fn().mockResolvedValue({});
    vi.stubGlobal("window", { confirm });
    vi.stubGlobal("chrome", {
      tabs: { create },
      i18n: { getMessage: (key: string) => key },
    });
    try {
      const source = "https://example.com/photo.webp";
      await openLensTab(source);
      expect(confirm).toHaveBeenCalledWith(`detailLensConfirm\n\n${source}`);
      expect(create).not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      await openLensTab(`${source}?id=private`);
      expect(create).toHaveBeenCalledWith({
        url: "https://images.google.com/",
      });
      create.mockClear();
      await openLensTab(source);
      expect(create).toHaveBeenCalledWith({
        url: `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(source)}`,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    "permission_revoked",
    "origin_not_allowed",
    "document_changed",
    "redirect_requires_observed_destination",
    "http_status_403",
    "http_status_503",
  ])("blocks fallback on a fresh acquisition denial: %s", (reason) => {
    expect(
      allowQuickNativeFallback(
        asset,
        new SvgStageError(
          "unavailable",
          "network_acquisition",
          "source_unavailable",
          reason,
        ),
      ),
    ).toBe(false);
  });

  it("never falls back to native download after a security or size rejection", () => {
    expect(allowQuickNativeFallback(asset, new Error("unavailable"))).toBe(
      true,
    );
    expect(
      allowQuickNativeFallback(
        asset,
        new SvgStageError(
          "unsupported",
          "mime_classification",
          "invalid_svg",
          "signature_mismatch",
        ),
      ),
    ).toBe(false);
  });
});
