import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { PdfPageRange } from "../lib/pdfVirtualization";

const prefetchDelayMs = 75;

// Mounting a React-PDF Page starts canvas, text and link work together.
// Keep started pages inside the bounded window. Unmounting pages outside it
// cancels their PDF.js tasks and releases their canvases.
export function usePdfJsRenderWindow(
  document: PDFDocumentProxy | undefined,
  indexes: number[],
  visible: PdfPageRange,
  width: number,
  pixelRatio: number
) {
  const generation = useMemo(() => ({}), [document, width, pixelRatio]);
  const [progress, setProgress] = useState({ generation, started: new Set<number>(), done: new Set<number>() });
  const [stableRange, setStableRange] = useState(visible);

  // Pause new prefetches on fast page crossings, not on each scroll event.
  useEffect(() => {
    if (!document || visible === stableRange) return;
    const timer = window.setTimeout(() => setStableRange(visible), prefetchDelayMs);
    return () => window.clearTimeout(timer);
  }, [document, visible, stableRange]);

  const pages = useMemo(() => {
    if (!document) return indexes;
    const current = progress.generation === generation ? progress : undefined;
    let prefetch = visible === stableRange;
    let nearest: number | undefined;
    let distance = Infinity;
    for (const index of indexes) {
      const gap = Math.max(visible.start - index, index - visible.end, 0);
      if (!gap || current?.started.has(index)) {
        if (!current?.done.has(index)) prefetch = false;
      } else if (gap <= distance) {
        // Prefer the next page over the previous one at equal distance.
        nearest = index;
        distance = gap;
      }
    }
    return indexes.filter((index) => current?.started.has(index)
      || (index >= visible.start && index <= visible.end)
      || (prefetch && index === nearest));
  }, [document, indexes, visible, stableRange, generation, progress]);

  useLayoutEffect(() => {
    if (!document) return;
    setProgress((previous) => {
      const same = previous.generation === generation;
      if (same && previous.started.size === pages.length && pages.every((index) => previous.started.has(index))) {
        return previous;
      }
      const done = new Set(pages.filter((index) => same && previous.done.has(index)));
      return { generation, started: new Set(pages), done };
    });
  }, [document, generation, pages]);

  const settle = useCallback((index: number) => {
    setProgress((previous) => {
      if (previous.generation !== generation || !previous.started.has(index) || previous.done.has(index)) return previous;
      return { ...previous, done: new Set(previous.done).add(index) };
    });
  }, [generation]);

  return { pages, settle };
}
