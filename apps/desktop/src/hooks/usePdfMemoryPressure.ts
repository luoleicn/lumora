import { useSyncExternalStore } from "react";
import { clearNativePageCaches } from "../lib/nativePdfRenderer";
import { clearPdfSearchCache } from "../lib/pdfSearch";

let pressure = false;
const listeners = new Set<() => void>();

function setPressure(next: boolean) {
  pressure = next;
  if (pressure) {
    clearNativePageCaches();
    clearPdfSearchCache();
  }
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  let recovery: number | undefined;
  window.addEventListener("lumora-pdf-memory-pressure", (event) => {
    window.clearTimeout(recovery);
    setPressure((event as CustomEvent<boolean>).detail);
  });
  // GMemoryMonitor sends warnings without a matching recovery event.
  // Resume prefetching only after 30 seconds without another warning.
  window.addEventListener("lumora-pdf-low-memory", () => {
    window.clearTimeout(recovery);
    setPressure(true);
    recovery = window.setTimeout(() => setPressure(false), 30_000);
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePdfMemoryPressure() {
  return useSyncExternalStore(subscribe, () => pressure);
}
