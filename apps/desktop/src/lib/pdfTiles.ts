import type { PdfRenderPolicy } from "./pdfRenderPolicy";

export type PdfTile = { x: number; y: number; width: number; height: number };
export type PdfTilePlan = {
  pixels: number;
  rows: number;
  previewWidth: number;
};

const tileSide = 1280;
// Keep the underlying preview and visible tiles below 90 MiB per page.
// If a very large viewport needs more, use the bounded whole-page renderer.
export const maxActiveTiles = 12;

export function planPdfTiles(
  width: number, aspect: number, zoom: number, screenScale: number, policy: PdfRenderPolicy
): PdfTilePlan | undefined {
  if (zoom < 1.5 || (policy.tier !== "linux-discrete" && policy.tier !== "linux-hardware")) return;
  const scale = Math.min(policy.maxDevicePixelRatio, Math.max(2, screenScale));
  const pixels = Math.min(8192, Math.round(width * scale));
  const rows = Math.ceil(pixels * aspect);
  if (!(pixels >= 256 && rows > 0 && rows <= 32767) || pixels * rows < 9_000_000) return;
  const previewWidth = Math.min(1600, pixels, Math.floor(Math.sqrt(3_600_000 / aspect)));
  if (previewWidth < 256) return;
  return { pixels, rows, previewWidth };
}

export function pdfTiles({ pixels, rows }: PdfTilePlan) {
  const tiles: PdfTile[] = [];
  for (let y = 0; y < rows; y += tileSide) {
    for (let x = 0; x < pixels; x += tileSide) {
      // One extra source pixel avoids seams at fractional CSS coordinates.
      tiles.push({ x, y, width: Math.min(tileSide + 1, pixels - x), height: Math.min(tileSide + 1, rows - y) });
    }
  }
  return tiles;
}

type Bounds = Pick<DOMRect, "left" | "top" | "width" | "height">;

// A committed zoom already has a decoded image underneath. Use one
// native request if it saves substantial work versus a whole-page paint.
// Coordinates are in the target bitmap, independent of the old image DPR.
export function visiblePdfRegion(page: Bounds, viewport: Bounds, pixels: number, rows: number): PdfTile | undefined {
  if (!(page.width > 0 && page.height > 0 && viewport.width > 0 && viewport.height > 0)
    || !Number.isInteger(pixels) || !Number.isInteger(rows) || pixels < 256 || rows < 1) return;
  const sx = pixels / page.width;
  const sy = rows / page.height;
  const x = Math.max(0, Math.floor((viewport.left - page.left) * sx));
  const y = Math.max(0, Math.floor((viewport.top - page.top) * sy));
  const right = Math.min(pixels, Math.ceil((viewport.left + viewport.width - page.left) * sx));
  const bottom = Math.min(rows, Math.ceil((viewport.top + viewport.height - page.top) * sy));
  const width = right - x;
  const height = bottom - y;
  // Match the worker's per-region dimensions and 16 MiB bitmap limit.
  if (!(width > 0 && height > 0 && width <= 4096 && height <= 4096)
    || width * height > Math.min(2048 * 2048, pixels * rows * 0.6)) return;
  return { x, y, width, height };
}

export function pdfTileStyle(tile: PdfTile, pixels: number, rows: number) {
  return {
    position: "absolute" as const,
    left: `${tile.x * 100 / pixels}%`, top: `${tile.y * 100 / rows}%`,
    width: `${tile.width * 100 / pixels}%`, height: `${tile.height * 100 / rows}%`
  };
}
