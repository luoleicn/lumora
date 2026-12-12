import { expect, it } from "vitest";
import { budgetPages, measurePageBytes } from "./pdfPageBudget";
import { buildPdfRenderPolicy } from "./pdfRenderPolicy";

const pages = [2, 3, 4, 5, 6];
const visible = { start: 4, end: 4 };
const forward = { direction: 1 as const, fast: false };

it("charges aligned Retina rows and biases prefetch towards scroll direction", () => {
  const policy = buildPdfRenderPolicy({ platform: "MacIntel", isLegacyWebKit: false });
  expect(measurePageBytes(1200, 1.4, 2, policy)).toBe(2400 * 3360 * 4);
  const cost = () => measurePageBytes(1200, 1.4, 2, policy);
  expect(budgetPages(pages, visible, cost, forward, false).order).toEqual([5, 3, 6]);
  expect(budgetPages(pages, visible, cost, { direction: -1, fast: true }, false).order).toEqual([3, 5, 2]);
});

it("never drops visible pages under pressure or a tiny budget", () => {
  const range = { start: 3, end: 5 };
  expect(budgetPages(pages, range, () => 50, forward, false, 30).indexes).toEqual([3, 4, 5]);
  expect(budgetPages(pages, range, () => 50, forward, true).indexes).toEqual([3, 4, 5]);
});
