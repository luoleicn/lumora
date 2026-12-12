import { findPdfPageRange, type PdfPageMetrics } from "./pdfVirtualization";

// Express the anchor in page coordinates so inter-page gaps and a centered
// page narrower than the viewport don't move the cursor's target on commit.
export function captureZoomAnchor(metrics: PdfPageMetrics, pageWidth: number, xFromCenter: number, y: number) {
  const index = findPdfPageRange(metrics, y, 1, 0).start;
  return { index, x: xFromCenter / pageWidth, y: (y - metrics.offsets[index]) / metrics.heights[index] };
}

export function resolveZoomAnchor(metrics: PdfPageMetrics, width: number, anchor: ReturnType<typeof captureZoomAnchor>) {
  return {
    xFromCenter: anchor.x * width,
    y: metrics.offsets[anchor.index] + metrics.heights[anchor.index] * anchor.y
  };
}

// WebKit gesture events can omit mouse coordinates (or provide a point
// outside the reader). Anchor these gestures to the visible centre.
export function zoomFocus(
  viewport: Pick<DOMRect, "left" | "top" | "width" | "height">,
  event: { clientX?: number; clientY?: number }
) {
  const { clientX, clientY } = event;
  const { left, top, width, height } = viewport;
  if (clientX !== undefined && clientY !== undefined
    && clientX >= left && clientX <= left + width
    && clientY >= top && clientY <= top + height) {
    return { clientX, clientY };
  }
  return { clientX: left + width / 2, clientY: top + height / 2 };
}
