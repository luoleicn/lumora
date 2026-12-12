// Only the comparison build imports this wrapper. Record completed image
// commands without changing the runtime's IPC object or the release app.
import { invoke as send } from "@tauri-apps/api/core";
export * from "@tauri-apps/api/core";

export async function invoke(command, args, options) {
  const row = window.pdfMetrics;
  const start = performance.now();
  const result = await send(command, args, options);
  if (row && (command === "native_pdf_render_page" || command === "pdfkit_paint")) {
    const bytes = result.byteLength ?? 0;
    row.pageBytes += bytes;
    row.pageRequests++;
    if ((args.pageNumber ?? args.number) === 1 && (args.pixelWidth ?? args.pixels) === devicePixelRatio * 1200) {
      row.zoomBytes = bytes;
      row.zoomCommand = performance.now() - start;
    }
  }
  return result;
}
