// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { PdfDecodedPages } from "../lib/pdfDecodedPages";
import { NativePdfPage } from "./NativePdfPage";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let host: HTMLDivElement;
let root: Root;
let decode: () => void;
const revoke = vi.fn();
let sequence = 0;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("URL", { createObjectURL: () => `blob:${++sequence}`, revokeObjectURL: revoke });
  vi.stubGlobal("Image", function () {
    const image = document.createElement("img");
    image.decode = () => new Promise<void>((resolve) => { decode = resolve; });
    return image;
  });
  vi.mocked(invoke).mockResolvedValue(new ArrayBuffer(10));
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function render(sessionId: string, width: number) {
  await act(async () => {
    root.render(<NativePdfPage sessionId={sessionId} pageNumber={1} cssWidth={width} devicePixelRatio={1} visible />);
  });
}

it("retains the last page until its replacement is decoded and releases obsolete URLs", async () => {
  await render("session-A", 850);
  await act(async () => decode());
  const first = host.querySelector("img")!.getAttribute("src");
  await render("session-A", 1700);
  const obsolete = decode;
  expect(host.querySelector("img")?.getAttribute("src")).toBe(first);
  await render("session-A", 1400);
  await act(async () => obsolete());
  expect(host.querySelector("img")?.getAttribute("src")).toBe(first);
  expect(revoke).not.toHaveBeenCalledWith(first);
  await act(async () => decode());
  expect(revoke).toHaveBeenCalledWith(first);
  expect(host.querySelector("img")?.getAttribute("src")).not.toBe(first);
  await act(async () => root.render(null));
  expect(revoke).toHaveBeenCalledTimes(3);
});

