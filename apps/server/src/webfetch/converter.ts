/**
 * Converts fetched HTML pages in a worker with a time limit. The libraries
 * that do it (linkedom, Readability, turndown) were not written for hostile
 * input: turndown trims its result with a pattern that takes quadratic time
 * on long runs of whitespace, and a page of `<br>` tags or `&nbsp;` blocked
 * the server's event loop for minutes, for every user (security review
 * 1.12., finding 26). In the worker such a page only costs its own fetch.
 */
import { Worker } from 'node:worker_threads';
import { WebFetchError } from './errors.ts';

/** What {@link PageConverter.convert} returns, as `pageToMarkdown` does. */
export interface ConvertedPage {
  markdown: string;
  mainContent: boolean;
}

/** Options of {@link PageConverter}; tests shorten the time limit. */
export interface PageConverterOptions {
  /** How long one page may take. */
  timeoutMs?: number;
  /** Heap of the worker in MiB; a page of 2 MiB needs a fraction of it. */
  memoryMb?: number;
}

interface Pending {
  html: string;
  base: string;
  fullPage: boolean;
  resolve: (page: ConvertedPage) => void;
  reject: (error: Error) => void;
  /** Set once the page went to the worker. */
  timer?: ReturnType<typeof setTimeout>;
}

/** A worker that never gets its libraries loaded is given up after this long. */
const STARTUP_TIMEOUT_MS = 60_000;

// TypeScript in development and tests (Node strips the types), the bundled
// entry next to `index.js` in production.
const WORKER_URL = new URL(import.meta.url.endsWith('.ts') ? './convert-worker.ts' : './convert-worker.js', import.meta.url);

/**
 * Converts pages one at a time in a worker that starts with the first page
 * and is replaced when a page takes too long or too much memory.
 */
export class PageConverter {
  readonly #timeoutMs: number;
  readonly #memoryMb: number;
  readonly #pending = new Map<number, Pending>();
  #worker: Worker | null = null;
  #ready = false;
  /** The page the worker is on; one at a time, so its limit is its own. */
  #busy: number | null = null;
  #next = 0;

  /**
   * @param options - Limits; see {@link PageConverterOptions}.
   */
  constructor(options: PageConverterOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#memoryMb = options.memoryMb ?? 384;
  }

  /**
   * Converts a page, see `pageToMarkdown`.
   *
   * @param html - The page.
   * @param base - URL of the page, for relative links.
   * @param fullPage - Skip the main content and convert everything.
   * @returns The Markdown and whether it is only the main content.
   * @throws {WebFetchError} `too_complex` if the page took too long or too
   *   much memory; the worker is replaced then.
   */
  convert(html: string, base: URL, fullPage: boolean): Promise<ConvertedPage> {
    this.#start();
    const id = ++this.#next;
    return new Promise<ConvertedPage>((resolve, reject) => {
      this.#pending.set(id, { html, base: base.href, fullPage, resolve, reject });
      this.#sendNext();
    });
  }

  /** Ends the worker; the next page starts a new one. */
  close(): void {
    this.#stop(new WebFetchError('aborted', 'The page converter was shut down.'));
  }

  /** Hands the oldest waiting page to the worker once it is free. */
  #sendNext(): void {
    const worker = this.#worker;
    if (!worker || !this.#ready || this.#busy !== null) {
      return;
    }
    const next = this.#pending.entries().next();
    if (next.done) {
      return;
    }
    const [id, pending] = next.value;
    this.#busy = id;
    pending.timer = setTimeout(() => {
      this.#fail(id, new WebFetchError('too_complex', `Converting the page took longer than ${this.#timeoutMs / 1000} s and was stopped.`));
    }, this.#timeoutMs);
    worker.postMessage({ id, html: pending.html, base: pending.base, fullPage: pending.fullPage });
  }

  #start(): Worker {
    if (this.#worker) {
      return this.#worker;
    }
    const worker = new Worker(WORKER_URL, {
      // Keys, database URL and server secret stay in the server's thread;
      // only where temporary files go (tsx keeps its cache there in
      // development, else it wrote to `undefined/temp`).
      env: Object.fromEntries(
        ['TEMP', 'TMP', 'TMPDIR', 'SystemRoot'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
      ),
      resourceLimits: { maxOldGenerationSizeMb: this.#memoryMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    });
    // The server keeps the process alive; tests end without closing it.
    worker.unref();
    const startup = setTimeout(() => {
      if (this.#worker === worker && !this.#ready) {
        this.#stop(new WebFetchError('too_complex', 'The page converter did not start.'));
      }
    }, STARTUP_TIMEOUT_MS);
    startup.unref();
    worker.on('message', (message: { ready: true } | { id: number; result?: ConvertedPage; error?: string }) => {
      if ('ready' in message) {
        clearTimeout(startup);
        this.#ready = true;
        this.#sendNext();
        return;
      }
      const pending = this.#pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pending.delete(message.id);
        if (message.result) {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(message.error ?? 'The page could not be converted.'));
        }
      }
      this.#busy = null;
      this.#sendNext();
    });
    worker.on('error', (error: Error & { code?: string }) => {
      const reason =
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new WebFetchError('too_complex', 'Converting the page needed too much memory and was stopped.')
          : new WebFetchError('too_complex', `The page converter failed: ${error.message}`);
      if (this.#busy !== null) {
        this.#fail(this.#busy, reason);
      } else {
        this.#stop(reason);
      }
    });
    worker.on('exit', () => {
      if (this.#worker === worker) {
        this.#stop(new WebFetchError('too_complex', 'The page converter stopped unexpectedly.'));
      }
    });
    this.#worker = worker;
    this.#ready = false;
    return worker;
  }

  /** Gives up one page: its worker goes, the pages after it get a new one. */
  #fail(id: number, reason: Error): void {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    const worker = this.#worker;
    this.#worker = null;
    this.#ready = false;
    this.#busy = null;
    void worker?.terminate();
    if (this.#pending.size > 0) {
      this.#start();
    }
  }

  /** Ends the worker and every page waiting for it. */
  #stop(reason: Error): void {
    const worker = this.#worker;
    this.#worker = null;
    this.#ready = false;
    this.#busy = null;
    void worker?.terminate();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.#pending.clear();
  }
}

let shared: PageConverter | null = null;

/**
 * The page converter of the whole server; its worker starts with the first
 * page.
 *
 * @returns The shared instance.
 */
export function sharedConverter(): PageConverter {
  shared ??= new PageConverter();
  return shared;
}
