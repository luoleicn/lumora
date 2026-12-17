import { expect, it } from "vitest";
import { buildPdfRenderPolicy } from "./pdfRenderPolicy";
import { maxActiveTiles, pdfTiles, planPdfTiles, visiblePdfRegion } from "./pdfTiles";

const linux = buildPdfRenderPolicy({ platform: "Linux", linuxGraphicsTier: "discrete", isLegacyWebKit: false });

it("rounds the visible zoom area outwards and clips it to page edges", () => {
  const viewport = { left: 10, top: 20, width: 856, height: 700 };
  const page = { left: -153.25, top: -104.5, width: 1200, height: 1680 };
  expect(visiblePdfRegion(page, viewport, 2400, 3360))
    .toEqual({ x: 326, y: 249, width: 1713, height: 1400 });
  expect(visiblePdfRegion({ ...page, left: 50, top: -1400 }, viewport, 2400, 3360))
    .toEqual({ x: 0, y: 2840, width: 1632, height: 520 });
});

it("skips a region outside the page, over the native limit or close to a full paint", () => {
  const page = { left: 0, top: 0, width: 1200, height: 1680 };
  expect(visiblePdfRegion(page, { ...page, top: 1680 }, 2400, 3360)).toBeUndefined();
  expect(visiblePdfRegion(page, { ...page, height: 500 }, 2400, 3360))
    .toEqual({ x: 0, y: 0, width: 2400, height: 1000 });
  expect(visiblePdfRegion(page, { ...page, height: 900 }, 2400, 3360)).toBeUndefined();
  expect(visiblePdfRegion(page, { ...page, height: 100 }, 4800, 6720)).toBeUndefined();
  expect(visiblePdfRegion(page, { ...page, height: 1250 }, 1200, 1680)).toBeUndefined();
  expect(visiblePdfRegion(page, { ...page, width: 0 }, 2400, 3360)).toBeUndefined();
});

it("keeps ordinary sizes and other renderers on their existing paths", () => {
  expect(planPdfTiles(1200, 1.4, 1.5, 2, linux)).toBeUndefined();
  expect(planPdfTiles(2000, 1.4, 1, 2, linux)).toBeUndefined();
  const mac = buildPdfRenderPolicy({ platform: "MacIntel", isLegacyWebKit: false });
  expect(planPdfTiles(2400, 1.4, 3, 2, mac)).toBeUndefined();
  expect(planPdfTiles(2400, 1.4, 3, 2, { ...linux, tier: "linux-software" })).toBeUndefined();
  expect(planPdfTiles(2400, 40, 3, 2, linux)).toBeUndefined();
});

it("preserves 2x detail beyond the full-page limit and covers the last pixel", () => {
  const plan = planPdfTiles(2400, 1.4, 3, 1, linux)!;
  expect(plan).toEqual({ pixels: 4800, rows: 6720, previewWidth: 1600 });
  const tiles = pdfTiles(plan);
  expect(tiles).toHaveLength(24);
  expect(tiles[0].x + tiles[0].width).toBe(tiles[1].x + 1);
  expect(tiles[0].y + tiles[0].height).toBe(tiles[4].y + 1);
  const last = tiles.at(-1)!;
  expect(last.x + last.width).toBe(plan.pixels);
  expect(last.y + last.height).toBe(plan.rows);
  const maxPixels = Math.max(...tiles.map((tile) => tile.width * tile.height));
  const preview = plan.previewWidth * Math.ceil(plan.previewWidth * 1.4);
  expect((maxPixels * maxActiveTiles + preview) * 4).toBeLessThan(90 * 1024 * 1024);
});
