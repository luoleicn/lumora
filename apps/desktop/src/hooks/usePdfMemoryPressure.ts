import { useSyncExternalStore } from "react";
import { clearNativePageCaches } from "../lib/nativePdfRenderer";
import { clearPdfSearchCache } from "../lib/pdfSearch";

let pressure = false;
const listeners = new Set<() => void>();

if (typeof window !== "undefined") {
  window.addEventListener("lumora-pdf-memory-pressure", (event) => {
    pressure = (event as CustomEvent<boolean>).detail;
    if (pressure) {
      clearNativePageCaches();
      clearPdfSearchCache();
    }
    for (const listener of listeners) listener();
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePdfMemoryPressure() {
  return useSyncExternalStore(subscribe, () => pressure);
}
