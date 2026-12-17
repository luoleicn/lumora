// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Paper } from "@lumora/shared";
import { clearNativePageCaches } from "../lib/nativePdfRenderer";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("react-pdf", () => ({ pdfjs: { GlobalWorkerOptions: {} }, Document: vi.fn(), Page: vi.fn() }));

let PdfReader: typeof import("./PdfReader").PdfReader;
let root: Root;
let host: HTMLDivElement;
const paper = { id: "paper", title: "Paper" } as Paper;
const fileData = new Uint8Array(10);
const documentInfo = { sessionId: "poppler", pages: Array.from({ length: 12 }, () => ({ width: 600, height: 840 })) };
const decodes: Array<() => void> = [];
const revoke = vi.fn();

async function show(active = true) {
  await act(async () => root.render(
    <PdfReader active={active} paper={paper} fileData={fileData} annotations={[]}
      onCreateAnnotation={vi.fn()} onDeleteAnnotation={vi.fn()} />
  ));
}

function requests() {
  return invoke.mock.calls.filter(([name]) => name === "native_pdf_render_page").map(([, args]) => args.pageNumber);
}

async function scrollTo(index: number) {
  const scroll = host.querySelector(".pdf-scroll")!;
  scroll.scrollTop = index * 1138 + 20;
  await act(async () => { scroll.dispatchEvent(new Event("scroll")); });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("devicePixelRatio", 2);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) Chrome/154.0");
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(856);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
  invoke.mockImplementation(async (name) => {
    if (name === "linux_graphics_capability") return { tier: "discrete" };
    if (name === "native_pdf_open_upload") return documentInfo;
    if (name === "native_pdf_render_page") return new ArrayBuffer(8);
    if (name === "native_pdf_page_links") return [];
    if (name === "native_pdf_page_text") return new Uint32Array([0x3157504c, 0, 0]).buffer;
  });
  ({ PdfReader } = await import("./PdfReader"));
  let n = 0;
  vi.stubGlobal("URL", { createObjectURL: () => `blob:${++n}`, revokeObjectURL: revoke });
  vi.stubGlobal("Image", function () {
    const image = document.createElement("img");
    image.decode = () => new Promise<void>((resolve) => { decodes.push(resolve); });
    return image;
  });
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  clearNativePageCaches();
  decodes.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("waits for visible pixels, drops obsolete neighbours and restores a decoded page on return", async () => {
  await show();
  host.querySelector<HTMLElement>(".pdf-scroll")!.scrollTo = vi.fn();
  await act(async () => vi.advanceTimersByTimeAsync(160));
  expect(host.querySelector(".reader")?.getAttribute("data-pdf-engine")).toBe("poppler");
  expect(requests()).toEqual([1]);
  await act(async () => decodes.shift()!());
  const first = host.querySelector("img")!;
  expect(first.src).toContain("blob:");
  expect(requests()).toEqual([1, 2]);
  const stale = decodes.shift()!;
  await scrollTo(6);
  await act(async () => stale());
  expect(requests()).toEqual([1, 2, 7]);
  expect(host.querySelector("img")).toBeNull();
  await act(async () => decodes.shift()!());
  await act(async () => vi.advanceTimersByTimeAsync(140));
  expect(requests()).toEqual([1, 2, 7, 8]);
  await scrollTo(0);
  expect(host.querySelector("img")).toBe(first);
  expect(revoke).not.toHaveBeenCalledWith(first.src);
  await show(false);
  expect(revoke).toHaveBeenCalledWith(first.src);
  expect(host.querySelector("img")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("native_pdf_close", expect.anything());
  await act(async () => root.render(null));
  expect(invoke).toHaveBeenCalledWith("native_pdf_close", { sessionId: "poppler" });
});

it("balances an open that completes after the reader was closed", async () => {
  let ready!: (doc: typeof documentInfo) => void;
  invoke.mockImplementation(async (name) => {
    if (name === "native_pdf_open_upload") return new Promise((resolve) => { ready = resolve; });
  });
  await show();
  await act(async () => root.render(null));
  await act(async () => ready(documentInfo));
  expect(invoke).toHaveBeenCalledWith("native_pdf_close", { sessionId: "poppler" });
  expect(requests()).toEqual([]);
});

it("coalesces wheel input, then keeps the previous image until the new width is decoded", async () => {
  await show();
  const scroll = host.querySelector<HTMLElement>(".pdf-scroll")!;
  scroll.scrollTo = vi.fn();
  scroll.scrollBy = vi.fn();
  await act(async () => vi.advanceTimersByTimeAsync(20));
  await act(async () => decodes.shift()!());
  const first = host.querySelector("img");
  const wheel = () => act(() => {
    scroll.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -Math.log(1.25) / 0.002 }));
  });
  wheel();
  await act(async () => vi.advanceTimersByTimeAsync(40));
  wheel();
  await act(async () => vi.advanceTimersByTimeAsync(47));
  expect(invoke.mock.calls.filter(([name]) => name === "native_pdf_render_page")
    .map(([, args]) => args.pixelWidth)).not.toContain(2000);
  expect(requests().filter((page) => page === 1)).toHaveLength(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(invoke).toHaveBeenCalledWith("native_pdf_render_page", {
    sessionId: "poppler", pageNumber: 1, pixelWidth: 2500
  });
  expect(host.querySelector("img")).toBe(first);
  await act(async () => decodes.pop()!());
  expect(host.querySelector("img")).not.toBe(first);
});

