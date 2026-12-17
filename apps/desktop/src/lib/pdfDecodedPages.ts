export type DecodedPage = {
  page: string;
  width: number;
  url: string;
  decoded: HTMLImageElement;
};

// The Blob cache avoids rasterizing twice. Retaining a few decoded images
// additionally avoids re-decoding millions of pixels when following a link
// and immediately going back. One owner at a time is responsible for the URL.
export class PdfDecodedPages {
  private entries: DecodedPage[] = [];
  private idleTimer?: number;
  private readonly maxBytes = 64 * 1024 * 1024;
  private constrained = false;

  constructor(private readonly idleMs?: number) {}

  setPressure(constrained: boolean) {
    this.constrained = constrained;
    if (constrained) this.clear();
  }

  take(page: string, width: number) {
    const index = this.entries.findIndex((image) => image.page === page && image.width === width);
    return index < 0 ? undefined : this.entries.splice(index, 1)[0];
  }

  put(image: DecodedPage) {
    if (this.constrained || image.decoded.naturalWidth * image.decoded.naturalHeight * 4 > this.maxBytes) {
      URL.revokeObjectURL(image.url);
      return;
    }
    const duplicate = this.take(image.page, image.width);
    if (duplicate && duplicate.url !== image.url) URL.revokeObjectURL(duplicate.url);
    this.entries.push(image);
    const bytes = () => this.entries.reduce((n, item) =>
      n + item.decoded.naturalWidth * item.decoded.naturalHeight * 4, 0);
    while (this.entries.length > 3 || bytes() > this.maxBytes) {
      URL.revokeObjectURL(this.entries.shift()!.url);
    }
    // Only unmounted pages are held here. Keep compressed blobs available
    // for longer return trips without pinning large decoded images.
    if (this.idleMs && this.entries.length) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = window.setTimeout(() => this.clear(), this.idleMs);
    }
  }

  clear() {
    if (this.idleTimer !== undefined) window.clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    for (const entry of this.entries) URL.revokeObjectURL(entry.url);
    this.entries = [];
  }
}
