import { memo, useLayoutEffect, useRef, useState } from "react";
import { normalizeNativePdfPixelWidth, renderNativePdfPage } from "../lib/nativePdfRenderer";

type NativePdfPageProps = {
  sessionId: string;
  pageNumber: number;
  cssWidth: number;
  devicePixelRatio: number;
  visible: boolean;
};

export const NativePdfPage = memo(function NativePdfPage({
  sessionId,
  pageNumber,
  cssWidth,
  devicePixelRatio,
  visible
}: NativePdfPageProps) {
  const width = normalizeNativePdfPixelWidth(cssWidth * devicePixelRatio);
  const page = `${sessionId}:${pageNumber}`;
  const [image, setImage] = useState<{ page: string; width: number; url: string }>();
  const [error, setError] = useState<string>();
  const urls = useRef(new Set<string>());

  // Keep displaying the last decoded image during zoom and resize. Release
  // its URL only after React has committed the replacement to the DOM.
  useLayoutEffect(() => {
    const owned = urls.current;
    return () => {
      for (const url of owned) URL.revokeObjectURL(url);
      owned.clear();
    };
  }, [page]);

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
          setImage({ page, width, url });
        } finally {
          if (!urls.current.has(url)) URL.revokeObjectURL(url);
        }
      })
      .catch((reason) => {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => controller.abort();
  }, [sessionId, pageNumber, page, width, visible, image]);

  if (!image || image.page !== page) {
    return <div className="native-pdf-page-status">{error ? `Page render failed: ${error}` : "Rendering page..."}</div>;
  }
  return <img className="native-pdf-page-image" src={image.url} alt="" draggable={false} />;
});
