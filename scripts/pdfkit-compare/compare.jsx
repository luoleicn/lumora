import { stress } from "./stress.jsx";
import { createRoot } from "react-dom/client";
import { emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { PdfReader as Baseline } from "baseline";
import { PdfReader } from "../../apps/desktop/src/components/PdfReader";
import { storePdfToDisk, readPdfFromDisk } from "../../apps/desktop/src/lib/fileStorage";
import "../../apps/desktop/src/styles.css";
import { fixture } from "./fixture";

const dir = __BENCH_DIR__;
const root = createRoot(document.getElementById("root"));
const query = (selector) => document.querySelector(selector);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error("WKWebView stopped delivering frames")), 3000);
  requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
});
async function until(condition, label) {
  const deadline = performance.now() + 10000;
  do {
    await frame();
    if (condition()) return performance.now();
  } while (performance.now() < deadline);
  throw Error(label + " timed out. " + document.body.innerText.slice(0, 180));
}

async function run(engine, kind, trial, file) {
  const Reader = engine === "pdfjs" ? Baseline : PdfReader;
  const paper = { id: file, title: file };
  const asset = { id: file, localPath: file };
  const annotations = [{ id: "mark", kind: "highlight", color: "#ff0", pageIndex: 0,
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }] }];
  let search;
  const update = (value) => { search = value; };
  const render = (term) => root.render(
    <Reader initialMacEngine={engine} paper={paper} fileAsset={asset} fileStorageDirectory={dir} annotations={annotations}
      pdfSearchQuery={term} onPdfSearchUpdate={update} onCreateAnnotation={() => {}} onDeleteAnnotation={() => {}} />
  );
  const page = (i) => query('[data-page-index="' + i + '"]');
  const ready = (i, width) => {
    const image = page(i)?.querySelector("img.native-pdf-page-image");
    if (engine === "pdfkit") return Number(page(i)?.querySelector("[data-pdf-surface]")?.dataset.presented) === width;
    if (engine === "pdfkit-png") return image?.complete && image.naturalWidth === width;
    const canvas = page(i)?.querySelector(".mac-pdf-page > :not(.mac-pdf-previous) canvas");
    return canvas?.width === width && canvas.style.visibility !== "hidden";
  };
  const data = { engine, kind, trial, dpr: devicePixelRatio, width: innerWidth };
  // Count the actual bytes returned by page raster commands. Metadata and
  // geometry messages are separate from the page-image payload.
  data.pageBytes = 0;
  data.pageRequests = 0;
  window.pdfMetrics = data;
  const originalDecode = HTMLImageElement.prototype.decode;
  const width = 800 * devicePixelRatio;
  if (engine === "pdfkit-png") {
    HTMLImageElement.prototype.decode = async function () {
      const t = performance.now();
      await originalDecode.call(this);
      if (this.naturalWidth === width * 1.5 && data.zoomDecode === undefined) {
        data.zoomDecode = performance.now() - t;
      }
    };
  }
  const start = performance.now();
  render("");
  if (trial === -1) {
    await wait(80000);
    return data;
  }
  data.first = await until(() => ready(0, width), "first page " + engine) - start;
  data.text = await until(() => page(0)?.querySelector(".react-pdf__Page__textContent span"), "text") - start;
  await until(() => page(0)?.querySelector("a") && ready(2, width), "link and prefetch");
  const scroll = query(".pdf-scroll");
  const gesture = (type, scale) => scroll.dispatchEvent(Object.assign(new Event(type, { cancelable: true }),
    { scale, clientX: 410, clientY: 290 }));
  gesture("gesturestart", 1);
  for (let step = 1; step <= 12; step++) {
    gesture("gesturechange", 1 + step / 24);
    await frame();
  }
  const zoom = performance.now();
  gesture("gestureend", 1.5);
  data.zoom = await until(() => ready(0, width * 1.5), "zoom") - zoom;
  const rect = page(0).getBoundingClientRect();
  const mark = page(0).querySelector(".highlight-rect").getBoundingClientRect();
  data.markDrift = Math.max(Math.abs(mark.x - rect.x - rect.width * 0.1), Math.abs(mark.y - rect.y - rect.height * 0.2));
  await until(() => ready(2, width * 1.5), "zoom prefetch");
  for (const [tag, index] of [["jump", 8], ["back", 0]]) {
    const t = performance.now();
    scroll.scrollTop = (1200 * 1.4 + 18) * index + 70;
    data[tag] = await until(() => ready(index, width * 1.5), tag) - t;
    await until(() => ready(index + 2, width * 1.5), "adjacent pages");
  }
  for (const [tag, term] of [["search", "searchable"], ["repeat", "model"]]) {
    search = undefined;
    const t = performance.now();
    render(term);
    data[tag] = await until(() => search && !search.pending && search.totalMatches > 0, tag) - t;
    data[tag + "Hits"] = search.totalMatches;
    await until(() => query(".search-highlight-rect"), "highlight");
  }
  render("");
  await wait(120);
  // Sweep through five pages at a fixed CSS speed. Count frames where the
  // viewport centre is over paper but no full-resolution page is available.
  const travel = 5 * (1200 * 1.4 + 18);
  const startScroll = performance.now();
  let previous = startScroll;
  let misses = 0;
  const intervals = [];
  while (true) {
    await frame();
    const now = performance.now();
    intervals.push(now - previous);
    previous = now;
    const center = scroll.scrollTop + scroll.clientHeight / 2 - 14;
    const index = Math.floor(center / 1698);
    if (center % 1698 < 1680 && !ready(index, width * 1.5)) misses++;
    const fraction = Math.min(1, (now - startScroll) / 1800);
    scroll.scrollTop = 70 + travel * fraction;
    if (fraction >= 1) break;
  }
  data.scrollFrames = intervals.length;
  data.scrollMisses = misses;
  data.p95Frame = intervals.sort((a, b) => a - b)[Math.ceil(0.95 * intervals.length) - 1];
  await until(() => ready(5, width * 1.5), "scroll end");
  HTMLImageElement.prototype.decode = originalDecode;
  window.pdfMetrics = undefined;
  if (engine === "pdfkit") {
    const top = scroll.scrollTop;
    await emit("lumora-pdf-view-command", "pdfjs");
    await until(() => page(5)?.querySelector("canvas")?.width === width * 1.5, "PDF.js switch");
    await frame();
    data.toJsDrift = Math.abs(scroll.scrollTop - top);
    await emit("lumora-pdf-view-command", "pdfkit");
    await until(() => ready(5, width * 1.5), "PDFKit switch");
    await frame();
    data.toKitDrift = Math.abs(scroll.scrollTop - top);
  }
  root.render(null);
  await until(() => !query(".reader"), "unmount");
  await wait(150);
  return data;
}

