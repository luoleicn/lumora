import type { NativePdfWord } from "./nativePdfWords";

// WKWebView can resolve an empty space among absolute word spans to the
// beginning of the page. Only adjust a drag that ends on the same line in
// whitespace. Preserve the browser's character offsets inside actual words.
export function wordEdge(words: NativePdfWord[], start: number, x: number, y: number) {
  const origin = words[start];
  if (!origin || y < origin.top || y > origin.top + origin.height) return;
  return nearestWordEdge(words, x, y);
}

/** Snap horizontal whitespace only. Never move a caret inside a word or between lines. */
export function nearestWordEdge(words: NativePdfWord[], x: number, y: number) {
  let closest = Infinity;
  let edge: { index: number; after: boolean } | undefined;
  for (const [index, word] of words.entries()) {
    if (y < word.top || y > word.top + word.height) continue;
    const right = word.left + word.width;
    if (x >= word.left && x <= right) return;
    const after = x > right;
    const gap = after ? x - right : word.left - x;
    if (gap < closest) {
      edge = { index, after };
      closest = gap;
    }
  }
  return edge;
}
