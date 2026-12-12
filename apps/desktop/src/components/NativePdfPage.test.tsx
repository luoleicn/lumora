// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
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
