import { invoke } from "@tauri-apps/api/core";
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

const maxPaintRequests = 2;
let ownerCounter = Date.now() * 1000;

function rect(element: Element) {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { left, top, width, height };
}

// Keys must distinguish the same document opened in different tabs, and
// invalidate all queued callbacks on a tab switch or WebKit reload.
export function usePdfKitLayers(
  sessionId: string | undefined,
  scrollRef: RefObject<HTMLDivElement | null>,
  settled: (index: number) => void,
  onFailure: () => void,
  layoutKey?: object
) {
  const update = useRef<(mode?: "scroll") => void>(undefined);
  const callbacks = useRef({ settled, onFailure });
  const sync = useCallback((mode?: "scroll") => update.current?.(mode), []);

  useLayoutEffect(() => {
    callbacks.current = { settled, onFailure };
  }, [settled, onFailure]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!sessionId || !scroll) return;

    const owner = ++ownerCounter;
    const pending = new Set<string>();
    const retries = new WeakMap<HTMLElement, number>();
    const completed = new WeakMap<HTMLElement, { pixels: number; notify: typeof settled }>();
    let deferred = false;
    let revision = 0;
    let scrollSequence = 0;
    let scrollFrame: number | undefined;
    let origin = { x: 0, y: 0 };
    let last = "";
    let disposed = false;
    let failed = false;
    const root = document.documentElement;
    root.dataset.pdfUnderlay = String(owner);

    function fail(error: unknown) {
      if (disposed || failed) return;
      failed = true;
      console.warn("PDFKit layer unavailable, switching to PNG", error);
      callbacks.current.onFailure();
    }

    function current(page: HTMLElement, pixels: number) {
      return !disposed && !failed && scrollRef.current?.contains(page) && Number(page.dataset.pixels) === pixels;
    }

    function ready(page: HTMLElement, number: number, pixels: number) {
      if (!current(page, pixels)) return;
      const notify = callbacks.current.settled;
      const previous = completed.get(page);
      if (previous?.pixels === pixels && previous.notify === notify) return;
      completed.set(page, { pixels, notify });
      retries.delete(page);
      page.dataset.presented = String(pixels);
      notify(number - 1);
    }

    // Coordinates are read from the transformed document, so quick pinch
    // updates reuse the current pixels until a new backing width is committed.
    const send = () => {
      if (disposed || failed) return;
      const clip = rect(scroll);
      if (!clip.width || !clip.height) return;
      const elements = Array.from(scroll.querySelectorAll<HTMLElement>("[data-pdf-surface]"));
      const pages = elements.map((element) => ({
        number: Number(element.dataset.pdfSurface), pixels: Number(element.dataset.pixels), rect: rect(element)
      }));
      const geometry = { innerWidth: window.innerWidth, innerHeight: window.innerHeight, clip, pages };
      const offset = { x: scroll.scrollLeft, y: scroll.scrollTop };
      const key = JSON.stringify([geometry, offset]);
      if (key === last) return;
      last = key;
      origin = offset;
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
      scrollFrame = undefined;
      const frame = { ...geometry, owner, revision: ++revision, detach: false };
      void invoke<number>("pdfkit_layout", { frame }).then((mask) => {
        if (disposed || failed || mask === -2) return;
        if (!Number.isInteger(mask) || mask < 0) throw Error("Cannot attach native PDF layers");
        pages.forEach(({ number, pixels }, i) => {
          const element = elements[i];
          if (!current(element, pixels)) return;
          if (mask & (1 << i)) {
            ready(element, number, pixels);
            return;
          }
          const job = number + ":" + pixels;
          if (pending.has(job)) return;
          // Do not build a backlog of full-resolution bitmaps during rapid
          // page jumps. Re-read the current viewport when a slot frees up.
          if (pending.size >= maxPaintRequests) {
            deferred = true;
            return;
          }
          pending.add(job);
          void invoke<boolean>("pdfkit_paint", { sessionId, owner, number, pixels }).then((installed) => {
            pending.delete(job);
            if (disposed || failed) return;
            if (installed && current(element, pixels)) {
              ready(element, number, pixels);
            } else if (!installed && current(element, pixels)) {
              // A page may leave and re-enter during a draw. If a current
              // layer repeatedly rejects the surface, use the PNG fallback.
              if (retries.get(element) === pixels) return fail(Error("Cannot present PDF surface"));
              retries.set(element, pixels);
            }
            if (deferred || !installed || !current(element, pixels)) {
              deferred = false;
              last = "";
              send();
            }
          }).catch((error) => {
            pending.delete(job);
            if (current(element, pixels)) fail(error);
            else if (!disposed) {
              last = "";
              send();
            }
          });
        });
      }).catch(fail);
    };

    update.current = (mode) => {
      if (mode !== "scroll" || !revision) return send();
      if (scrollFrame !== undefined || disposed || failed) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = undefined;
        const base = revision;
        const sequence = ++scrollSequence;
        void invoke<number>("pdfkit_scroll", {
          owner, base, sequence, dx: scroll.scrollLeft - origin.x, dy: scroll.scrollTop - origin.y
        }).then((status) => {
          if (disposed || failed || base !== revision || sequence !== scrollSequence) return;
          if (status < 0) fail(Error("Cannot scroll PDF layers"));
          if (status === 0) {
            // The geometry IPC can arrive after the first offset on a new layout.
            last = "";
            send();
          }
        }).catch(fail);
      });
    };
    const resize = new ResizeObserver(send);
    resize.observe(scroll);
    window.addEventListener("resize", send);
    const detach = () => {
      if (disposed) return;
      disposed = true;
      update.current = undefined;
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
      resize.disconnect();
      window.removeEventListener("resize", send);
      if (root.dataset.pdfUnderlay === String(owner)) delete root.dataset.pdfUnderlay;
      const frame = { owner, revision: ++revision, detach: true, innerWidth: 1, innerHeight: 1,
        clip: { left: 0, top: 0, width: 0, height: 0 }, pages: [] };
      void invoke("pdfkit_layout", { frame }).catch(() => {});
    };
    window.addEventListener("pagehide", detach);
    return () => {
      window.removeEventListener("pagehide", detach);
      detach();
    };
  }, [sessionId, scrollRef]);

  useLayoutEffect(sync, [sync, sessionId, layoutKey]);
  return sync;
}
