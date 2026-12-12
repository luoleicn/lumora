import { describe, expect, it, vi } from "vitest";
import { PdfResourceCache } from "./pdfResourceCache";

function cache(bytes = 10, entries = 3) {
  return new PdfResourceCache<string>((s) => s.length, bytes, entries, 1);
}

describe("PDF rendering work and cache", () => {
  it("coalesces requests and evicts the least recently used by bytes and count", async () => {
    const images = cache(6, 2);
    const load = vi.fn(async () => "aaa");
    await Promise.all([images.get("1", load), images.get("1", load)]);
    await images.get("2", load);
    await images.get("1", load);
    await images.get("3", load);
    await images.get("1", load);
    expect(load).toHaveBeenCalledTimes(3);
    await images.get("2", load);
    expect(load).toHaveBeenCalledTimes(4);
    await images.get("big", async () => "abcdef");
    await images.get("2", load);
    expect(load).toHaveBeenCalledTimes(5);
    const small = cache(10, 1);
    await small.get("a", load);
    await small.get("b", load);
    await small.get("a", load);
    expect(load).toHaveBeenCalledTimes(8);
  });

  it("prioritizes visible pages, skips stale work and retains a shared request with a live consumer", async () => {
    const images = cache();
    const order: string[] = [];
    const request = (id: string, visible: boolean, signal?: AbortSignal) =>
      images.get(id, async () => { order.push(id); return id; }, { visible, signal });
    const controller = new AbortController();
    const first = request("a", false);
    const cancelled = request("b", true, controller.signal);
    const shared = request("c", false, controller.signal);
    const promoted = request("c", true);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await expect(Promise.all([first, shared, promoted])).resolves.toEqual(["a", "c", "c"]);
    expect(order).toEqual(["c", "a"]);
  });

  it("rechecks cancellation while waiting for an active render and bounds parallelism", async () => {
    const images = cache();
    let finish!: (s: string) => void;
    const active = images.get("1", () => new Promise<string>((resolve) => { finish = resolve; }));
    await Promise.resolve();
    const abort = new AbortController();
    const load = vi.fn(async () => "ok");
    const waiting = images.get("2", load, { signal: abort.signal });
    await Promise.resolve();
    expect(load).not.toHaveBeenCalled();
    abort.abort();
    finish("done");
    await expect(active).resolves.toBe("done");
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(load).not.toHaveBeenCalled();
  });

  it("does not cache failed or oversized entries", async () => {
    const images = cache(3);
    await expect(images.get("a", async () => { throw Error("render"); })).rejects.toThrow("render");
    await expect(images.get("a", async () => "oversize")).resolves.toBe("oversize");
    await expect(images.get("a", async () => "new")).resolves.toBe("new");
  });
});

it("does not repopulate a cleared cache with an in-flight page", async () => {
  const pages = new PdfResourceCache<string>((text) => text.length, 100, 3);
  let complete!: (s: string) => void;
  const first = pages.get("page", () => new Promise((resolve) => { complete = resolve; }));
  await Promise.resolve();
  pages.clear();
  complete("old");
  expect(await first).toBe("old");
  expect(await pages.get("page", async () => "fresh")).toBe("fresh");
});
