// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { usePdfKitLayers } from "./usePdfKitLayers";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const present = vi.fn();
const fallback = vi.fn();
let host: HTMLDivElement;
let root: Root;
let top: number;

function Reader({ session, pixels }: { session?: string; pixels: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const sync = usePdfKitLayers(session, ref, present, fallback, { pixels });
  return <div ref={ref} onScroll={() => sync("scroll")}><div data-pdf-surface={3} data-pixels={pixels} /></div>;
}

async function show(session?: string, pixels = 1600) {
  await act(async () => root.render(<Reader session={session} pixels={pixels} />));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  top = -100;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.dataset.pdfSurface ? new DOMRect(300, top, 800, 1100) : new DOMRect(240, 90, 920, 600);
  });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("updates geometry during a draw without repainting and releases inactive views", async () => {
  let complete!: (value: boolean) => void;
  vi.mocked(invoke).mockImplementation(async (command) => command === "pdfkit_scroll" ? 1 : command === "pdfkit_layout" ? 0 :
    new Promise((resolve) => { complete = resolve; }));
  await show("one");
  const owner = Number(document.documentElement.dataset.pdfUnderlay);
  expect(owner).toBeGreaterThan(0);
  const reads = vi.mocked(HTMLElement.prototype.getBoundingClientRect).mock.calls.length;
  await act(async () => {
    const scroll = host.firstElementChild!;
    scroll.scrollTop = 50;
    scroll.dispatchEvent(new Event("scroll"));
    scroll.scrollTop = 160;
    scroll.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(20);
  });
  const calls = vi.mocked(invoke).mock.calls;
  expect(calls.filter(([name]) => name === "pdfkit_paint")).toHaveLength(1);
  expect(calls.filter(([name]) => name === "pdfkit_scroll")).toHaveLength(1);
  expect(calls.at(-1)?.[1]).toMatchObject({ owner, base: 1, sequence: 1, dx: 0, dy: 160 });
  expect(HTMLElement.prototype.getBoundingClientRect).toHaveBeenCalledTimes(reads);
  await show();
  expect(document.documentElement.dataset.pdfUnderlay).toBeUndefined();
  expect(calls.at(-1)?.[1]).toMatchObject({ frame: { owner, detach: true, pages: [] } });
  await act(async () => complete(true));
  expect(present).not.toHaveBeenCalled();
});

it("uses already installed surfaces and ignores superseded resolutions", async () => {
  let complete!: (value: boolean) => void;
  vi.mocked(invoke).mockImplementation(async (command) => command === "pdfkit_layout" ? 0 :
    new Promise((resolve) => { complete = resolve; }));
  await show("a");
  vi.mocked(invoke).mockResolvedValue(1);
  await show("a", 2400);
  await act(async () => complete(false));
  expect(host.querySelector("[data-presented]")?.getAttribute("data-presented")).toBe("2400");
  expect(present).toHaveBeenCalledExactlyOnceWith(2);
  expect(fallback).not.toHaveBeenCalled();
});

it("falls back if the native host is unavailable and leaves other renderers alone", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(invoke).mockResolvedValue(-1);
  await show();
  expect(invoke).not.toHaveBeenCalled();
  await show("a");
  expect(fallback).toHaveBeenCalledOnce();
});

it("coalesces fast zoom changes into the current width when the two paint slots are occupied", async () => {
  const jobs = new Map<number, (installed: boolean) => void>();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "pdfkit_layout") return 0;
    const { pixels } = args as { pixels: number };
    return new Promise((resolve) => jobs.set(pixels, resolve));
  });
  await show("a", 900);
  await show("a", 1000);
  await show("a", 1100);
  await show("a", 1200);
  expect([...jobs.keys()]).toEqual([900, 1000]);
  await act(async () => jobs.get(900)!(false));
  expect([...jobs.keys()]).toEqual([900, 1000, 1200]);
  await act(async () => jobs.get(1000)!(false));
  await act(async () => jobs.get(1200)!(true));
  expect(present).toHaveBeenCalledExactlyOnceWith(2);
  expect(host.querySelector("[data-presented]")?.getAttribute("data-presented")).toBe("1200");
});

it("stops rejected native paints after one retry", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(invoke).mockImplementation(async (command) => command === "pdfkit_layout" ? 0 : false);
  await show("a");
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "pdfkit_paint")).toHaveLength(2);
  expect(fallback).toHaveBeenCalledOnce();
});
