import type { NormalizedRect } from "@lumora/shared";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { normalizeRect } from "@lumora/shared";
import { PdfResourceCache } from "./pdfResourceCache";

// PDF text-layer search: walks the rendered DOM spans that react-pdf produces and
// returns their bounding rects normalized to the page element. Using the DOM
// layer avoids PDF coordinate-system conversion — the coordinates are already in
// the same CSS-pixel space as the annotation overlay.

export type PdfSearchMatch = {
  /** 0-based page index */
  pageIndex: number;
  /** Normalized rect relative to the page element */
  rect: NormalizedRect;
  /** Unique key for React list rendering */
  key: string;
  /** Zero-based occurrence within this page. */
  matchIndex: number;
};

export type PdfSearchTarget = {
  pageIndex: number;
  pageMatchIndex: number;
  key: string;
};

export type PdfSearchResults = Pick<PdfSearchTarget[], "length" | "at">;

// A per-page prefix sum keeps memory proportional to pages, even for a
// one-letter query in a textbook. Materialize only the chosen match.
export function pageSearchResults(counts: number[]): PdfSearchResults {
  let length = 0;
  const ends = counts.map((count) => length += count);
  return {
    length,
    at(index) {
      if (index < 0 || index >= length) return undefined;
      let start = 0;
      let end = ends.length;
      while (start < end) {
        const mid = (start + end) >>> 1;
        if (ends[mid] > index) end = mid;
        else start = mid + 1;
      }
      const pageMatchIndex = index - (ends[start - 1] ?? 0);
      return { pageIndex: start, pageMatchIndex, key: "native-" + start + "-" + pageMatchIndex };
    }
  };
}

export function nextPdfSearchMatchIndex(activeIndex: number, totalMatches: number): number {
  if (totalMatches <= 0) return -1;
  return activeIndex < 0 || activeIndex >= totalMatches - 1 ? 0 : activeIndex + 1;
}

export function previousPdfSearchMatchIndex(activeIndex: number, totalMatches: number): number {
  if (totalMatches <= 0) return -1;
  return activeIndex <= 0 || activeIndex >= totalMatches ? totalMatches - 1 : activeIndex - 1;
}

// PDF.js proxies can refer to different versions of the same path. Assign a
// weak identity and bound text retention across all open and closed documents.
const documentIds = new WeakMap<PDFDocumentProxy, number>();
let nextDocumentId = 0;
const pageItems = new PdfResourceCache<string[]>(
  (items) => items.reduce((total, item) => total + 2 * item.length + 24, 0),
  8 * 1024 * 1024, 256
);

export function clearPdfSearchCache() {
  pageItems.clear();
}

function searchableItems(document: PDFDocumentProxy, pageNumber: number) {
  let id = documentIds.get(document);
  if (!id) {
    id = ++nextDocumentId;
    documentIds.set(document, id);
  }
  return pageItems.get(`${id}:${pageNumber}`, async () => {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    return content.items.flatMap((item) => "str" in item && typeof item.str === "string" ? [item.str] : []);
  });
}

// Search the PDF text model rather than the rendered DOM. This keeps find-in-
// document complete when only a small virtual window of pages is mounted.
export async function findInPdfText(
  document: PDFDocumentProxy,
  query: string,
  shouldCancel: () => boolean = () => false
): Promise<PdfSearchTarget[]> {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return [];
  }

  const targets: PdfSearchTarget[] = [];
  for (let pageIndex = 0; pageIndex < document.numPages; pageIndex += 1) {
    if (shouldCancel()) {
      return [];
    }

    const items = await searchableItems(document, pageIndex + 1);
    if (shouldCancel()) return [];
    let pageMatchIndex = 0;
    for (const item of items) {
      const count = countTextOccurrences(item, normalizedQuery);
      for (let occurrence = 0; occurrence < count; occurrence += 1) {
        targets.push({
          pageIndex,
          pageMatchIndex,
          key: `pdf-search-target-${pageIndex}-${pageMatchIndex}`
        });
        pageMatchIndex += 1;
      }
    }
  }

  return shouldCancel() ? [] : targets;
}

export function countTextOccurrences(text: string, normalizedQuery: string): number {
  if (!normalizedQuery) {
    return 0;
  }

  const normalizedText = text.toLowerCase();
  let count = 0;
  let searchFrom = 0;
  while (searchFrom < normalizedText.length) {
    const position = normalizedText.indexOf(normalizedQuery, searchFrom);
    if (position === -1) {
      break;
    }
    count += 1;
    searchFrom = position + normalizedQuery.length;
  }
  return count;
}

