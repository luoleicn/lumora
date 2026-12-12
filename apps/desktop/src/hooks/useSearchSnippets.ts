import { useEffect, useState } from "react";
import type { Paper } from "@lumora/shared";
import { loadSearchSnippets, type LibrarySearchResults } from "../lib/searchIndex";

type SnippetWindow = { results: LibrarySearchResults; snippets: Map<string, string> };

// PaperList already overscans the viewport. Let fast scrolling settle before
// asking FTS for any missing context, and never mix two rankings' snippets.
export function useSearchSnippets(results: LibrarySearchResults | undefined, visible: Paper[]) {
  const [cache, setCache] = useState<SnippetWindow>();
  const snippets = results && cache?.results === results ? cache.snippets : undefined;
  useEffect(() => {
    if (!results) {
      setCache(undefined);
      return;
    }
    const missing = visible.flatMap(({ id }) => {
      const hit = results.byId.get(id);
      return hit && !snippets?.has(id) ? [hit] : [];
    });
    if (!missing.length) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      void loadSearchSnippets(results.query, missing).then((values) => {
        if (stale) return;
        const next = new Map(snippets);
        for (const hit of missing) next.set(hit.paperId, values[hit.paperId] ?? "");
        // Bound history, retaining all visible rows even on very tall screens.
        if (next.size > 256) {
          const keep = new Set(visible.map((paper) => paper.id));
          for (const id of next.keys()) {
            if (next.size <= 256) break;
            if (!keep.has(id)) next.delete(id);
          }
        }
        setCache({ results, snippets: next });
      }).catch((error) => {
        if (!stale) console.warn("Could not load search snippets", error);
      });
    }, 35);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [results, visible, snippets]);
  return snippets;
}