it("presents pages independently of deferred links and ignores stale link responses", async () => {
  let finishLinks!: (value: unknown[]) => void;
  const normal = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (name, args) => {
    if (name === "native_pdf_page_links" && args.pageNumber === 1) {
      return new Promise((resolve) => { finishLinks = resolve; });
    }
    return normal(name, args);
  });
  await show();
  host.querySelector<HTMLElement>(".pdf-scroll")!.scrollTo = vi.fn();
  await act(async () => vi.advanceTimersByTimeAsync(30));
  await act(async () => decodes.shift()!());
  expect(host.querySelector("img")).not.toBeNull();
  await scrollTo(7);
  const link = { x: 0, y: 0, width: 0.5, height: 0.2, target: { kind: "internal", pageIndex: 2 } };
  await act(async () => finishLinks([link, { ...link, target: { kind: "internal", pageIndex: 99 } }]));
  expect(host.querySelector("[data-internal-link]")).toBeNull();
  await scrollTo(0);
  expect(host.querySelectorAll("[data-internal-link]")).toHaveLength(1);
  expect(host.querySelector("[data-internal-link]")?.getAttribute("aria-label")).toBe("Go to page 3");
  expect(invoke.mock.calls.filter(([name, args]) => name === "native_pdf_page_links" && args.pageNumber === 1)).toHaveLength(1);
});

const fileAsset = { id: "file", localPath: "paper.pdf" } as import("@lumora/shared").FileAsset;
async function diskTab(active: boolean) {
  await act(async () => root.render(
    <PdfReader active={active} paper={paper} fileAsset={fileAsset} fileStorageDirectory="/pdf"
      annotations={[]} onCreateAnnotation={vi.fn()} onDeleteAnnotation={vi.fn()} />
  ));
}

async function openFirstSheet() {
  const normal = invoke.getMockImplementation()!;
  let finish!: (value: typeof documentInfo) => void;
  invoke.mockImplementation(async (name, args) => {
    if (name === "native_pdf_open_path") {
      return { ...documentInfo, pages: documentInfo.pages.slice(0, 1), totalPages: 12 };
    }
    if (name === "native_pdf_document_pages") return new Promise((resolve) => { finish = resolve; });
    return normal(name, args);
  });
  await diskTab(true);
  expect(invoke).toHaveBeenCalledWith("native_pdf_document_pages", { sessionId: "poppler" });
  return finish;
}

it("decodes sheet one while geometry is pending and keeps its DOM image and scroll position", async () => {
  const finish = await openFirstSheet();
  const scroll = host.querySelector<HTMLElement>(".pdf-scroll")!;
  scroll.scrollTo = vi.fn();
  expect(requests()).toEqual([1]);
  expect(decodes).toHaveLength(1);
  await act(async () => decodes.shift()!());
  await act(async () => vi.advanceTimersByTimeAsync(600));
  const image = host.querySelector("img");
  expect(image).not.toBeNull();
  expect(host.querySelector<HTMLElement>(".pdf-page-list")!.style.height).toBe("1120px");
  expect(invoke.mock.calls.some(([name]) => ["native_pdf_page_links", "native_pdf_page_text"].includes(name))).toBe(false);
  scroll.scrollTop = 235;
  await act(async () => finish(documentInfo));
  await act(async () => vi.advanceTimersByTimeAsync(40));
  expect(scroll.scrollTo).toHaveBeenLastCalledWith({ top: 235, behavior: "auto" });
  expect(host.querySelector("img")).toBe(image);
  expect(requests().filter((number) => number === 1)).toHaveLength(1);
  expect(invoke).toHaveBeenCalledWith("native_pdf_page_text", { sessionId: "poppler", pageNumber: 1 });
});

