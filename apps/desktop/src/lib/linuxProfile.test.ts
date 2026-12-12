// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listFileBlobIds, putFileBlob } from "./localStore";
import { importLinuxProfile } from "./linuxProfile";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("./localStore", () => ({ listFileBlobIds: vi.fn(), putFileBlob: vi.fn() }));

describe("Linux WebKit to CEF profile import", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    Object.defineProperty(navigator, "platform", { configurable: true, value: "Linux x86_64" });
    vi.mocked(isTauri).mockReturnValue(true);
  });

  it("skips web previews and native macOS windows", async () => {
    vi.mocked(isTauri).mockReturnValueOnce(false);
    await importLinuxProfile();
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    await importLinuxProfile();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("imports settings only once and preserves Chromium edits", async () => {
    const key = "lumora:file-storage-settings";
    localStorage.setItem("lumora:workspace-layout", "newer");
    vi.mocked(invoke).mockResolvedValueOnce({
      settings: { [key]: "论文", "lumora:workspace-layout": "older" }, attachments: []
    });
    await importLinuxProfile();
    expect(localStorage.getItem(key)).toBe("论文");
    expect(localStorage.getItem("lumora:workspace-layout")).toBe("newer");
    localStorage.removeItem(key);
    await importLinuxProfile();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(key)).toBeNull();
    expect(listFileBlobIds).not.toHaveBeenCalled();
  });

  it("resumes interrupted attachment copies without replacing existing blobs", async () => {
    const profile = { settings: {}, attachments: [{ blob: 8, sha256: "hash", fileIds: ["a", "b"] }] };
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === "legacy_webkit_profile" ? profile : new Uint8Array([1, 2, 3]).buffer
    );
    vi.mocked(listFileBlobIds).mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set(["a"]));
    vi.mocked(putFileBlob).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("quota"));
    await expect(importLinuxProfile()).rejects.toThrow("quota");
    await importLinuxProfile();
    await importLinuxProfile();
    expect(putFileBlob).toHaveBeenCalledTimes(3);
    expect(putFileBlob).toHaveBeenLastCalledWith("b", expect.objectContaining({ type: "application/pdf", size: 3 }));
    expect(invoke).toHaveBeenCalledWith("legacy_webkit_attachment", { blob: 8, sha256: "hash" });
  });
});
