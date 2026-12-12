import { expect, it } from "vitest";
import { captureZoomAnchor, resolveZoomAnchor } from "./pdfZoomPreview";
import { buildPdfPageMetrics } from "./pdfVirtualization";

it("preserves the cursor position within the same page across zoom, independent of fixed page gaps", () => {
  const ratios = { 0: 1.5, 1: 0.8, 2: 1.4 };
  const original = buildPdfPageMetrics(3, 1000, ratios);
  const enlarged = buildPdfPageMetrics(3, 1600, ratios);
  const anchor = captureZoomAnchor(original, 1000, -180, original.offsets[2] + 700);
  expect(anchor.index).toBe(2);
  expect(resolveZoomAnchor(enlarged, 1600, anchor)).toEqual({ xFromCenter: -288, y: enlarged.offsets[2] + 1120 });
});
