// Only the comparison build imports this wrapper. Record completed image
// commands without changing the runtime's IPC object or the release app.
import { invoke as send } from "@tauri-apps/api/core";
export * from "@tauri-apps/api/core";

export async function invoke(command, args, options) {
  const row = window.pdfMetrics;
  const start = performance.now();
  const result = await send(command, args, options);
  if (row && row.opened !== undefined) {
    if (command === "native_pdf_open_path") row.opened++;
    if (command === "pdfkit_layout") row.layouts++;
    if (command === "pdfkit_scroll") row.shifts++;
    if (command === "native_pdf_page_text") row.textBytes += typeof result === "string"
      ? new TextEncoder().encode(result).length : result.byteLength;
  }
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
