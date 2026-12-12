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
  vi.stubGlobal("Image", class {
    decode() { return new Promise<void>((resolve) => { decode = resolve; }); }
  });
  vi.mocked(invoke).mockResolvedValue(new ArrayBuffer(10));
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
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