it("reuses a normalized page width on remount without sharing images across document hashes", async () => {
  await render("session-B", 700.2);
  await act(async () => decode());
  await act(async () => root.render(null));
  await render("session-B", 700.3);
  await act(async () => decode());
  expect(invoke).toHaveBeenCalledTimes(1);
  await render("session-C", 700);
  expect(host.querySelector("img")).toBeNull();
  await act(async () => decode());
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("reuses a recently visible PDFKit image on return and releases it with the reader", async () => {
  const { PdfDecodedPages } = await import("../lib/pdfDecodedPages");
  const recentPages = new PdfDecodedPages();
  const view = <NativePdfPage sessionId="kit" pageNumber={3} cssWidth={720}
    devicePixelRatio={2} visible recentPages={recentPages} />;
  await act(async () => root.render(view));
  await act(async () => decode());
  const first = host.querySelector("img");
  const url = first?.getAttribute("src");
  await act(async () => root.render(null));
  expect(revoke).not.toHaveBeenCalled();
  await act(async () => root.render(view));
  expect(host.querySelector("img")).toBe(first);
  expect(host.querySelector("img")?.getAttribute("src")).toBe(url);
  await act(async () => root.render(null));
  recentPages.clear();
  expect(revoke).toHaveBeenCalledExactlyOnceWith(url);
});

it("evicts the oldest decoded page when the Retina byte budget is exceeded", async () => {
  const { PdfDecodedPages } = await import("../lib/pdfDecodedPages");
  const recentPages = new PdfDecodedPages();
  const decoded = { naturalWidth: 3000, naturalHeight: 4000 } as HTMLImageElement;
  recentPages.put({ page: "a", width: 3000, url: "a", decoded });
  recentPages.put({ page: "b", width: 3000, url: "b", decoded });
  expect(revoke).toHaveBeenCalledExactlyOnceWith("a");
  expect(recentPages.take("a", 3000)).toBeUndefined();
  expect(recentPages.take("b", 1500)).toBeUndefined();
  recentPages.clear();
  expect(revoke).toHaveBeenCalledWith("b");
});

it("promotes a prefetch without decoding a second time", async () => {
  const props = { sessionId: "promoted", pageNumber: 4, cssWidth: 700, devicePixelRatio: 2 };
  await act(async () => root.render(<NativePdfPage {...props} visible={false} />));
  const firstDecode = decode;
  await act(async () => root.render(<NativePdfPage {...props} visible />));
  expect(decode).toBe(firstDecode);
  await act(async () => firstDecode());
  expect(host.querySelector("img")).not.toBeNull();
  expect(invoke).toHaveBeenCalledOnce();
});

async function zoomView(sessionId: string) {
  const recentPages = new PdfDecodedPages();
  const settle = vi.fn();
  host.className = "pdf-scroll";
  host.getBoundingClientRect = () => new DOMRect(0, 0, 856, 700);
  const draw = async (width: number) => act(async () => root.render(
    <NativePdfPage sessionId={sessionId} pageNumber={1} cssWidth={width} devicePixelRatio={2}
      recentPages={recentPages} onSettled={settle} visible viewportAspect={width > 800 ? 1.4 : undefined} />
  ));
  await draw(800);
  await act(async () => decode());
  const initial = host.querySelector("img")!;
  initial.getBoundingClientRect = () => new DOMRect(-163, -124, 1200, 1680);
  return { draw, settle, initial };
}

it("sharpens the visible area first and swaps both images only after the full page decodes", async () => {
  const { draw, settle, initial } = await zoomView("zoom");
  let nextFrame!: FrameRequestCallback;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { nextFrame = callback; return 1; });
  await draw(1200);
  expect(invoke).toHaveBeenLastCalledWith("native_pdf_render_tile", {
    sessionId: "zoom", pageNumber: 1, pixelWidth: 2400,
    tile: { x: 326, y: 248, width: 1712, height: 1400 }
  });
  await act(async () => decode());
  const detail = host.querySelector<HTMLImageElement>("[data-viewport-detail] img")!;
  expect(detail).not.toBeNull();
  expect(host.querySelector("img")).toBe(initial);
  expect(settle).toHaveBeenCalledOnce();
  await act(async () => nextFrame(10));
  expect(invoke).toHaveBeenLastCalledWith("native_pdf_render_page", {
    sessionId: "zoom", pageNumber: 1, pixelWidth: 2400
  });
  expect(host.querySelectorAll("img")).toHaveLength(2);
  expect(revoke).not.toHaveBeenCalled();
  await act(async () => decode());
  expect(host.querySelector("[data-viewport-detail]")).toBeNull();
  expect(host.querySelector("img")).not.toBe(initial);
  expect(revoke).toHaveBeenCalledWith(initial.src);
  expect(revoke).toHaveBeenCalledWith(detail.src);
  expect(settle).toHaveBeenCalledTimes(2);
  await draw(800);
  await act(async () => decode());
  host.querySelector("img")!.getBoundingClientRect = initial.getBoundingClientRect;
  await draw(1200);
  await act(async () => decode());
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(host.querySelector("[data-viewport-detail]")).toBeNull();
});

it("discards a late detail image after reversing zoom and falls back for uncroppable pages", async () => {
  const { draw, initial } = await zoomView("reverse");
  await draw(1200);
  const late = decode;
  await draw(800);
  await act(async () => late());
  expect(host.querySelector("img")).toBe(initial);
  expect(host.querySelector("[data-viewport-detail]")).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  vi.mocked(invoke).mockRejectedValueOnce(new Error("unsupported crop"));
  await draw(1100);
  expect(invoke).toHaveBeenLastCalledWith("native_pdf_render_page", {
    sessionId: "reverse", pageNumber: 1, pixelWidth: 2200
  });
  await act(async () => decode());
  expect(host.querySelector("img")).not.toBe(initial);
  expect(host.querySelector("[data-viewport-detail]")).toBeNull();
});

function observeTiles() {
  let deliver!: (entries: Partial<IntersectionObserverEntry>[]) => void;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: typeof deliver) { deliver = callback; }
    observe() {}
    disconnect = disconnect;
  });
  const change = async (on: number[], off: number[] = []) => {
    const target = (index: number) => host.querySelector(`[data-tile-index="${index}"]`)!;
    await act(async () => deliver([
      ...off.map((index) => ({ target: target(index), isIntersecting: false })),
      ...on.map((index) => ({ target: target(index), isIntersecting: true }))
    ]));
  };
  return { change, disconnect };
}

