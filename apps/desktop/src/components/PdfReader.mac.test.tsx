// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Paper } from "@lumora/shared";
import type { PageProps } from "react-pdf";

const pdf = vi.hoisted(() => ({
  load: undefined as undefined | ((document: { numPages: number }) => void),
  pages: new Map<number, PageProps>()
}));

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  view: undefined as undefined | ((event: { payload: string }) => void)
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => Reflect.get(window, "isTauri") === true,
  invoke: native.invoke
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: typeof native.view) => {
    if (name === "lumora-pdf-view-command") native.view = handler;
    return () => {};
  }
}));
vi.mock("react-pdf", () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: ({ children, onLoadSuccess }: { children: React.ReactNode; onLoadSuccess: typeof pdf.load }) => {
    pdf.load = onLoadSuccess;
    return children;
  },
  Page: (props: PageProps) => {
    if (props.renderTextLayer) pdf.pages.set(props.pageNumber!, props);
    return <canvas data-page={props.pageNumber} data-width={props.width} />;
  }
}));

let root: Root;
let host: HTMLDivElement;
let scroll: HTMLElement;
let list: HTMLElement;
let PdfReader: typeof import("./PdfReader").PdfReader;
const bytes = new Uint8Array(32);
const paper = { id: "paper", title: "Paper" } as Paper;
const save = vi.fn();

function show(active = true) {
  act(() => root.render(
    <PdfReader paper={paper} fileData={bytes} annotations={[]} active={active}
      onCreateAnnotation={vi.fn()} onDeleteAnnotation={vi.fn()} onViewStateChange={save} />
  ));
}

function gesture(type: string, scale: number) {
  const event = Object.assign(new Event(type, { cancelable: true }), { scale, clientX: 310, clientY: 360 });
  act(() => { scroll.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
}

function finish(pageNumber: number) {
  act(() => pdf.pages.get(pageNumber)!.onRenderSuccess!({} as never));
}

function mounted() {
  return Array.from(host.querySelectorAll("canvas"), (canvas) => Number(canvas.dataset.page));
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("devicePixelRatio", 2);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh) AppleWebKit/620.1");
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(856);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 856, 700));
  ({ PdfReader } = await import("./PdfReader"));
  host = document.createElement("div");
  root = createRoot(host);
  show();
  scroll = host.querySelector(".pdf-scroll")!;
  scroll.scrollTo = vi.fn();
  scroll.scrollBy = vi.fn();
  list = host.querySelector(".pdf-page-list")!;
  await act(async () => pdf.load!({ numPages: 20 }));
  act(() => vi.advanceTimersByTime(100));
  save.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  pdf.pages.clear();
  native.invoke.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("paints visible pages first, bounds prefetch, and drops stale work on jumps and tab switches", () => {
  expect(mounted()).toEqual([1]);
  finish(1);
  expect(mounted()).toEqual([1, 2]);
  const late = pdf.pages.get(2)!.onRenderSuccess!;
  scroll.scrollTop = 5 * (800 * Math.SQRT2 + 18) + 25;
  act(() => { scroll.dispatchEvent(new Event("scroll")); });
  expect(mounted()).toEqual([6]);
  act(() => late({} as never));
  expect(mounted()).toEqual([6]);
  finish(6);
  expect(mounted()).toEqual([6]);
  act(() => vi.advanceTimersByTime(80));
  expect(mounted()).toEqual([6]);
  act(() => vi.advanceTimersByTime(60));
  expect(mounted()).toEqual([6, 7]);
  act(() => pdf.pages.get(7)!.onRenderError!(new Error("broken page")));
  expect(mounted()).toEqual([5, 6, 7]);
  show(false);
  expect(mounted()).toEqual([]);
  show();
  expect(mounted()).toEqual([6]);
});

