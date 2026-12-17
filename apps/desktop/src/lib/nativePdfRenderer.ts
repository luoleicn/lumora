import { PdfResourceCache, type PdfRequest } from "./pdfResourceCache";
import { invoke } from "@tauri-apps/api/core";
import type { PdfRenderPolicy } from "./pdfRenderPolicy";
import type { PdfTile } from "./pdfTiles";
import { decodeNativeWords, type NativePdfWord } from "./nativePdfWords";
import { pageSearchResults, type PdfSearchResults } from "./pdfSearch";

export type NativePdfPageInfo = {
  width: number;
  height: number;
  links: NativePdfLink[];
};

export type NativePdfDocumentInfo = {
  sessionId: string;
  pages: NativePdfPageInfo[];
  /** Set only on a partial response containing the first sheet. */
  totalPages?: number;
};

export type NativePdfInternalLinkTarget = {
  kind: "internal";
  pageIndex: number;
  top?: number;
};

export type NativePdfLinkTarget =
  | NativePdfInternalLinkTarget
  | { kind: "external"; url: string };

export type NativePdfLink = {
  x: number;
  y: number;
  width: number;
  height: number;
  target: NativePdfLinkTarget;
};

const pageImages = new PdfResourceCache<Blob>((image) => image.size, 48 * 1024 * 1024, 48);
type TextPage = { words: NativePdfWord[]; links: NativePdfLink[]; cost: number };
const pageText = new PdfResourceCache<TextPage>((page) => page.cost, 8 * 1024 * 1024, 64);
const pageLinks = new PdfResourceCache<NativePdfLink[]>((links) =>
  links.reduce((cost, link) => cost + 128 + (link.target.kind === "external" ? link.target.url.length * 2 : 0), 0),
  4 * 1024 * 1024, 64);

export function clearNativePageCaches() {
  pageText.clear();
  pageLinks.clear();
  pageImages.clear();
}

export type MacPdfEngine = "pdfkit" | "pdfkit-png" | "pdfjs";

export function shouldUseNativePdfRenderer(policy: PdfRenderPolicy, engine: MacPdfEngine = "pdfjs"): boolean {
  return policy.tier.startsWith("linux-") || (policy.macWebKit === true && engine !== "pdfjs");
}

export function closeNativePdfDocument(sessionId: string) {
  void invoke("native_pdf_close", { sessionId }).catch((error) => {
    console.warn("Failed to release native PDF session", error);
  });
}

export function isLinuxNativePdfPlatform(
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent
): boolean {
  return /linux/i.test(platform) || /linux/i.test(userAgent);
}

export async function openNativePdfDocument(bytes: Uint8Array): Promise<NativePdfDocumentInfo> {
  // Legacy IndexedDB PDFs have no native path. Transfer them in bounded raw
  // chunks: sending one 50–100 MB ArrayBuffer makes affected JavaScriptCore
  // versions atomize millions of numeric properties before Rust sees it.
  const uploadId = crypto.randomUUID();
  const chunkSize = 1024 * 1024;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const chunk = bytes.slice(offset, Math.min(bytes.byteLength, offset + chunkSize));
    await invoke("native_pdf_stage_chunk", chunk.buffer as ArrayBuffer, {
      headers: {
        "x-lumora-pdf-upload-id": encodeURIComponent(uploadId),
        "x-lumora-pdf-upload-reset": offset === 0 ? "1" : "0"
      }
    });
  }
  return decodeNativePdfDocumentInfo(
    await invoke<unknown>("native_pdf_open_upload", { uploadId })
  );
}

export async function openNativePdfPath(
  directory: string,
  fileName: string,
  firstPageWidth?: number
): Promise<NativePdfDocumentInfo> {
  return decodeNativePdfDocumentInfo(await invoke<unknown>("native_pdf_open_path", {
    dir: directory,
    fileName,
    ...(firstPageWidth ? { firstPageWidth } : {})
  }));
}

export async function completeNativePdfDocument(first: NativePdfDocumentInfo) {
  if (first.totalPages === undefined) return first;
  const full = decodeNativePdfDocumentInfo(
    await invoke<unknown>("native_pdf_document_pages", { sessionId: first.sessionId })
  );
  if (full.sessionId !== first.sessionId || full.totalPages !== undefined ||
      full.pages.length !== first.totalPages || full.pages[0].width !== first.pages[0].width ||
      full.pages[0].height !== first.pages[0].height) {
    throw new Error("The remaining PDF pages do not match the opened document.");
  }
  return full;
}

/**
 * Runtime boundary for the Rust -> TypeScript native PDF contract.
 *
 * A generic passed to `invoke` is only a compile-time assertion. Validate the
 * actual JSON here so a renamed/missing destination field cannot silently
 * degrade into page zero navigation.
 */
