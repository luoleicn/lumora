import { describe, expect, it, vi } from "vitest";
import {
  buildPdfRenderPolicy,
  normalizeLinuxGraphicsTier,
  resolvePdfDevicePixelRatio,
  resolvePdfRenderPolicy
} from "./pdfRenderPolicy";

describe("PDF render policy", () => {
  it("keeps the high-quality render budget on modern macOS", () => {
    expect(buildPdfRenderPolicy({
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/620.1",
      isLegacyWebKit: false
    })).toEqual({
      tier: "modern-webkit",
      maxDevicePixelRatio: 2,
      maxCanvasPixels: 16_000_000,
      overscanPages: 2,
      macWebKit: true,
      debounceZoom: true
    });
  });

  it("does not change PDF.js rendering in WebView2", () => {
    const windows = buildPdfRenderPolicy({ platform: "Win32", isLegacyWebKit: false });
    expect(windows.macWebKit).toBeUndefined();
    expect(windows.debounceZoom).toBe(false);
  });

  it("starts Linux with a safe budget until its graphics probe completes", () => {
    expect(buildPdfRenderPolicy({
      platform: "Linux x86_64",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/154.0.0.0 Safari/537.36",
      isLegacyWebKit: false
    })).toEqual({
      tier: "linux-unknown",
      maxDevicePixelRatio: 2,
      maxCanvasPixels: 8_000_000,
      overscanPages: 1,
      debounceZoom: true
    });
  });

  it("raises Linux quality for a discrete GPU without enabling live canvas zoom", () => {
    expect(buildPdfRenderPolicy({
      platform: "Linux x86_64",
      isLegacyWebKit: false,
      linuxGraphicsTier: "discrete"
    })).toEqual({
      tier: "linux-discrete",
      maxDevicePixelRatio: 3,
      maxCanvasPixels: 16_000_000,
      overscanPages: 1,
      debounceZoom: true
    });
  });

  it("minimizes canvas pressure when Linux uses software rendering", () => {
    expect(buildPdfRenderPolicy({
      platform: "Linux x86_64",
      isLegacyWebKit: false,
      linuxGraphicsTier: "software"
    })).toMatchObject({
      tier: "linux-software",
      maxDevicePixelRatio: 2,
      maxCanvasPixels: 6_000_000,
      overscanPages: 0
    });
  });

  it("keeps Retina quality but removes overscan on older macOS WKWebView", () => {
    expect(buildPdfRenderPolicy({
      platform: "MacIntel",
      isLegacyWebKit: true
    })).toEqual({
      tier: "legacy-webkit",
      macWebKit: true,
      maxDevicePixelRatio: 2,
      maxCanvasPixels: 8_000_000,
      overscanPages: 0,
      debounceZoom: true
    });
  });

  it("keeps Linux on Poppler independently of the browser feature probe", () => {
    expect(buildPdfRenderPolicy({
      platform: "Linux x86_64",
      isLegacyWebKit: true,
      linuxGraphicsTier: "hardware"
    })).toMatchObject({
      tier: "linux-hardware",
      maxDevicePixelRatio: 3
    });
  });

  it("normalizes native graphics capability responses", () => {
    expect(normalizeLinuxGraphicsTier("discrete")).toBe("discrete");
    expect(normalizeLinuxGraphicsTier("hardware")).toBe("hardware");
    expect(normalizeLinuxGraphicsTier("software")).toBe("software");
    expect(normalizeLinuxGraphicsTier("unexpected")).toBe("unknown");
    expect(normalizeLinuxGraphicsTier(undefined)).toBe("unknown");
  });

  it("uses the asynchronous Linux probe but skips it on macOS", async () => {
    const linuxProbe = vi.fn().mockResolvedValue("discrete" as const);
    const macProbe = vi.fn().mockResolvedValue("software" as const);

    await expect(resolvePdfRenderPolicy({
      platform: "Linux x86_64",
      isLegacyWebKit: false
    }, linuxProbe)).resolves.toMatchObject({ tier: "linux-discrete" });
    await expect(resolvePdfRenderPolicy({
      platform: "MacIntel",
      isLegacyWebKit: false
    }, macProbe)).resolves.toMatchObject({ tier: "modern-webkit" });
    expect(linuxProbe).toHaveBeenCalledOnce();
    expect(macProbe).not.toHaveBeenCalled();
  });

  it("falls back to the software budget when graphics probing fails", async () => {
    await expect(resolvePdfRenderPolicy({
      platform: "Linux x86_64",
      isLegacyWebKit: false
    }, async () => {
      throw new Error("DRM capability probe failed");
    })).resolves.toMatchObject({ tier: "linux-software" });
  });

  it("caps backing-store pixels according to the detected tier", () => {
    const policy = buildPdfRenderPolicy({
      platform: "Linux x86_64",
      isLegacyWebKit: false,
      linuxGraphicsTier: "hardware"
    });

    expect(resolvePdfDevicePixelRatio(2, 1000, 1.3, policy)).toBe(2);
    expect(resolvePdfDevicePixelRatio(2, 2500, 1.3, policy)).toBeCloseTo(Math.sqrt(12_000_000 / 8_125_000));
    expect(resolvePdfDevicePixelRatio(2, 5000, 1.3, policy)).toBe(0.75);
    expect(resolvePdfDevicePixelRatio(0, 1000, 1.3, policy)).toBe(2);
  });

  it("preserves 2x Retina rendering on Intel Mac until the canvas budget is reached", () => {
    const policy = buildPdfRenderPolicy({
      platform: "MacIntel",
      isLegacyWebKit: true
    });

    expect(resolvePdfDevicePixelRatio(2, 1000, 1.4, policy)).toBe(2);
    expect(resolvePdfDevicePixelRatio(2, 3000, 1.4, policy))
      .toBeCloseTo(Math.sqrt(8_000_000 / 12_600_000));
  });

  it("supersamples common Linux reading widths, including fractional and software displays", () => {
    for (const tier of ["discrete", "hardware", "software", "unknown"] as const) {
      const policy = buildPdfRenderPolicy({ platform: "Linux", isLegacyWebKit: false, linuxGraphicsTier: tier });
      for (const scale of [1, 1.25, 1.5, 2]) {
        expect(resolvePdfDevicePixelRatio(scale, 800, 1.4, policy)).toBe(2);
      }
      const ratio = resolvePdfDevicePixelRatio(1, 2200, 1.4, policy);
      expect(2200 ** 2 * 1.4 * ratio ** 2).toBeLessThanOrEqual(policy.maxCanvasPixels + 1);
    }
    const linux = buildPdfRenderPolicy({ platform: "Linux", isLegacyWebKit: false, linuxGraphicsTier: "discrete" });
    expect(resolvePdfDevicePixelRatio(2.5, 800, 1.4, linux)).toBe(2.5);
    for (const platform of ["MacIntel", "Win32"]) {
      const policy = buildPdfRenderPolicy({ platform, isLegacyWebKit: false });
      expect(resolvePdfDevicePixelRatio(1, 800, 1.4, policy)).toBe(1);
    }
  });

  it("keeps oversized Linux zooms inside the native raster limits", () => {
    const linux = buildPdfRenderPolicy({ platform: "Linux", linuxGraphicsTier: "discrete", isLegacyWebKit: false });
    for (const [width, ratio] of [[11000, 1.4], [4000, 60]]) {
      const pixels = Math.round(width * resolvePdfDevicePixelRatio(2, width, ratio, linux));
      const height = Math.ceil(pixels * ratio);
      expect(pixels * height * 4).toBeLessThanOrEqual(128 * 1024 * 1024);
      expect(height).toBeLessThan(32768);
    }
  });
});