it("previews a WebKit pinch across all layers and swaps the Retina canvas only after paint", () => {
  finish(1);
  const first = host.querySelector("canvas");
  expect(pdf.pages.get(1)?.devicePixelRatio).toBe(2);
  gesture("gesturestart", 1);
  gesture("gesturechange", 1.2);
  act(() => vi.advanceTimersByTime(250));
  gesture("gesturechange", 1.5);
  expect(list.style.transform).toBe("scale(1.5)");
  expect(list.style.transformOrigin).toBe("310px 360px");
  expect(pdf.pages.get(1)?.width).toBe(800);
  expect(save).not.toHaveBeenCalled();
  gesture("gestureend", 1.5);
  expect(list.style.transform).toBe("");
  expect(scroll.scrollBy).toHaveBeenCalledWith({ left: -59, top: 180, behavior: "instant" });
  expect(pdf.pages.get(1)).toMatchObject({ width: 1200, devicePixelRatio: 2, renderTextLayer: true, renderAnnotationLayer: true });
  expect(host.querySelector(".mac-pdf-previous canvas")).toBe(first);
  expect(host.querySelector(".mac-pdf-previous")?.getAttribute("aria-hidden")).toBe("true");
  expect(mounted()).toEqual([1, 1]);
  finish(1);
  expect(host.querySelector(".mac-pdf-previous")).toBeNull();
  expect(host.querySelector("canvas")).not.toBe(first);
  expect(mounted()).toEqual([1, 2]);
});

it("coalesces ctrl-wheel bursts and ignores superseded renders when zoom reverses", () => {
  finish(1);
  const wheel = (factor: number) => act(() => {
    scroll.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -Math.log(factor) / 0.002 }));
  });
  wheel(2);
  wheel(1.25);
  act(() => vi.advanceTimersByTime(159));
  expect(pdf.pages.get(1)?.width).toBe(800);
  act(() => vi.advanceTimersByTime(1));
  expect(pdf.pages.get(1)?.width).toBe(2000);
  const late = pdf.pages.get(1)!.onRenderSuccess!;
  wheel(0.4);
  act(() => vi.advanceTimersByTime(160));
  act(() => late({} as never));
  expect(mounted()).toEqual([1, 2]);
  expect(pdf.pages.get(1)?.width).toBe(800);
  expect(host.querySelector(".mac-pdf-previous")).toBeNull();
});

it("keeps in-flight neighbours during a short scroll and defers prefetch across page boundaries", () => {
  finish(1);
  const second = host.querySelector('[data-page="2"]');
  scroll.scrollTop = 2 * (800 * Math.SQRT2 + 18) + 25;
  act(() => { scroll.dispatchEvent(new Event("scroll")); });
  expect(mounted()).toEqual([1, 2, 3]);
  expect(host.querySelector('[data-page="2"]')).toBe(second);
  finish(3);
  finish(2);
  act(() => vi.advanceTimersByTime(130));
  expect(mounted()).toEqual([1, 2, 3]);
  act(() => vi.advanceTimersByTime(10));
  expect(mounted()).toEqual([1, 2, 3, 4]);
});

it("uses the viewport centre without gesture coordinates and ends a pinch on focus loss", () => {
  finish(1);
  gesture("gesturestart", 1);
  act(() => {
    scroll.dispatchEvent(Object.assign(new Event("gesturechange"), { scale: 1.25 }));
    scroll.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -50 }));
  });
  expect(list.style.transformOrigin).toBe("428px 350px");
  expect(list.style.transform).toBe("scale(1.25)");
  act(() => { window.dispatchEvent(new Event("blur")); });
  expect(list.style.transform).toBe("");
  expect(pdf.pages.get(1)).toMatchObject({ width: 1000, devicePixelRatio: 2 });
});

