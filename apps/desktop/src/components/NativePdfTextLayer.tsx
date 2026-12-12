import { memo, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  loadNativePdfPageText,
  type NativePdfInternalLinkTarget,
  type NativePdfPageInfo
} from "../lib/nativePdfRenderer";
import { wordEdge } from "../lib/pdfWordSelection";
import { nativeFindBoxes } from "../lib/pdfSearch";
import { detectTextUrlLinks } from "../lib/pdfTextLinks";
import { NativePdfLinkLayer } from "./NativePdfLinkLayer";

type NativePdfTextLayerProps = {
  sessionId: string;
  pageNumber: number;
  page: NativePdfPageInfo;
  cssHeight: number;
  visible: boolean;
  findQuery?: string;
  activeMatch?: number;
  pageCount: number;
  onInternalLink: (target: NativePdfInternalLinkTarget) => void;
  onExternalLink: (url: string) => void;
};

export const NativePdfTextLayer = memo(function NativePdfTextLayer({
  sessionId,
  pageNumber,
  page,
  cssHeight,
  visible,
  findQuery,
  activeMatch,
  pageCount,
  onInternalLink,
  onExternalLink
}: NativePdfTextLayerProps) {
  const [content, setContent] = useState<Awaited<ReturnType<typeof loadNativePdfPageText>>>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadNativePdfPageText(sessionId, pageNumber, page, pageCount, { visible, signal }).then((value) => {
      if (!signal.aborted) setContent(value);
    }).catch((error) => {
      if (!signal.aborted) console.warn("Failed to load PDF text", error);
    });
    return () => controller.abort();
  }, [pageNumber, sessionId, page, pageCount, visible]);

  const boxes = useMemo(() => nativeFindBoxes(content?.words ?? [], findQuery ?? ""), [content, findQuery]);
  const links = useMemo(() => {
    if (!content) return page.links;
    const annotated = content.links.length ? content.links : page.links;
    const detected = detectTextUrlLinks(content.words.map((word) => ({
      text: word.text, x: word.left / 100, y: word.top / 100,
      width: word.width / 100, height: word.height / 100
    })), annotated);
    return detected.length ? [...annotated, ...detected] : annotated;
  }, [content, page]);

  const drag = useRef<{ span: HTMLElement; x: number; pointer: number }>(undefined);
  function startSelection(event: PointerEvent<HTMLDivElement>) {
    const span = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-pdf-word]") : null;
    drag.current = span && event.button === 0 && !event.shiftKey
      ? { span, x: event.clientX, pointer: event.pointerId } : undefined;
  }

  function finishSelection(event: PointerEvent<HTMLDivElement>) {
    const from = drag.current;
    drag.current = undefined;
    const layer = event.currentTarget;
    if (!content || !from || event.pointerId !== from.pointer || event.target !== layer ||
        Math.abs(from.x - event.clientX) < 3) return;
    const bounds = layer.getBoundingClientRect();
    const end = wordEdge(content.words, Number(from.span.dataset.pdfWord),
      (event.clientX - bounds.left) * 100 / bounds.width, (event.clientY - bounds.top) * 100 / bounds.height);
    if (!end) return;
    // Run before PdfReader's own pointer-up timer reads the annotation quote.
    window.setTimeout(() => {
      const selection = window.getSelection();
      if (!selection?.anchorNode || !from.span.contains(selection.anchorNode) || !layer.isConnected) return;
      const node = layer.querySelector('[data-pdf-word="' + end.index + '"]')?.firstChild;
      if (node?.nodeType === Node.TEXT_NODE) selection.extend(node, end.after ? node.textContent!.length : 0);
    }, 0);
  }

  // Changing the active match should only reconcile highlight rectangles.
  const spans = useMemo(() => content?.words.map((word, index) => (
    <span
      key={index}
      data-pdf-word={index}
      style={{
        left: `${word.left.toFixed(3)}%`,
        top: `${word.top.toFixed(3)}%`,
        width: `${word.width.toFixed(3)}%`,
        height: `${word.height.toFixed(3)}%`,
        fontSize: `${Math.max(1, word.height * cssHeight / 100).toFixed(2)}px`
      }}
    >
      {word.text}{" "}
    </span>
  )), [content, cssHeight]);

  return (
    <>
      <div className="react-pdf__Page__textContent native-pdf-text-layer"
        onPointerDown={startSelection} onPointerUp={finishSelection} onPointerCancel={() => { drag.current = undefined; }}>
        {boxes.map(({ matchIndex, left, top, width, height }, i) => (
          <span key={`find-${i}`} aria-hidden
            className={matchIndex === activeMatch ? "search-highlight-rect active" : "search-highlight-rect"}
            style={{ left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }}
          />
        ))}
        {spans}
      </div>
      <NativePdfLinkLayer links={links} onInternalLink={onInternalLink} onExternalLink={onExternalLink} />
    </>
  );
});