const results = [];
async function compare() {
  const { kind, trial } = JSON.parse(new TextDecoder().decode(await readPdfFromDisk(dir, "trial.json")));
  if (["long", "scan", "tabs"].includes(kind)) {
    const row = await stress({ root, kind, trial, until, wait, dir });
    await storePdfToDisk(dir, kind + "-" + trial + ".json", new TextEncoder().encode(JSON.stringify(row)));
    return;
  }
  // Use a distinct, equal-length PDF comment for each renderer. Otherwise
  // PDFKit's two modes can share a text or search cache keyed by digest.
  const source = fixture(kind, trial);
  const modes = ["pdfjs", "pdfkit-png", "pdfkit"];
  const order = trial < 0 ? ["pdfkit"] : [...modes.slice(trial % 3), ...modes.slice(0, trial % 3)];
  for (const engine of order) {
    const bytes = new Uint8Array(source.length + 4);
    bytes.set(source);
    bytes.set([37, 65 + modes.indexOf(engine), 32, 10], source.length);
    const file = await storePdfToDisk(dir, kind + trial + "-" + engine + ".pdf", bytes);
    const result = await run(engine, kind, trial, file);
    results.push(result);
    await storePdfToDisk(dir, kind + "-" + trial + "-" + engine + ".json", new TextEncoder().encode(JSON.stringify(result)));
  }
}
async function finish(error) {
  if (error) {
    const report = { dpr: devicePixelRatio, width: innerWidth, error: error.toString(), results };
    await storePdfToDisk(dir, "error.json", new TextEncoder().encode(JSON.stringify(report, null, 2)));
  }
  await invoke("complete_app_exit");
}
compare().then(() => finish(), finish);