it("falls back to the PDF.js reader when PDFKit cannot open a file", async () => {
  vi.stubGlobal("isTauri", true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  native.invoke.mockImplementation(async (cmd) => {
    if (cmd === "native_pdf_open_upload") throw new Error("locked");
  });
  await act(async () => native.view!({ payload: "pdfkit" }));
  expect(native.invoke).toHaveBeenCalledWith("native_pdf_open_upload", expect.anything());
  expect(host.querySelector(".reader")?.getAttribute("data-pdf-engine")).toBe("pdfjs");
  expect(host.textContent).toContain("Using PDF.js");
});

it("releases a PDFKit session when its open completes after switching back to PDF.js", async () => {
  vi.stubGlobal("isTauri", true);
  let resolve!: (args: unknown) => void;
  native.invoke.mockImplementation(async (cmd) => {
    if (cmd === "native_pdf_open_upload") return new Promise((accept) => { resolve = accept; });
  });
  await act(async () => native.view!({ payload: "pdfkit" }));
  expect(host.querySelector(".reader")?.getAttribute("data-pdf-engine")).toBe("pdfkit");
  await act(async () => native.view!({ payload: "pdfjs" }));
  await act(async () => resolve({ sessionId: "late", pages: [{ width: 600, height: 800, links: [] }] }));
  expect(native.invoke).toHaveBeenCalledWith("native_pdf_close", { sessionId: "late" });
  expect(host.querySelector(".reader")?.getAttribute("data-pdf-engine")).toBe("pdfjs");
});

it("flushes the find timer on Enter and shortens debounce after a completed search", async () => {
  const nav = { current: null as import("./PdfReader").PdfSearchNavHandle | null };
  const update = vi.fn();
  const getPage = vi.fn(async () => ({ getTextContent: async () => ({ items: [{ str: "a b" }] }) }));
  const document = { numPages: 1, getPage };
  const find = (term: string) => act(() => root.render(
    <PdfReader paper={paper} fileData={bytes} annotations={[]} onCreateAnnotation={vi.fn()}
      onDeleteAnnotation={vi.fn()} pdfSearchQuery={term} onPdfSearchUpdate={update} searchNavRef={nav} />
  ));
  await act(async () => pdf.load!(document));
  find("a");
  expect(getPage).not.toHaveBeenCalled();
  await act(async () => nav.current!.goToNextFindMatch());
  expect(getPage).toHaveBeenCalledOnce();
  expect(update).toHaveBeenLastCalledWith({ totalMatches: 1, activeMatchIndex: 0 });
  find("b");
  await act(async () => vi.advanceTimersByTimeAsync(12));
  expect(update).toHaveBeenLastCalledWith({ totalMatches: 1, activeMatchIndex: -1 });
  expect(getPage).toHaveBeenCalledOnce();
});

it("suspends prefetch under memory pressure and resumes when pressure clears", () => {
  finish(1);
  expect(mounted()).toEqual([1, 2]);
  act(() => { window.dispatchEvent(new CustomEvent("lumora-pdf-memory-pressure", { detail: true })); });
  expect(mounted()).toEqual([1]);
  act(() => { window.dispatchEvent(new CustomEvent("lumora-pdf-memory-pressure", { detail: false })); });
  expect(mounted()).toEqual([1, 2]);
});

it("keeps the reading position through suspension, app exit and reactivation", async () => {
  vi.stubGlobal("isTauri", true);
  const words = new Uint8Array(12);
  words.set([0x4c, 0x50, 0x57, 0x31]);
  native.invoke.mockImplementation(async (name) => {
    if (name === "native_pdf_open_upload") return {
      sessionId: "suspend", pages: Array.from({ length: 20 }, () => ({ width: 600, height: 800 }))
    };
    if (name === "pdfkit_layout") return 0xffffffff;
    if (name === "pdfkit_paint") return true;
    if (name === "native_pdf_page_text") return words.buffer;
    return undefined;
  });
  await act(async () => native.view!({ payload: "pdfkit" }));
  await act(async () => vi.advanceTimersByTimeAsync(100));
  scroll.scrollTop = 4220;
  act(() => { scroll.dispatchEvent(new Event("scroll")); });
  await act(async () => vi.advanceTimersByTimeAsync(210));
  show(false);
  expect(native.invoke).toHaveBeenCalledWith("native_pdf_close", { sessionId: "suspend" });
  scroll.scrollTop = 0;
  act(() => { window.dispatchEvent(new Event("lumora-browser-prepare-app-exit")); });
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ scrollTop: 4220 }));
  await act(async () => { show(); });
  await act(async () => vi.advanceTimersByTimeAsync(40));
  expect(scroll.scrollTo).toHaveBeenLastCalledWith({ top: 4220, behavior: "auto" });
});
