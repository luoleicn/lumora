import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { maxActiveTiles, pdfTiles, pdfTileStyle, type PdfTile, type PdfTilePlan } from "../lib/pdfTiles";
import { usePdfMemoryPressure } from "../hooks/usePdfMemoryPressure";

// The preview remains visible between tiles, even during fast scrolling.
// Off-screen tiles keep their tiny placeholders but release decoded pixels.
export function PdfTileWindow({ plan, onFailure, children }: {
  plan: PdfTilePlan;
  onFailure: () => void;
  children: (tile: PdfTile) => ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const pressure = usePdfMemoryPressure();
  const tiles = useMemo(() => pdfTiles(plan), [plan.pixels, plan.rows]);
  const [mounted, setMounted] = useState(new Set<number>());

  useLayoutEffect(() => {
    const element = host.current!;
    const active = new Set<number>();
    let disposed = false;
    const observer = new IntersectionObserver((entries) => {
      if (disposed) return;
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.tileIndex);
        if (entry.isIntersecting) active.add(index);
        else active.delete(index);
      }
      if (active.size > maxActiveTiles) onFailure();
      else setMounted(new Set(active));
    }, { root: element.closest(".pdf-scroll"), rootMargin: pressure ? "0px" : "64px" });
    for (const child of element.children) observer.observe(child);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [tiles, onFailure, pressure]);

  return (
    <div ref={host} aria-hidden className="native-pdf-tiles">
      {tiles.map((tile, index) => (
        <div key={index} data-tile-index={index} style={pdfTileStyle(tile, plan.pixels, plan.rows)}>
          {mounted.has(index) && children(tile)}
        </div>
      ))}
    </div>
  );
}
