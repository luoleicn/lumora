import { describe, expect, it } from "vitest";
import { decodeNativeWords } from "./nativePdfWords";

function packet() {
  const text = new TextEncoder().encode("论文&<test>");
  const links = new TextEncoder().encode('[{"target":{"kind":"internal","pageIndex":1}}]');
  const data = new ArrayBuffer(32 + text.length + links.length);
  const view = new DataView(data);
  view.setUint32(0, 0x3157504c, true);
  view.setUint32(4, 1, true);
  view.setUint32(8, links.length, true);
  [60, 160, 180, 200].forEach((v, i) => view.setFloat32(12 + i * 4, v, true));
  view.setUint32(28, text.length, true);
  new Uint8Array(data, 32).set(text);
  new Uint8Array(data, 32 + text.length).set(links);
  return data;
}

const page = { width: 600, height: 800 };
describe("native page word packets", () => {
  it("decodes UTF-8, normalizes coordinates and retains link metadata", () => {
    const { words, links } = decodeNativeWords(packet(), page);
    expect(words).toEqual([{ text: "论文&<test>", left: 10, top: 20, width: 20, height: 5 }]);
    expect(links).toEqual([{ target: { kind: "internal", pageIndex: 1 } }]);
  });

  it("rejects truncated, oversized or incompatible records", () => {
    for (const offset of [0, 4, 8, 28]) {
      const data = packet();
      new DataView(data).setUint32(offset, 0xffffffff, true);
      expect(() => decodeNativeWords(data, page)).toThrow();
    }
    expect(() => decodeNativeWords(packet().slice(0, 8), page)).toThrow();
  });
});
