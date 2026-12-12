import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { findInNativePdfText } from "./nativePdfRenderer";
import { pageSearchResults } from "./pdfSearch";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("maps sparse counts and large match numbers without expanding the result list", () => {
  const matches = pageSearchResults([0, 2, 0, 1000000, 0]);
  expect(matches.length).toBe(1000002);
  expect(matches.at(0)).toMatchObject({ pageIndex: 1, pageMatchIndex: 0 });
  expect(matches.at(2)).toMatchObject({ pageIndex: 3, pageMatchIndex: 0 });
  expect(matches.at(1000001)).toMatchObject({ pageIndex: 3, pageMatchIndex: 999999 });
  expect(matches.at(-1)).toBeUndefined();
  expect(matches.at(1000002)).toBeUndefined();
});

it("reports partial counts and preserves empty pages between batches", async () => {
  vi.mocked(invoke).mockReset().mockResolvedValueOnce([2, 0]).mockResolvedValueOnce([0, 1]);
  const progress = vi.fn();
  const results = await findInNativePdfText("abc", "q", 4, () => false, progress);
  expect(progress).toHaveBeenCalledExactlyOnceWith(2);
  expect(invoke).toHaveBeenLastCalledWith("native_pdf_search", { sessionId: "abc", query: "q", start: 2 });
  expect(results.at(2)).toMatchObject({ pageIndex: 3, pageMatchIndex: 0 });
});

it("stops making requests once the user changes the query", async () => {
  let cancelled = false;
  vi.mocked(invoke).mockReset().mockImplementation(async () => { cancelled = true; return [1]; });
  const progress = vi.fn();
  const results = await findInNativePdfText("abc", "q", 100, () => cancelled, progress);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(progress).not.toHaveBeenCalled();
  expect(results.length).toBe(0);
});
