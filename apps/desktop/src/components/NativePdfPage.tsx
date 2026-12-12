import { memo, useLayoutEffect, useRef, useState } from "react";
import type { DecodedPage, PdfDecodedPages } from "../lib/pdfDecodedPages";
import { normalizeNativePdfPixelWidth, renderNativePdfPage } from "../lib/nativePdfRenderer";

type NativePdfPageProps = {
  sessionId: string;
  pageNumber: number;
  cssWidth: number;
  devicePixelRatio: number;
  visible: boolean;
  recentPages?: PdfDecodedPages;
  onSettled?: (index: number) => void;
  onFailure?: () => void;
};

export const NativePdfPage = memo(function NativePdfPage({
  sessionId,
  pageNumber,
  cssWidth,
  devicePixelRatio,
  visible,
  recentPages,
  onSettled,
  onFailure
}: NativePdfPageProps) {
  const width = normalizeNativePdfPixelWidth(cssWidth * devicePixelRatio);
  const page = `${sessionId}:${pageNumber}`;
  const [image, setImage] = useState<DecodedPage>();
  const lastVisible = useRef<DecodedPage>(undefined);
  const [error, setError] = useState<string>();
  const urls = useRef(new Set<string>());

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
    for (const url of urls.current) {
      if (url !== image?.url) {
        URL.revokeObjectURL(url);
        urls.current.delete(url);
      }
    }
  }, [image]);

  useLayoutEffect(() => {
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
    void renderNativePdfPage(sessionId, pageNumber, width, { signal, visible })
      .then(async (blob) => {
        if (signal.aborted) return;
        const url = URL.createObjectURL(blob);
        const next = new Image();
        next.src = url;
        try {
          await next.decode();
          if (signal.aborted) return;
          urls.current.add(url);
          setImage({ page, width, url, decoded: next });
        } finally {
          if (!urls.current.has(url)) URL.revokeObjectURL(url);
        }
      })
      .catch((reason) => {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => controller.abort();
  }, [sessionId, pageNumber, page, width, visible, image, recentPages]);

  useLayoutEffect(() => {
    if (visible && image?.page === page && image.width === width) lastVisible.current = image;
    if (error && visible) onFailure?.();
    if (error || (image?.page === page && image.width === width)) onSettled?.(pageNumber - 1);
  }, [image, page, pageNumber, width, error, visible, onSettled, onFailure]);

  if (!image || image.page !== page) {
    return <div className="native-pdf-page-status">{error ? `Page render failed: ${error}` : "Rendering page..."}</div>;
  }
  if (recentPages) return <DecodedImage image={image.decoded} />;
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
