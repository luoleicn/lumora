import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  loadNativePdfPageText,
  type NativePdfLink,
  type NativePdfPageInfo
} from "../lib/nativePdfRenderer";
import { nativeFindBoxes } from "../lib/pdfSearch";
import { detectTextUrlLinks } from "../lib/pdfTextLinks";
import { hasXmlParseError, stripNonXmlCharacters } from "../lib/pdfTextXml";

type NativePdfWord = {
  key: string;
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
};

type NativePdfTextLayerProps = {
  sessionId: string;
  pageNumber: number;
  page: NativePdfPageInfo;
  cssHeight: number;
  visible: boolean;
  findQuery?: string;
  activeMatch?: number;
  onTextLinks?: (pageNumber: number, links: NativePdfLink[]) => void;
};

export const NativePdfTextLayer = memo(function NativePdfTextLayer({
  sessionId,
  pageNumber,
  page,
  cssHeight,
  visible,
  findQuery,
  activeMatch,
  onTextLinks
}: NativePdfTextLayerProps) {
  const [markup, setMarkup] = useState<string>();
  const onTextLinksRef = useRef(onTextLinks);

  useEffect(() => {
    onTextLinksRef.current = onTextLinks;
  }, [onTextLinks]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadNativePdfPageText(sessionId, pageNumber, { visible, signal }).then((value) => {
      if (!signal.aborted) setMarkup(value);
    }).catch(() => {
      if (!signal.aborted) setMarkup("");
    });
    return () => controller.abort();
  }, [pageNumber, sessionId, visible]);

  const words = useMemo(
    () => parseNativePdfWords(markup, page),
    [markup, page]
  );

  const boxes = useMemo(() => nativeFindBoxes(words, findQuery ?? ""), [words, findQuery]);

  // Reported from the text layer because the word boxes are the only place a
  // URL printed as plain text (no annotation) can be recovered from.
  useEffect(() => {
    if (markup === undefined) {
      return;
    }
    onTextLinksRef.current?.(pageNumber, detectTextUrlLinks(
      words.map((word) => ({
        text: word.text,
        x: word.left / 100,
        y: word.top / 100,
        width: word.width / 100,
        height: word.height / 100
      })),
      page.links
    ));
  }, [markup, page.links, pageNumber, words]);

  return (
    <div className="react-pdf__Page__textContent native-pdf-text-layer">
      {boxes.map(({ matchIndex, left, top, width, height }, i) => (
        <span key={`find-${i}`} aria-hidden
          className={matchIndex === activeMatch ? "search-highlight-rect active" : "search-highlight-rect"}
          style={{ left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }}
        />
      ))}
      {words.map((word) => (
        <span
          key={word.key}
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
      ))}
    </div>
  );
});

function parseNativePdfWords(markup: string | undefined, page: NativePdfPageInfo): NativePdfWord[] {
  if (!markup || page.width <= 0 || page.height <= 0) {
    return [];
  }
  const document = new DOMParser().parseFromString(
    stripNonXmlCharacters(markup),
    "application/xhtml+xml"
  );
  if (hasXmlParseError(document)) {
    // The tree still holds whatever parsed before the error, so a truncated
    // layer would otherwise pass unnoticed as "this page has less text".
    console.error("Native PDF text layer XML is malformed; the page text is incomplete.");
  }
  return Array.from(document.querySelectorAll("word")).slice(0, 5000).flatMap((element, index) => {
    const xMin = Number.parseFloat(element.getAttribute("xMin") ?? "");
    const yMin = Number.parseFloat(element.getAttribute("yMin") ?? "");
    const xMax = Number.parseFloat(element.getAttribute("xMax") ?? "");
    const yMax = Number.parseFloat(element.getAttribute("yMax") ?? "");
    if (![xMin, yMin, xMax, yMax].every(Number.isFinite) || xMax <= xMin || yMax <= yMin) {
      return [];
    }
    return [{
      key: `${index}-${xMin.toFixed(2)}-${yMin.toFixed(2)}`,
      text: element.textContent ?? "",
      left: xMin / page.width * 100,
      top: yMin / page.height * 100,
      width: (xMax - xMin) / page.width * 100,
      height: (yMax - yMin) / page.height * 100
    }];
  });
}
