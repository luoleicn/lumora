import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { PdfPageRange } from "../lib/pdfVirtualization";

const prefetchDelayMs = 75;

// Mounting a page starts image, text and link work together.
// Keep started pages inside the bounded window. Unmounting pages outside it
// cancels queued work and releases its images or canvases.
export function usePdfRenderWindow(
  document: PDFDocumentProxy | string | undefined,
  indexes: number[],
  visible: PdfPageRange,
  width: number,
  pixelRatio: number,
  order: number[],
  fast: boolean
) {
  const generation = useMemo(() => ({}), [document, width, pixelRatio]);
  const [progress, setProgress] = useState({ generation, started: new Set<number>(), done: new Set<number>() });
  const [stableRange, setStableRange] = useState(visible);

  // Pause new prefetches on fast page crossings, not on each scroll event.
  useEffect(() => {
    if (!document || visible === stableRange) return;
    const timer = window.setTimeout(() => setStableRange(visible), fast ? 135 : prefetchDelayMs);
    return () => window.clearTimeout(timer);
  }, [document, visible, stableRange, fast]);

  const pages = useMemo(() => {
    if (!document) return indexes;
    const current = progress.generation === generation ? progress : undefined;
    const prefetch = visible === stableRange && indexes.every((index) =>
      (!current?.started.has(index) && (index < visible.start || index > visible.end)) || current?.done.has(index));
    const nearest = prefetch ? order.find((index) => !current?.started.has(index)) : undefined;
    return indexes.filter((index) => current?.started.has(index)
      || (index >= visible.start && index <= visible.end)
      || index === nearest);
  }, [document, indexes, visible, stableRange, generation, progress, order]);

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
