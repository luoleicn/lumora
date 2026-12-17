export type PdfRequest = { signal?: AbortSignal; visible?: boolean };

type Job<T> = {
  load: () => Promise<T>;
  requests: PdfRequest[];
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

// Keys include the document's immutable session identity. Retain compressed images or text,
// never mounted DOM nodes, object URLs or full-size decoded canvases.
export class PdfResourceCache<T> {
  private readonly cache = new Map<string, { value: T; bytes: number }>();
  private readonly pending = new Map<string, Job<T>>();
  private readonly queued = new Set<string>();
  private generation = 0;
  private bytes = 0;
  private running = 0;
  private scheduled = false;

  constructor(
    private readonly measure: (value: T) => number,
    private readonly byteLimit: number,
    private readonly entryLimit: number,
    private readonly concurrency = 2
  ) {}

  clear() {
    this.generation++;
    this.cache.clear();
    this.bytes = 0;
  }

  has(key: string): boolean {
    return this.cache.has(key) || this.pending.has(key);
  }

  get(key: string, load: () => Promise<T>, request: PdfRequest = {}): Promise<T> {
    if (request.signal?.aborted) return Promise.reject(request.signal.reason);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached.value);
    }
    const job = this.pending.get(key);
    if (job) {
      if (this.queued.has(key)) job.requests.push(request);
      return job.promise;
    }

    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
    this.pending.set(key, { load, promise, resolve, reject, requests: [request] });
    this.queued.add(key);
    // Collect a whole React commit before prioritising. The previous page
    // often mounts first, even when it is entirely outside the viewport.
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        this.drain();
      });
    }
    return promise;
  }

  private drain() {
    const visible: string[] = [];
    const prefetch: string[] = [];
    for (const key of this.queued) {
      const job = this.pending.get(key)!;
      const live = job.requests.filter((r) => !r.signal?.aborted);
      if (!live.length) {
        this.queued.delete(key);
        this.pending.delete(key);
        job.reject(new DOMException("PDF page left the render window", "AbortError"));
        continue;
      }
      (live.some((r) => r.visible !== false) ? visible : prefetch).push(key);
    }
    for (const key of [...visible, ...prefetch]) {
      if (this.running >= this.concurrency) break;
      this.queued.delete(key);
      void this.run(key, this.pending.get(key)!);
    }
  }

  private async run(key: string, job: Job<T>) {
    const generation = this.generation;
    this.running++;
    try {
      const value = await job.load();
      const bytes = this.measure(value);
      if (generation === this.generation && bytes <= this.byteLimit) {
        this.cache.set(key, { value, bytes });
        this.bytes += bytes;
        while (this.bytes > this.byteLimit || this.cache.size > this.entryLimit) {
          const oldest = this.cache.keys().next().value!;
          this.bytes -= this.cache.get(oldest)!.bytes;
          this.cache.delete(oldest);
        }
      }
      job.resolve(value);
    } catch (error) {
      job.reject(error);
    } finally {
      this.pending.delete(key);
      this.running--;
      this.drain();
    }
  }
}
