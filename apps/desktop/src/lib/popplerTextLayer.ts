import type { NativePdfWord } from "./nativePdfWords";

// The invisible text still controls Chromium's caret and selection geometry.
// Measure the same fallback font at a fixed size so the horizontal fit is
// independent of zoom, and measure each distinct token only once per page.
export const selectionFont = "Arial, sans-serif";

export function fitPopplerWords(
  words: NativePdfWord[], page: { width: number; height: number },
  measure: (text: string) => number
) {
  const widths = new Map<string, number>();
  return words.map((word) => {
    let ems = widths.get(word.text);
    if (ems === undefined) {
      ems = measure(word.text);
      widths.set(word.text, ems);
    }
    const scale = (word.width * page.width) / (word.height * page.height * ems);
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  });
}

export function popplerWordScales(words: NativePdfWord[], page: { width: number; height: number }) {
  if (!words.length || typeof CanvasRenderingContext2D === "undefined") return;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return;
  ctx.font = "100px " + selectionFont;
  ctx.textRendering = "geometricPrecision";
  return fitPopplerWords(words, page, (text) => ctx.measureText(text).width / 100);
}

// Chromium reports both the positioned span AND its text for intermediate
// words. The text rect can extend beyond the clipped box. Use the PDF's
// vertical bounds, and only measure glyphs at partially selected endpoints.
export function popplerSelectionRects(range: Range): DOMRect[] | undefined {
  const root = range.commonAncestorContainer;
  const element = root instanceof Element ? root : root.parentElement;
  const layer = element?.closest<HTMLElement>('.native-pdf-text-layer[data-engine="poppler"]');
  if (!layer) return;

  const result: DOMRect[] = [];
  const partial = document.createRange();
  for (const span of layer.querySelectorAll<HTMLElement>("[data-pdf-word]")) {
    const text = span.firstChild;
    if (text?.nodeType !== Node.TEXT_NODE || !range.intersectsNode(text)) continue;
    const length = text.textContent!.length;
    const start = range.startContainer === text ? range.startOffset : 0;
    const end = range.endContainer === text ? range.endOffset : length;
    if (start >= end) continue;
    const box = span.getBoundingClientRect();
    let { left, right } = box;
    if (start || end < length) {
      partial.setStart(text, start);
      partial.setEnd(text, end);
      const selected = partial.getBoundingClientRect();
      left = Math.max(left, selected.left);
      right = Math.min(right, selected.right);
    }
    if (right <= left || box.height <= 0) continue;
    const previous = result.at(-1);
    const tolerance = box.height * 0.15;
    if (previous && Math.abs(previous.top - box.top) < tolerance
      && Math.abs(previous.bottom - box.bottom) < tolerance
      && left >= previous.left && left - previous.right <= box.height * 0.55) {
      previous.width = Math.max(previous.width, right - previous.left);
    } else {
      result.push(new DOMRect(left, box.top, right - left, box.height));
    }
  }
  return result;
}
