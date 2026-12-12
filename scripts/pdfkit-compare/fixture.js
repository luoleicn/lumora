// Each run has distinct bytes, including the trial number, so the two readers
// get identical inputs without reusing images or search indexes across trials.
export function fixture(kind, trial) {
  const pages = 16;
  const children = Array.from({ length: pages }, (_, i) => (5 + i) + " 0 R").join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count " + pages + " /Kids [" + children + "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Annot /Subtype /Link /Rect [40 765 230 790] /A << /S /URI /URI (https://example.org) >> >>"
  ];
  for (let i = 0; i < pages; i++) {
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 840] /Annots [4 0 R] "
      + "/Resources << /Font << /F1 3 0 R >> >> /Contents " + (5 + pages + i) + " 0 R >>");
  }
  for (let i = 0; i < pages; i++) {
    const lines = kind === "text" ? 44 : 9;
    const text = Array.from({ length: lines }, (_, line) =>
      "(Page " + (i + 1) + " model " + trial + " / Sample document with searchable text on line " + line + ") Tj 0 -16 Td"
    ).join("\n");
    let stream = "BT /F1 11 Tf 40 780 Td " + text + " ET\n";
    if (kind === "vector") {
      for (let j = 0; j < 3500; j++) {
        stream += "0.2 0." + j % 9 + " 0.6 rg " + (40 + (j * 53 + i) % 512) + " " + (40 + j * 71 % 550) + " 4 3 re f\n";
      }
    }
    objects.push("<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream");
  }
  let pdf = "%PDF-1.5\n";
  let xref = "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  for (const [index, object] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
  }
  return new TextEncoder().encode(pdf + xref + "trailer\n<< /Size " + (objects.length + 1)
    + " /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF\n");
}
