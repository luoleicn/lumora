export type NativePdfWord = {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
};

// LPW1 is produced by PDFKit and the Poppler adapter. Geometry is in PDF
// page units. Decode only once, independently of the current zoom and DPR.
export function decodeNativeWords(buffer: ArrayBuffer, page: { width: number; height: number }) {
  const data = new DataView(buffer);
  const invalid = () => new Error("Malformed PDF text layer");
  if (data.byteLength < 12 || data.getUint32(0, true) !== 0x3157504c) throw invalid();
  const count = data.getUint32(4, true);
  const end = data.byteLength - data.getUint32(8, true);
  if (count > 5000 || end < 12 + count * 20) throw invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const words: NativePdfWord[] = [];
  let pos = 12;
  for (let i = 0; i < count; i++) {
    if (pos + 20 > end) throw invalid();
    const x = data.getFloat32(pos, true);
    const y = data.getFloat32(pos + 4, true);
    const x2 = data.getFloat32(pos + 8, true);
    const y2 = data.getFloat32(pos + 12, true);
    const len = data.getUint32(pos + 16, true);
    pos += 20;
    if (pos + len > end) throw invalid();
    if (Number.isFinite(x + y + x2 + y2) && x2 > x && y2 > y && len) {
      words.push({
        text: decoder.decode(new Uint8Array(buffer, pos, len)),
        left: x * 100 / page.width, top: y * 100 / page.height,
        width: (x2 - x) * 100 / page.width, height: (y2 - y) * 100 / page.height
      });
    }
    pos += len;
  }
  if (pos !== end) throw invalid();
  const links: unknown = end === data.byteLength ? [] : JSON.parse(decoder.decode(new Uint8Array(buffer, end)));
  if (!Array.isArray(links)) throw invalid();
  return { words, links: links as unknown[] };
}
