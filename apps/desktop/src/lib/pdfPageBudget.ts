import { resolvePdfDevicePixelRatio, type PdfRenderPolicy } from "./pdfRenderPolicy";
import type { PdfPageRange } from "./pdfVirtualization";

// Reserve another 64 MiB for the recent-page cache. Visible pages take
// precedence over this soft budget, even on very tall displays.
export const mountedPixelBudget = 128 * 1024 * 1024;
export type PageMotion = { direction: 1 | -1; fast: boolean };

export function measurePageBytes(width: number, ratio: number, scale: number, policy: PdfRenderPolicy) {
  const dpr = resolvePdfDevicePixelRatio(scale, width, ratio, policy);
  const pixels = Math.min(8192, Math.max(256, Math.round(width * dpr)));
  // Include row padding for BGRA IOSurfaces.
  return Math.ceil(pixels / 16) * 64 * Math.ceil(pixels * ratio);
}

export function budgetPages(
  indexes: number[], visible: PdfPageRange, cost: (index: number) => number,
  motion: PageMotion, pressure: boolean, budget = mountedPixelBudget
) {
  const visiblePages = indexes.filter((index) => index >= visible.start && index <= visible.end);
  if (pressure || !visiblePages.length) return { indexes: visiblePages, order: [] };
  const keep = new Set(visiblePages);
  let remaining = budget - visiblePages.reduce((sum, index) => sum + cost(index), 0);
  const distance = (index: number) => Math.max(visible.start - index, index - visible.end);
  const candidates = indexes.filter((index) => !keep.has(index))
    .sort((a, b) => distance(a) - distance(b) || motion.direction * (b - a));
  const order: number[] = [];
  for (const index of candidates) {
    const bytes = cost(index);
    if (bytes > remaining) continue;
    remaining -= bytes;
    order.push(index);
    keep.add(index);
  }
  return { indexes: indexes.filter((index) => keep.has(index)), order };
}
