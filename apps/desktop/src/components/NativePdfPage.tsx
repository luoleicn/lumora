import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DecodedPage, PdfDecodedPages } from "../lib/pdfDecodedPages";
import { pdfTileStyle, visiblePdfRegion, type PdfTile, type PdfTilePlan } from "../lib/pdfTiles";
import { PdfTileWindow } from "./PdfTileWindow";
import { hasNativePdfPage, normalizeNativePdfPixelWidth, renderNativePdfPage } from "../lib/nativePdfRenderer";

type NativePdfPageProps = {
  sessionId: string;
  pageNumber: number;
  cssWidth: number;
  devicePixelRatio: number;
  tilePlan?: PdfTilePlan;
  viewportAspect?: number;
  visible: boolean;
  recentPages?: PdfDecodedPages;
  onSettled?: (index: number) => void;
  onFailure?: () => void;
};

export const NativePdfPage = memo(function NativePdfPage(props: NativePdfPageProps) {
  const { sessionId, pageNumber, cssWidth, devicePixelRatio, tilePlan, viewportAspect, visible, ...callbacks } = props;
  const page = `${sessionId}:${pageNumber}`;
  const [failedPage, setFailedPage] = useState<string>();
  const fallback = useCallback(() => setFailedPage(page), [page]);
  const plan = failedPage !== page && typeof IntersectionObserver !== "undefined" ? tilePlan : undefined;
  return (
    <>
      <NativePdfImage {...callbacks} sessionId={sessionId} pageNumber={pageNumber} visible={visible}
        viewportAspect={tilePlan ? undefined : viewportAspect}
        width={plan?.previewWidth ?? normalizeNativePdfPixelWidth(cssWidth * devicePixelRatio)} />
      {plan && visible && (
        <PdfTileWindow key={`${page}:${plan.pixels}:${plan.rows}`} plan={plan} onFailure={fallback}>
          {(tile) => (
            <NativePdfImage sessionId={sessionId} pageNumber={pageNumber}
              width={plan.pixels} tile={tile} visible onFailure={fallback} />
          )}
        </PdfTileWindow>
      )}
    </>
  );
});

type ImageProps = Omit<NativePdfPageProps, "cssWidth" | "devicePixelRatio" | "tilePlan"> & {
  width: number;
  tile?: PdfTile;
};

const NativePdfImage = memo(function NativePdfImage({
  sessionId,
  pageNumber,
  width,
  tile,
  viewportAspect,
  visible,
  recentPages,
  onSettled,
  onFailure
}: ImageProps) {
  const page = `${sessionId}:${pageNumber}`;
  const [image, setImage] = useState<DecodedPage>();
  const [patch, setPatch] = useState<{ area: PdfTile; image: DecodedPage; rows: number }>();
  const lastVisible = useRef<DecodedPage>(undefined);
  const [error, setError] = useState<string>();
  const urls = useRef(new Set<string>());
  const priority = useRef(visible);
  useLayoutEffect(() => { priority.current = visible; }, [visible]);

  // Keep displaying the last decoded image during zoom and resize. Release
  // its URL only after React has committed the replacement to the DOM.
  useLayoutEffect(() => {
    const owned = urls.current;
    return () => {
      const retained = lastVisible.current;
      lastVisible.current = undefined;
      if (retained && recentPages && owned.delete(retained.url)) recentPages.put(retained);
      for (const url of owned) URL.revokeObjectURL(url);
      owned.clear();
    };
  }, [page, recentPages]);

  useLayoutEffect(() => {
    if (lastVisible.current !== image) lastVisible.current = undefined;
    for (const url of urls.current) {
      if (url !== image?.url && url !== patch?.image.url) {
        URL.revokeObjectURL(url);
        urls.current.delete(url);
      }
    }
  }, [image, patch]);

  useLayoutEffect(() => {
    setPatch(undefined);
    if (image?.page === page && image.width === width) return;
    const cached = recentPages?.take(page, width);
    if (cached) {
      urls.current.add(cached.url);
      setError(undefined);
      setImage(cached);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setError(undefined);
    // The queue consults current visibility whenever a slot opens. Promoting
    // a neighbour must not abort and restart its in-flight image decode.
    async function load(area: PdfTile | undefined, commit: (next: DecodedPage) => void) {
      const blob = await renderNativePdfPage(sessionId, pageNumber, width, {
        signal, get visible() { return priority.current; }
      }, area);
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const next = new Image();
      next.src = url;
      try {
        await next.decode();
        if (signal.aborted) return;
        urls.current.add(url);
        commit({ page, width, url, decoded: next });
      } finally {
        if (!urls.current.has(url)) URL.revokeObjectURL(url);
      }
    }
    let frame: number | undefined;
    const replace = () => {
      void load(tile, (next) => {
        setPatch(undefined);
        setImage(next);
      }).catch((reason) => {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      });
    };
    if (viewportAspect && image?.page === page && priority.current && !hasNativePdfPage(sessionId, pageNumber, width)) {
      // PdfReader restores the zoom anchor in the parent's layout effect.
      // Measure once after that commit, never during a wheel or pinch preview.
      queueMicrotask(() => {
        if (signal.aborted) return;
        const scroll = image.decoded.closest<HTMLElement>(".pdf-scroll");
        const rows = Math.ceil(width * viewportAspect);
        const area = scroll && visiblePdfRegion(image.decoded.getBoundingClientRect(),
          scroll.getBoundingClientRect(), width, rows);
        if (!area || !priority.current) return replace();
        void load(area, (next) => {
          setPatch({ area, image: next, rows });
          // Keep the detail patch and the previous frame until the rest is
          // available. A new committed zoom cancels this background fill.
          frame = requestAnimationFrame(replace);
        }).catch(() => {
          if (!signal.aborted) replace();
        });
      });
    } else {
      replace();
    }
    return () => {
      controller.abort();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [sessionId, pageNumber, page, width, image, recentPages, tile, viewportAspect]);

  useLayoutEffect(() => {
    if (visible && image?.page === page && image.width === width) lastVisible.current = image;
  }, [visible, image, page, width]);

  // The parent installs the new render window in a layout effect. A reused
  // preview may already be ready on the very first commit of a zoom.
  useEffect(() => {
    if (error && visible) onFailure?.();
    if (error || (image?.page === page && image.width === width)) onSettled?.(pageNumber - 1);
  }, [image, page, pageNumber, width, error, visible, onSettled, onFailure]);

  if (!image || image.page !== page) {
    if (tile) return null;
    return <div className="native-pdf-page-status">{error ? `Page render failed: ${error}` : "Rendering page..."}</div>;
  }
  if (recentPages || tile) return (
    <>
      <DecodedImage image={image.decoded} />
      {patch && patch.image.page === page && patch.image.width === width && (
        <div className="native-pdf-tiles" data-viewport-detail aria-hidden
          style={pdfTileStyle(patch.area, width, patch.rows)}>
          <DecodedImage image={patch.image.decoded} />
        </div>
      )}
    </>
  );
  return <img className="native-pdf-page-image" src={image.url} alt="" draggable={false} />;
});


// Reuse the exact image that passed decode(), including when it comes back
// from the recent-page cache. React owns the host, not the detached image.
function DecodedImage({ image }: { image: HTMLImageElement }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    image.className = "native-pdf-page-image";
    image.alt = "";
    image.draggable = false;
    host.current?.replaceChildren(image);
    return () => image.remove();
  }, [image]);
  return <span ref={host} />;
}