export function decodeNativePdfDocumentInfo(value: unknown): NativePdfDocumentInfo {
  if (!isRecord(value) || typeof value.sessionId !== "string" || !Array.isArray(value.pages)) {
    throw new Error("Native PDF metadata has an invalid document shape.");
  }

  const pageCount = value.pages.length;
  const pages = value.pages.map((page, pageIndex) => {
    if (!isRecord(page)
      || !isPositiveFiniteNumber(page.width)
      || !isPositiveFiniteNumber(page.height)) {
      throw new Error(`Native PDF metadata has invalid dimensions for page ${pageIndex + 1}.`);
    }

    const rawLinks = Array.isArray(page.links) ? page.links : [];
    return {
      width: page.width,
      height: page.height,
      links: rawLinks
        .map((link) => decodeNativePdfLink(link, pageCount))
        .filter((link): link is NativePdfLink => link !== undefined)
    };
  });

  if (value.totalPages !== undefined) {
    const totalPages = value.totalPages;
    if (pages.length !== 1 || typeof totalPages !== "number" || !Number.isInteger(totalPages)
      || totalPages <= 1 || totalPages > 100_000) {
      throw new Error("Invalid partial PDF metadata.");
    }
    return { sessionId: value.sessionId, pages, totalPages };
  }
  return { sessionId: value.sessionId, pages };
}

function nativePageKey(sessionId: string, pageNumber: number, width: number) {
  return `${sessionId}:${pageNumber}:${width}`;
}

export function hasNativePdfPage(sessionId: string, pageNumber: number, pixelWidth: number) {
  return pageImages.has(nativePageKey(sessionId, pageNumber, normalizeNativePdfPixelWidth(pixelWidth)));
}

export function renderNativePdfPage(
  sessionId: string,
  pageNumber: number,
  pixelWidth: number,
  request?: PdfRequest,
  tile?: PdfTile
): Promise<Blob> {
  const width = normalizeNativePdfPixelWidth(pixelWidth);
  const page = nativePageKey(sessionId, pageNumber, width);
  const key = tile ? `${page}:${tile.x}:${tile.y}:${tile.width}:${tile.height}` : page;
  // Tiles share the same cache, visibility priority and concurrency cap.
  return pageImages.get(key, async () => {
    const args = { sessionId, pageNumber, pixelWidth: width };
    const buffer = tile
      ? await invoke<ArrayBuffer>("native_pdf_render_tile", { ...args, tile })
      : await invoke<ArrayBuffer>("native_pdf_render_page", args);
    return new Blob([buffer], { type: "image/png" });
  }, request);
}

export function loadNativePdfPageText(
  sessionId: string, pageNumber: number, page: NativePdfPageInfo, pageCount: number, request?: PdfRequest
) {
  return pageText.get(`${sessionId}:${pageNumber}`, async () => {
    const data = await invoke<ArrayBuffer>("native_pdf_page_text", { sessionId, pageNumber });
    const { words, links } = decodeNativeWords(data, page);
    const valid = links.map((link) => decodeNativePdfLink(link, pageCount))
      .filter((link): link is NativePdfLink => link !== undefined);
    return { words, links: valid, cost: data.byteLength * 2 + words.length * 80 };
  }, request);
}

export function loadNativePdfPageLinks(
  sessionId: string, pageNumber: number, pageCount: number, request: PdfRequest
) {
  return pageLinks.get(`${sessionId}:${pageNumber}`, async () => {
    const links = await invoke<unknown>("native_pdf_page_links", { sessionId, pageNumber });
    if (!Array.isArray(links)) throw new Error("Malformed native PDF links.");
    return links.map((link) => decodeNativePdfLink(link, pageCount))
      .filter((link): link is NativePdfLink => link !== undefined);
  }, request);
}

export async function findInNativePdfText(
  sessionId: string, query: string, pageCount: number, cancelled: () => boolean, progress: (count: number) => void
): Promise<PdfSearchResults> {
  const counts: number[] = [];
  let total = 0;
  while (counts.length < pageCount && !cancelled()) {
    const block = await invoke<number[]>("native_pdf_search", { sessionId, query, start: counts.length });
    if (cancelled() || !block.length) break;
    for (const count of block) {
      if (counts.length === pageCount) break;
      counts.push(count);
      total += count;
    }
    if (counts.length < pageCount) progress(total);
  }
  return pageSearchResults(counts);
}

export function normalizeNativePdfPixelWidth(pixelWidth: number): number {
  if (!Number.isFinite(pixelWidth)) {
    return 1024;
  }
  return Math.min(8192, Math.max(256, Math.round(pixelWidth)));
}

function decodeNativePdfLink(value: unknown, pageCount: number): NativePdfLink | undefined {
  if (!isRecord(value)
    || !isFiniteNumber(value.x)
    || !isFiniteNumber(value.y)
    || !isPositiveFiniteNumber(value.width)
    || !isPositiveFiniteNumber(value.height)
    || !isRecord(value.target)) {
    return undefined;
  }

  const target = value.target;
  let decodedTarget: NativePdfLinkTarget;
  if (target.kind === "internal") {
    if (!Number.isInteger(target.pageIndex)
      || (target.pageIndex as number) < 0
      || (target.pageIndex as number) >= pageCount
      || (target.top !== undefined && !isFiniteNumber(target.top))) {
      return undefined;
    }
    decodedTarget = {
      kind: "internal",
      pageIndex: target.pageIndex as number,
      ...(target.top === undefined ? {} : { top: target.top as number })
    };
  } else if (target.kind === "external" && typeof target.url === "string") {
    decodedTarget = { kind: "external", url: target.url };
  } else {
    return undefined;
  }

  return {
    x: value.x,
    y: value.y,
    width: value.width,
    height: value.height,
    target: decodedTarget
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}
