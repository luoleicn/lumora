// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Paper } from "@lumora/shared";
import { mapHitsToPapers, searchLibrary, type LibrarySearchResults } from "../lib/searchIndex";
import { useSearchSnippets } from "./useSearchSnippets";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function Snippets({ results, papers }: { results: LibrarySearchResults; papers: Paper[] }) {
  const values = useSearchSnippets(results, papers);
  return <div>{papers.map(({ id }) => values?.get(id)).join(" ")}</div>;
}

it("preserves late folder hits, requests only visible snippets and rejects stale responses", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const hits = Array.from({ length: 250 }, (_, i) => ({
      paperId: `p${i}`, rowId: i + 1, tier: 2, score: 1, matchedFields: ["body"]
    }));
    const ipc = vi.mocked(invoke);
    ipc.mockResolvedValueOnce(hits);
    const first = await searchLibrary("old");
    expect(ipc).toHaveBeenCalledWith("db_search_library", { query: "old" });
    const folder = [{ id: "p249" }, { id: "p204" }] as Paper[];
    const scope = mapHitsToPapers(first.hits, folder);
    expect(scope.map((p) => p.id)).toEqual(["p204", "p249"]);
    let resolveOld!: (value: unknown) => void;
    ipc.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    await act(async () => root.render(<Snippets results={first} papers={scope.slice(1)} />));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(ipc).toHaveBeenLastCalledWith("db_search_snippets", {
      query: "old", rows: [{ paperId: "p249", rowId: 250, tier: 2 }]
    });
    ipc.mockResolvedValueOnce({ p204: "result", p249: "new" });
    const second = { ...first, query: "new" };
    await act(async () => root.render(<Snippets results={second} papers={scope} />));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    await act(async () => resolveOld({ p249: "old" }));
    expect(host.textContent).toBe("result new");
    await act(async () => root.render(<Snippets results={second} papers={scope.slice(1)} />));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(ipc).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
