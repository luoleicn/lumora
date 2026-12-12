import { expect, it } from "vitest";
import { wordEdge } from "./pdfWordSelection";

const words = [
  { left: 10, top: 10, width: 4, height: 2, text: "line" },
  { left: 15, top: 10, width: 2, height: 2, text: "22" },
  { left: 10, top: 14, width: 4, height: 2, text: "line" }
];

it("snaps a same-line drag in the margin to the appropriate word end", () => {
  expect(wordEdge(words, 0, 25, 11)).toEqual({ index: 1, after: true });
  expect(wordEdge(words, 1, 8, 11)).toEqual({ index: 0, after: false });
});

it("does not interfere with character selection or multi-line dragging", () => {
  expect(wordEdge(words, 0, 16, 11)).toBeUndefined();
  expect(wordEdge(words, 0, 23, 15)).toBeUndefined();
});