/**
 * Searches the rendered text layer of a single PDF page for a query string.
 *
 * Each `<span>` inside `.react-pdf__Page__textContent` is matched case-
 * insensitively.  When the span contains a single text node the DOM Range API
 * measures only the matched substring so that the highlight overlay is as
 * narrow as possible; multi-rect ranges (word wrapped across visual lines) are
 * split into one highlight per rect.  Spans with a more complex child layout
 * fall back to highlighting the whole span.
 *
 * @param pageElement - The `.page-shell` DOM element (has `data-page-index`)
 * @param pageIndex  - Zero-based page index for the returned matches
 * @param query      - Lowercased search query
 * @returns Array of match positions for this page
 */
export function findInPageTextLayer(
  pageElement: HTMLElement,
  pageIndex: number,
  query: string
): PdfSearchMatch[] {
  const textContent = pageElement.querySelector(".react-pdf__Page__textContent");
  if (!textContent) return [];

  const pageRect = pageElement.getBoundingClientRect();
  const textSpans = Array.from(textContent.querySelectorAll("span"));
  const matches: PdfSearchMatch[] = [];
  let matchIndex = 0;

  for (const span of textSpans) {
    const text = span.textContent ?? "";
    const lowerText = text.toLowerCase();
    let searchFrom = 0;

    while (searchFrom < text.length) {
      const pos = lowerText.indexOf(query, searchFrom);
      if (pos === -1) break;
      const currentMatchIndex = matchIndex;
      let matchRectIndex = 0;

      const textNode = span.firstChild;
      if (textNode && textNode.nodeType === Node.TEXT_NODE && textNode.textContent) {
        const nodeLen = textNode.textContent.length;
        const start = Math.min(pos, nodeLen);
        const end = Math.min(pos + query.length, nodeLen);
        if (start < end) {
          const range = document.createRange();
          range.setStart(textNode, start);
          range.setEnd(textNode, end);
          const rects = range.getClientRects();
          for (let r = 0; r < rects.length; r++) {
            const rect = rects[r];
            if (rect.width > 0 && rect.height > 0) {
              matches.push({
                pageIndex,
                rect: normalizeRect(rect, pageRect),
                key: `pdf-search-${pageIndex}-${currentMatchIndex}-${matchRectIndex++}`,
                matchIndex: currentMatchIndex
              });
            }
          }
        }
      } else {
        // Fallback: highlight the whole span when the DOM isn't a simple text node.
        const spanRect = span.getBoundingClientRect();
        matches.push({
          pageIndex,
          rect: normalizeRect(spanRect, pageRect),
          key: `pdf-search-${pageIndex}-${currentMatchIndex}-0`,
          matchIndex: currentMatchIndex
        });
      }

      matchIndex += 1;
      searchFrom = pos + query.length;
    }
  }

  return matches;
}

// The native layer has one positioned span per word. Match the same collapsed
// whitespace as the Poppler text cache, then map a phrase back to its boxes.
// This also avoids walking and measuring the DOM on every zoom or remount.
type WordBox = { text: string; left: number; top: number; width: number; height: number };

export function nativeFindBoxes(words: WordBox[], query: string) {
  const boxes: Array<Omit<WordBox, "text"> & { matchIndex: number }> = [];
  const term = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!term || !words.length) return boxes;
  const tokens = words.map((word) => word.text.toLowerCase());
  const text = tokens.join(" ");
  let wordIndex = 0;
  let start = 0;
  let matchIndex = 0;
  for (let pos = text.indexOf(term); pos !== -1; pos = text.indexOf(term, pos + term.length)) {
    const end = pos + term.length;
    while (wordIndex < words.length && start < end) {
      const word = words[wordIndex];
      const length = tokens[wordIndex].length;
      if (start + length > pos && length) {
        const from = Math.max(0, pos - start) / length;
        const to = Math.min(length, end - start) / length;
        boxes.push({
          matchIndex, top: word.top, height: word.height,
          left: word.left + from * word.width, width: (to - from) * word.width
        });
      }
      if (start + length >= end) break;
      start += length + 1;
      wordIndex++;
    }
    matchIndex++;
  }
  return boxes;
}