it("ignores late page geometry and releases the partial session once on suspend", async () => {
  const finish = await openFirstSheet();
  await diskTab(false);
  await act(async () => finish(documentInfo));
  await act(async () => decodes.shift()!());
  expect(requests()).toEqual([1]);
  expect(host.querySelector("img")).toBeNull();
  expect(invoke.mock.calls.filter(([name]) => name === "native_pdf_close")).toHaveLength(1);
});

it("lets navigation metadata proceed when the first image stalls", async () => {
  let deliver!: (value: ArrayBuffer) => void;
  const normal = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (name, args) => {
    if (name === "native_pdf_open_path") return { ...documentInfo, pages: documentInfo.pages.slice(0, 1), totalPages: 12 };
    if (name === "native_pdf_render_page") return new Promise((resolve) => { deliver = resolve; });
    if (name === "native_pdf_document_pages") return documentInfo;
    return normal(name, args);
  });
  await diskTab(true);
  host.querySelector<HTMLElement>(".pdf-scroll")!.scrollTo = vi.fn();
  expect(requests()).toEqual([1]);
  expect(invoke).not.toHaveBeenCalledWith("native_pdf_document_pages", expect.anything());
  await act(async () => vi.advanceTimersByTimeAsync(32));
  expect(invoke).toHaveBeenCalledWith("native_pdf_document_pages", { sessionId: "poppler" });
  expect(host.querySelector("img")).toBeNull();
  await act(async () => deliver(new ArrayBuffer(8)));
  await act(async () => decodes.shift()!());
  expect(host.querySelector("img")).not.toBeNull();
});

it("rejects inconsistent full geometry and releases only the opened session", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const finish = await openFirstSheet();
  await act(async () => finish({ ...documentInfo, pages: [{ width: 840, height: 600 }, ...documentInfo.pages.slice(1)] }));
  expect(warn).toHaveBeenCalledWith("Native PDF renderer unavailable.", expect.any(Error));
  await act(async () => root.render(null));
  expect(invoke.mock.calls.filter(([name]) => name === "native_pdf_close"))
    .toEqual([["native_pdf_close", { sessionId: "poppler" }]]);
});

it("suspends inactive disk sessions and restores the saved position on reactivation", async () => {
  const normal = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (name, args) => name === "native_pdf_open_path" ? documentInfo : normal(name, args));
  await diskTab(false);
  expect(invoke).not.toHaveBeenCalledWith("native_pdf_open_path", expect.anything());
  await diskTab(true);
  expect(invoke).toHaveBeenCalledWith("native_pdf_open_path", {
    dir: "/pdf", fileName: "paper.pdf", firstPageWidth: 1600
  });
  const scroll = host.querySelector<HTMLElement>(".pdf-scroll")!;
  scroll.scrollTo = vi.fn();
  await act(async () => vi.advanceTimersByTimeAsync(40));
  await scrollTo(5);
  const saved = scroll.scrollTop;
  await diskTab(false);
  expect(invoke).toHaveBeenCalledWith("native_pdf_close", { sessionId: "poppler" });
  scroll.scrollTop = 0;
  await diskTab(true);
  expect(invoke.mock.calls.filter(([name]) => name === "native_pdf_open_path").at(-1)?.[1])
    .toEqual({ dir: "/pdf", fileName: "paper.pdf" });
  await act(async () => vi.advanceTimersByTimeAsync(40));
  expect(scroll.scrollTo).toHaveBeenLastCalledWith({ top: saved, behavior: "auto" });
});

it("keeps the displayed image and postpones prefetch until Linux memory warnings stop", async () => {
  await show();
  host.querySelector<HTMLElement>(".pdf-scroll")!.scrollTo = vi.fn();
  await act(async () => vi.advanceTimersByTimeAsync(150));
  await act(async () => decodes.shift()!());
  const visible = host.querySelector("img");
  expect(visible).not.toBeNull();
  expect(requests()).toEqual([1, 2]);
  const warn = () => act(() => { window.dispatchEvent(new Event("lumora-pdf-low-memory")); });
  warn();
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  warn();
  await act(async () => vi.advanceTimersByTimeAsync(29_999));
  expect(host.querySelector("img")).toBe(visible);
  expect(requests()).toEqual([1, 2]);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(requests()).toEqual([1, 2, 2]);
});
