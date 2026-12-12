// Generate on disk, outside the timed reader and without real library data.
import { closeSync, openSync, writeSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.js";

export function writeFixtures(dir) {
  for (let n = 0; n < 20; n++) writeFileSync(join(dir, "tab" + n + ".pdf"), fixture("text", n));
  for (const [kind, count] of [["long", 1000], ["scan", 100]]) {
    const scan = kind === "scan";
    const file = openSync(join(dir, kind + ".pdf"), "wx");
    let offset = 0;
    const write = (value) => { offset += writeSync(file, value); };
    const entries = [];
    const object = (value) => {
      entries.push(String(offset).padStart(10, "0") + " 00000 n \n");
      write(entries.length + " 0 obj\n");
      for (const part of Array.isArray(value) ? value : [value]) write(part);
      write("\nendobj\n");
    };
    write("%PDF-1.5\n");
    object("<< /Type /Catalog /Pages 2 0 R >>");
    const children = Array.from({ length: count }, (_, i) => 5 + i + " 0 R").join(" ");
    object("<< /Type /Pages /Count " + count + " /Kids [" + children + "] >>");
    object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    object("<< /Type /Annot /Subtype /Link /Rect [30 700 140 710] /A << /S /URI /URI (https://example.org) >> >>");
    for (let i = 0; i < count; i++) {
      const image = scan ? "/XObject << /I " + (5 + 2 * count + i) + " 0 R >>" : "";
      object("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 840] /Annots [4 0 R] /Resources << " +
        image + " /Font << /F1 3 0 R >> >> /Contents " + (5 + count + i) + " 0 R >>");
    }
    for (let i = 0; i < count; i++) {
      let text = scan ? "q 520 0 0 520 40 40 cm /I Do Q\n" : "";
      text += "BT /F1 11 Tf 40 780 Td (Chapter " + (i + 1) + " example) Tj 0 -16 Td ";
      text += "(A sample paragraph containing the words printed in this document.) Tj 0 -16 Td ".repeat(scan ? 5 : 40);
      text += "ET\n";
      object("<< /Length " + text.length + " >>\nstream\n" + text + "endstream");
    }
    if (scan) {
      const pixels = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 73 + (i >> 10)) % 256;
      for (let i = 0; i < count; i++) {
        pixels[0] = i;
        object(["<< /Type /XObject /Subtype /Image /Width 1024 /Height 1024 /ColorSpace /DeviceGray " +
          "/BitsPerComponent 8 /Length " + pixels.length + " >>\nstream\n", pixels, "\nendstream"]);
      }
    }
    const size = entries.length + 1;
    write("xref\n0 " + size + "\n0000000000 65535 f \n" + entries.join("") +
      "trailer\n<< /Size " + size + " /Root 1 0 R >>\nstartxref\n" + offset + "\n%%EOF\n");
    closeSync(file);
  }
}
