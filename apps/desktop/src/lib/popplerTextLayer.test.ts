// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { fitPopplerWords, popplerSelectionRects } from "./popplerTextLayer";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("fits repeated Latin words and long CJK runs to the PDF width, independently of screen zoom", () => {
  const measure = vi.fn((text: string) => text === "models" ? 3.5 : 30);
  const latin = { text: "models", left: 21, top: 10, width: 5, height: 1.5 };
  const chinese = { text: "本文介绍不同的实验结果，尝试使用鼠标框选这些文字来验证定位。", left: 11, top: 34, width: 55, height: 1.8 };
  const scales = fitPopplerWords([latin, { ...latin, top: 20 }, chinese], { width: 600, height: 840 }, measure);
  expect(measure).toHaveBeenCalledTimes(2);
  expect(scales[0]).toBe(scales[1]);
  for (const zoom of [1, 1.25, 2]) {
    expect(scales[0] * 3.5 * 0.015 * 840 * zoom).toBeCloseTo(30 * zoom);
    expect(scales[2] * 30 * 0.018 * 840 * zoom).toBeCloseTo(330 * zoom);
  }
  expect(fitPopplerWords([latin], { width: 600, height: 840 }, () => 0)).toEqual([1]);
});

function layer(words: [string, number, number, number][]) {
  const host = document.createElement("div");
  host.className = "native-pdf-text-layer";
  host.dataset.engine = "poppler";
  document.body.append(host);
  const nodes = words.map(([word, x, y, width], i) => {
    const span = document.createElement("span");
    span.dataset.pdfWord = String(i);
    span.getBoundingClientRect = () => new DOMRect(x, y, width, 16);
    const text = document.createTextNode(word);
    span.append(text, " ");
    host.appendChild(span);
    return text;
  });
  return { nodes, host, range: document.createRange() };
}

it("records a single box per line without duplicate element or whitespace rectangles", () => {
  const { nodes, range } = layer([["first", 20, 30, 32], ["second", 56, 30, 45], ["next", 20, 49, 30]]);
  range.setStart(nodes[0], 0);
  range.setEnd(nodes[2], 4);
  expect(popplerSelectionRects(range)).toMatchObject([
    { x: 20, y: 30, width: 81, height: 16 },
    { x: 20, y: 49, width: 30, height: 16 }
  ]);
});

it("uses the browser's partial character widths but clips the highlight to the PDF line", () => {
  const { nodes, range } = layer([["部分文字", 20, 30, 60]]);
  range.setStart(nodes[0], 1);
  range.setEnd(nodes[0], 3);
  const partial = document.createRange();
  partial.getBoundingClientRect = () => new DOMRect(35, 25, 30, 27);
  vi.spyOn(document, "createRange").mockReturnValue(partial);
  expect(popplerSelectionRects(range)).toMatchObject([{ x: 35, y: 30, width: 30, height: 16 }]);
  expect(partial.startOffset).toBe(1);
  expect(partial.endOffset).toBe(3);
});

it("does not bridge the column gutter or replace WebKit's geometry", () => {
  const { nodes, range, host } = layer([["left", 20, 30, 32], ["right", 160, 30, 30]]);
  range.setStart(nodes[0], 0);
  range.setEnd(nodes[1], 5);
  expect(popplerSelectionRects(range)).toHaveLength(2);
  host.dataset.engine = "pdfkit";
  expect(popplerSelectionRects(range)).toBeUndefined();
});
