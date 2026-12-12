import { PdfReader } from "../../apps/desktop/src/components/PdfReader";

export async function stress({ root, kind, trial, until, wait, dir }) {
  const tabs = kind === "tabs";
  const files = tabs ? Array.from({ length: 20 }, (_, n) => "tab" + n + ".pdf") : [kind + ".pdf"];
  const row = { kind, trial, opened: 0, layouts: 0, shifts: 0, textBytes: 0, pageRequests: 0, pageBytes: 0 };
  window.pdfMetrics = row;
  let state;
  const update = (value) => { state = value; };
  const render = (active, term = "") => root.render(files.map((file, index) =>
    <div key={file} data-active={index === active ? "yes" : "no"} data-tab={index} style={{ position: "absolute", inset: 0, visibility: index === active ? "visible" : "hidden" }}>
      <PdfReader active={index === active} paper={{ id: file, title: file }} fileAsset={{ id: file, localPath: file }}
        fileStorageDirectory={dir} annotations={[]} onCreateAnnotation={() => {}} onDeleteAnnotation={() => {}}
        pdfSearchQuery={term} onPdfSearchUpdate={index === active ? update : undefined} />
    </div>
  ));
  const page = (n, tab = 0) => document.querySelector(
    '[data-active="yes"][data-tab="' + tab + '"] [data-pdf-surface="' + n + '"][data-presented]');
  const start = performance.now();
  render(0);
  row.first = await until(() => page(1), "first") - start;
  await until(() => document.querySelector(".native-pdf-text-layer span") && document.querySelector(".native-pdf-link-layer a"), "text & link");
  await wait(250);
  row.initialSessions = row.opened;
  if (tabs) {
    for (let i = 1; i < files.length; i++) {
      render(i);
      await until(() => page(1, i), "tab");
    }
    await wait(600);
    const t = performance.now();
    render(0);
    row.return = await until(() => page(1), "return") - t;
  } else {
    const scroll = document.querySelector(".pdf-scroll");
    const before = row.layouts;
    for (let i = 1; i <= 18; i++) {
      scroll.scrollTop = i * 12;
      await new Promise(requestAnimationFrame);
    }
    row.inPageLayouts = row.layouts - before;
    const index = kind === "long" ? 950 : 90;
    const t = performance.now();
    scroll.scrollTop = index * 1138 + 50;
    row.jump = await until(() => page(index + 1), "deep jump") - t;
    await wait(250);
    for (const [name, term] of [["search", "Chapter"], ["repeat", "example"]]) {
      state = undefined;
      const start = performance.now();
      render(0, term);
      row[name + "Visible"] = await until(() => document.querySelector(".search-highlight-rect"), "highlight") - start;
      row[name] = await until(() => state && !state.pending && state.totalMatches > 0, "search") - start;
      row[name + "Hits"] = state.totalMatches;
      render(0);
      await wait(100);
    }
  }
  root.render(null);
  await wait(150);
  window.pdfMetrics = undefined;
  return row;
}
