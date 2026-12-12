import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Page, type PageProps } from "react-pdf";

type MacPdfPageProps = {
  index: number;
  width: number;
  height: number;
  pixelRatio: number;
  onLoad: (index: number, ratio: number) => void;
  onTextReady: () => void;
  onSettled: (index: number) => void;
};

// React-PDF clears its canvas when scale changes. Keep the last successful
// Page keyed by resolution until its replacement paints. Only the current
// layer may own selectable text, links or accessibility content.
export const MacPdfPage = memo(function MacPdfPage({
  index, width, height, pixelRatio, onLoad, onTextReady, onSettled
}: MacPdfPageProps) {
  const frame = useMemo(() => ({ width, pixelRatio, key: `${width}:${pixelRatio}` }), [width, pixelRatio]);
  const [painted, setPainted] = useState<typeof frame>();
  const current = useRef<typeof frame | undefined>(undefined);
  useLayoutEffect(() => {
    current.current = frame;
    return () => { current.current = undefined; };
  }, [frame]);

  // Reversing an unfinished zoom can restore the original canvas without
  // another render callback. Unblock the adjacent pages in that case too.
  useEffect(() => {
    if (painted?.key === frame.key) onSettled(index);
  }, [frame, index, onSettled, painted]);

  const onLoadSuccess: PageProps["onLoadSuccess"] = (page) => {
    if (current.current === frame) onLoad(index, page.originalHeight / page.originalWidth);
  };
  function finish(success: boolean) {
    if (current.current !== frame) return;
    if (success) setPainted(frame);
    else onSettled(index);
  }

  const layers = painted && painted.key !== frame.key ? [painted, frame] : [frame];
  return (
    <div className="mac-pdf-page" style={{ width, height }}>
      {layers.map((layer) => {
        const previous = layer !== frame;
        return (
          <div
            key={layer.key}
            aria-hidden={previous || undefined}
            className={previous ? "mac-pdf-previous" : undefined}
            style={previous ? { transform: `scale(${width / layer.width})` } : undefined}
          >
            <Page
              pageNumber={index + 1}
              width={layer.width}
              devicePixelRatio={layer.pixelRatio}
              renderTextLayer={!previous}
              renderAnnotationLayer={!previous}
              loading={painted ? null : undefined}
              onLoadSuccess={previous ? undefined : onLoadSuccess}
              onRenderTextLayerSuccess={previous ? undefined : onTextReady}
              onRenderSuccess={previous ? undefined : () => finish(true)}
              onLoadError={previous ? undefined : () => finish(false)}
              onRenderError={previous ? undefined : () => finish(false)}
            />
          </div>
        );
      })}
    </div>
  );
});
