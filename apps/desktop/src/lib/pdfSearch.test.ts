import { describe, expect, it, vi } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  countTextOccurrences,
  nativeFindBoxes,
  findInPdfText,
  nextPdfSearchMatchIndex,
  previousPdfSearchMatchIndex
} from "./pdfSearch";

describe("PDF text search", () => {
  it("counts case-insensitive non-overlapping occurrences", () => {
    expect(countTextOccurrences("Alpha alpha ALPHA", "alpha")).toBe(3);
    expect(countTextOccurrences("aaaa", "aa")).toBe(2);
    expect(countTextOccurrences("anything", "")).toBe(0);
  });

  it("searches pages without requiring rendered page DOM", async () => {
    const pages = [
      [{ str: "first match and MATCH" }],
      [{ str: "none" }, { str: "last match" }]
    ];
    const document = {
      numPages: pages.length,
      getPage: async (pageNumber: number) => ({
        getTextContent: async () => ({ items: pages[pageNumber - 1] })
      })
    } as unknown as PDFDocumentProxy;

    await expect(findInPdfText(document, "match")).resolves.toEqual([
      { pageIndex: 0, pageMatchIndex: 0, key: "pdf-search-target-0-0" },
      { pageIndex: 0, pageMatchIndex: 1, key: "pdf-search-target-0-1" },
      { pageIndex: 1, pageMatchIndex: 0, key: "pdf-search-target-1-0" }
    ]);
  });

  it("reuses PDF.js text across queries but invalidates it for a new document", async () => {
    const getTextContent = vi.fn(async () => ({ items: [{ str: "first second" }] }));
    const document = { numPages: 1, getPage: async () => ({ getTextContent }) } as unknown as PDFDocumentProxy;
    await expect(findInPdfText(document, "first")).resolves.toHaveLength(1);
    await expect(findInPdfText(document, "second")).resolves.toHaveLength(1);
    expect(getTextContent).toHaveBeenCalledOnce();
    await findInPdfText({ ...document } as PDFDocumentProxy, "first");
    expect(getTextContent).toHaveBeenCalledTimes(2);
  });

  it("selects a result only when the user navigates", () => {
    expect(nextPdfSearchMatchIndex(-1, 3)).toBe(0);
    expect(nextPdfSearchMatchIndex(0, 3)).toBe(1);
    expect(nextPdfSearchMatchIndex(2, 3)).toBe(0);
    expect(previousPdfSearchMatchIndex(-1, 3)).toBe(2);
    expect(previousPdfSearchMatchIndex(2, 3)).toBe(1);
    expect(nextPdfSearchMatchIndex(-1, 0)).toBe(-1);
  });
});


describe("native PDF find highlights", () => {
  const words = ["Alpha", "Beta", "Alpha", "Beta"].map((text, i) => ({
    text, left: i * 20, top: 5, width: 15, height: 2
  }));

  it("groups the word boxes of each phrase under the same navigation index", () => {
    const results = nativeFindBoxes(words, " alpha   BeTa ");
    expect(results.map((box) => box.matchIndex)).toEqual([0, 0, 1, 1]);
    expect(results.map((box) => box.left)).toEqual([0, 20, 40, 60]);
    expect(nativeFindBoxes(words, "  ")).toEqual([]);
    expect(nativeFindBoxes(words, "nothing")).toEqual([]);
  });

  it("supports multiple matches within one word", () => {
    const results = nativeFindBoxes(words, "a");
    expect(results.map((box) => box.matchIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(results[1].left).toBeCloseTo(12);
    expect(results[1].width).toBeCloseTo(3);
  });
});
