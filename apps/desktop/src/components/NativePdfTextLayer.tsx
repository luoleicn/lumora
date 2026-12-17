import { memo, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  loadNativePdfPageLinks,
  loadNativePdfPageText,
  type NativePdfInternalLinkTarget,
  type NativePdfPageInfo
} from "../lib/nativePdfRenderer";
import { nearestWordEdge, wordEdge } from "../lib/pdfWordSelection";
import { popplerWordScales, selectionFont } from "../lib/popplerTextLayer";
import { nativeFindBoxes } from "../lib/pdfSearch";
import { detectTextUrlLinks } from "../lib/pdfTextLinks";
import { NativePdfLinkLayer } from "./NativePdfLinkLayer";

type NativePdfTextLayerProps = {
  sessionId: string;
  pageNumber: number;
  page: NativePdfPageInfo;
  engine: "poppler" | "pdfkit";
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
  engine,
  cssHeight,
  visible,
  findQuery,
  activeMatch,
  pageCount,
  onInternalLink,
  onExternalLink
}: NativePdfTextLayerProps) {
  const deferredLinks = engine === "poppler";
  const [content, setContent] = useState<Awaited<ReturnType<typeof loadNativePdfPageText>>>();
  const [annotations, setAnnotations] = useState(page.links);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadNativePdfPageText(sessionId, pageNumber, page, pageCount, { visible, signal }).then((value) => {
      if (!signal.aborted) setContent(value);
    }).catch((error) => {
      if (!signal.aborted) console.warn("Failed to load PDF text", error);
    });
    // Linux's document-level link index can take longer than the visible
    // text. Neither operation should block the other or the first image.
    if (deferredLinks) {
      void loadNativePdfPageLinks(sessionId, pageNumber, pageCount, { visible, signal }).then((links) => {
        if (!signal.aborted) setAnnotations(links);
      }).catch((error) => {
        if (!signal.aborted) console.warn("Failed to load PDF links", error);
      });
    }
    return () => controller.abort();
  }, [pageNumber, sessionId, page, pageCount, visible, deferredLinks]);

  const boxes = useMemo(() => nativeFindBoxes(content?.words ?? [], findQuery ?? ""), [content, findQuery]);
  const links = useMemo(() => {
    const fallback = deferredLinks ? annotations : page.links;
    if (!content) return fallback;
    const annotated = content.links.length ? content.links : fallback;
    const detected = detectTextUrlLinks(content.words.map((word) => ({
      text: word.text, x: word.left / 100, y: word.top / 100,
      width: word.width / 100, height: word.height / 100
    })), annotated);
    return detected.length ? [...annotated, ...detected] : annotated;
  }, [content, page, annotations, deferredLinks]);

  const drag = useRef<{ span: HTMLElement | null; x: number; y: number; pointer: number }>(undefined);
  function startSelection(event: PointerEvent<HTMLDivElement>) {
    const span = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-pdf-word]") : null;
    const inMargin = engine === "poppler" && event.target === event.currentTarget;
    drag.current = (span || inMargin) && event.button === 0 && !event.shiftKey
      ? { span, x: event.clientX, y: event.clientY, pointer: event.pointerId } : undefined;
  }

  function finishSelection(event: PointerEvent<HTMLDivElement>) {
    const from = drag.current;
    drag.current = undefined;
    const layer = event.currentTarget;
    if (!content || !from || event.pointerId !== from.pointer || Math.abs(from.x - event.clientX) < 3) return;
    if (from.span && event.target !== layer) return;
    const bounds = layer.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const x = (client: number) => (client - bounds.left) * 100 / bounds.width;
    const y = (client: number) => (client - bounds.top) * 100 / bounds.height;
    const start = !from.span ? nearestWordEdge(content.words, x(from.x), y(from.y)) : undefined;
    const end = event.target !== layer ? undefined : engine === "poppler"
      ? nearestWordEdge(content.words, x(event.clientX), y(event.clientY))
      : wordEdge(content.words, Number(from.span?.dataset.pdfWord), x(event.clientX), y(event.clientY));
    if (!start && !end) return;
    // Run before PdfReader's own pointer-up timer reads the annotation quote.
    window.setTimeout(() => {
      const selection = window.getSelection();
      if (!selection?.anchorNode || !selection.focusNode || !layer.isConnected ||
          !(from.span ?? layer).contains(selection.anchorNode)) return;
      const endpoint = (edge: ReturnType<typeof nearestWordEdge>) => {
        if (!edge) return;
        const node = layer.querySelector('[data-pdf-word="' + edge.index + '"]')?.firstChild;
        if (node?.nodeType === Node.TEXT_NODE) return { node, offset: edge.after ? node.textContent!.length : 0 };
      };
      const anchor = endpoint(start);
      const focus = endpoint(end);
      if (anchor && layer.contains(selection.focusNode)) {
        selection.setBaseAndExtent(anchor.node, anchor.offset,
          focus?.node ?? selection.focusNode, focus?.offset ?? selection.focusOffset);
      } else if (focus) {
        selection.extend(focus.node, focus.offset);
      }
    }, 0);
  }

  const words = content?.words;
  const scales = useMemo(() => engine === "poppler" && words ? popplerWordScales(words, page) : undefined,
    [engine, words, page]);
  // Changing the active match should only reconcile highlight rectangles.
  const spans = useMemo(() => words?.map((word, index) => (
    <span
      key={index}
      data-pdf-word={index}
      style={{
        left: `${word.left.toFixed(3)}%`,
        top: `${word.top.toFixed(3)}%`,
        // The transform scales the clipping box as well as its contents.
        width: `${(word.width / (scales?.[index] ?? 1)).toFixed(4)}%`,
        transform: scales ? `scaleX(${scales[index]})` : undefined,
        height: `${word.height.toFixed(3)}%`,
        fontSize: `${Math.max(1, word.height * cssHeight / 100).toFixed(2)}px`
      }}
    >
      {word.text}{" "}
    </span>
  )), [words, scales, cssHeight]);

  return (
    <>
      <div className="react-pdf__Page__textContent native-pdf-text-layer" data-engine={engine}
        style={scales ? { fontFamily: selectionFont } : undefined}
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