const enlarged = {
  sessionId: "tiles", pageNumber: 7, cssWidth: 2400, devicePixelRatio: 1.4,
  tilePlan: { pixels: 4800, rows: 6720, previewWidth: 1600 }, visible: true
};

it("loads only intersecting tiles, ignores obsolete decodes and preserves the preview", async () => {
  const { change, disconnect } = observeTiles();
  await act(async () => root.render(<NativePdfPage {...enlarged} />));
  await act(async () => decode());
  const preview = host.querySelector("img");
  expect(invoke).toHaveBeenCalledExactlyOnceWith("native_pdf_render_page", {
    sessionId: "tiles", pageNumber: 7, pixelWidth: 1600
  });
  await change([0]);
  const old = decode;
  await change([1], [0]);
  expect(invoke).toHaveBeenLastCalledWith("native_pdf_render_tile", {
    sessionId: "tiles", pageNumber: 7, pixelWidth: 4800,
    tile: { x: 1280, y: 0, width: 1281, height: 1281 }
  });
  await act(async () => old());
  expect(host.querySelectorAll("img")).toHaveLength(1);
  await act(async () => decode());
  expect(host.querySelector('[data-tile-index="1"] img')).not.toBeNull();
  const tile = host.querySelector('[data-tile-index="1"] img')!.getAttribute("src");
  await act(async () => root.render(<NativePdfPage {...enlarged} visible={false} />));
  expect(disconnect).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith(tile);
  expect(host.querySelector("img")).toBe(preview);
});

it("restores the bounded full page when the tile service fails", async () => {
  const { change } = observeTiles();
  await act(async () => root.render(<NativePdfPage {...enlarged} sessionId="fallback" />));
  await act(async () => decode());
  const preview = host.querySelector("img");
  const source = preview!.getAttribute("src");
  vi.mocked(invoke).mockRejectedValueOnce(new Error("unsupported crop"));
  await change([0]);
  expect(host.querySelector("img")).toBe(preview);
  expect(host.querySelector("[data-tile-index]")).toBeNull();
  expect(invoke).toHaveBeenLastCalledWith("native_pdf_render_page", {
    sessionId: "fallback", pageNumber: 7, pixelWidth: 3360
  });
  await act(async () => decode());
  expect(host.querySelector("img")).not.toBeNull();
  expect(host.querySelector("img")!.getAttribute("src")).not.toBe(source);
  expect(revoke).toHaveBeenCalledWith(source);
});

it("expires only detached pages after idle and cancels expiry on cleanup", async () => {
  vi.useFakeTimers();
  try {
    const { PdfDecodedPages } = await import("../lib/pdfDecodedPages");
    const cache = new PdfDecodedPages(15_000);
    const decoded = { naturalWidth: 2400, naturalHeight: 3360 } as HTMLImageElement;
    cache.put({ page: "first", width: 2400, url: "first", decoded });
    cache.put({ page: "second", width: 2400, url: "second", decoded });
    vi.advanceTimersByTime(14_999);
    expect(revoke).not.toHaveBeenCalled();
    expect(cache.take("first", 2400)?.decoded).toBe(decoded);
    vi.advanceTimersByTime(1);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("second");
    expect(cache.take("second", 2400)).toBeUndefined();
    cache.put({ page: "third", width: 2400, url: "third", decoded });
    cache.clear();
    expect(vi.getTimerCount()).toBe(0);
    expect(revoke).not.toHaveBeenCalledWith("first");
  } finally {
    vi.useRealTimers();
  }
});
