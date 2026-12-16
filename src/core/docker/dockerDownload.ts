// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// Downloads over HTTPS from one host: the Docker CLI of Devspaces (download.docker.com, with its pinned SHA-256;
// ownDockerCli.ts), Lima (github.com, with its pinned SHA-256; src/core/vm/lima.ts), whose redirects may lead to
// another HTTPS host, and the files of the image of the VM (ghcr.io; src/core/vm/vmImage.ts): the disk for Lima and the
// `.wsl` file of the WSL distribution of Devspaces (wslSetup.ts).
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { userAgent } from '../http';
import { errorMessage } from '../errors';
import { abortError, sleep } from '../ports';
import { isHttpsUrl, isHttpsUrlOf } from './dockerSetup';

const MAX_REDIRECTS = 5;

/** A response of GET: the status, the headers (names in lower case), and the body as a stream. */
export interface DownloadResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: NodeJS.ReadableStream;
}

/**
 * GET of one URL, without following redirects, with the request `headers` (none by default). Rejects with an AbortError
 * when the signal aborts.
 */
export type HttpGet = (url: string, signal: AbortSignal, headers?: Record<string, string>) => Promise<DownloadResponse>;

/**
 * GET with the Node.js `https` module (VS Code applies its proxy settings to it in the extension host), with the
 * User-Agent of Devspaces.
 */
export const nodeHttpsGet: HttpGet = (url, signal, headers = {}) =>
  new Promise((resolve, reject) => {
    const request = https.get(url, { signal, headers: { ...headers, 'User-Agent': userAgent() } }, (response) => {
      resolve({ statusCode: response.statusCode ?? 0, headers: response.headers, body: response });
    });
    request.on('error', reject);
  });

export interface DownloadOptions {
  /** HTTPS URL of `host`. */
  url: string;
  /** The only host of the download and of its redirects (see `anyHttpsRedirect`). */
  host: string;
  /** The SHA-256 (hex) and, when known, the size in bytes that the file must have; it is not kept otherwise. */
  expected?: { sha256: string; size?: number };
  /**
   * Redirects may lead to any HTTPS host, not only to `host`. Only with `expected`: its SHA-256 decides about the file,
   * whichever host serves it (the storage of a build server, a mirror). Default: false.
   */
  anyHttpsRedirect?: boolean;
  /**
   * The redirects that are followed, each within `host` (or `anyHttpsRedirect`). Default: 5. With 0, a redirect fails
   * the download.
   */
  maxRedirects?: number;
  /**
   * The download fails as soon as it has more bytes, also by its Content-Length, so that a body without an end does not
   * fill the disk before the SHA-256 is checked. Default: no limit.
   */
  maxBytes?: number;
  /**
   * The download fails when no bytes arrive for this long, also before the server answers, with the message "The
   * download of <url> received no bytes for <n> seconds." A cancel through `signal` stays an AbortError. Default: no
   * limit.
   */
  stalledAfterMs?: number;
  /** The file to write. A partial download is written next to it (`.download`) and removed on failure. */
  target: string;
  signal?: AbortSignal;
  /** Called while bytes arrive; `total` from Content-Length, when known. */
  onProgress?: (received: number, total: number | undefined) => void;
  /**
   * Headers of the requests to `host` (for example the token of a registry), never sent to another host that a redirect
   * leads to.
   */
  headers?: Record<string, string>;
  /** For tests. Default: `nodeHttpsGet`. */
  get?: HttpGet;
  /** A cut connection is not the end of the download. Default: the first cut fails the download. */
  resume?: DownloadResumeOptions;
}

/**
 * A download that continues after a cut: when the connection fails or closes before the end of the file, when no bytes
 * arrive for `stalledAfterMs`, or on HTTP status 408, 429 or 5xx, a new try requests `url` again, after a wait, with the
 * header `Range: bytes=<received>-` (to every host of its redirects), and writes the rest behind the bytes received. A
 * server that answers with the whole file (status 200) starts the file again at the first byte. The SHA-256 and the size
 * check the whole file at the end. The download fails after `triesWithoutBytes` tries in a row without a new byte, and
 * after 100 tries. A refused URL or redirect, another HTTP status, and a file that is not the expected one end it at
 * once.
 */
export interface DownloadResumeOptions {
  /** The tries in a row without a new byte before the download fails. Default: 5. */
  triesWithoutBytes?: number;
  /** The wait before a new try; it doubles for each try in a row without a new byte, up to 16 times. Default: 1 second. */
  waitMs?: number;
  /** New headers for the requests to `host` before each new try, for example a new token of a registry. Default: `headers`. */
  headers?: (signal: AbortSignal) => Promise<Record<string, string>>;
  /** A sentence for the log at each cut, and when the server starts the file again at the first byte. */
  onNotice?: (message: string) => void;
}

function header(headers: DownloadResponse['headers'], name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Ends a response that is not read, so that its connection is released. */
function discard(response: DownloadResponse): void {
  const body = response.body as NodeJS.ReadableStream & { destroy?: () => void };
  body.destroy?.();
}


/** The most tries of one download, also when each try brings new bytes. */
const MAX_TRIES = 100;
/** The longest wait before a new try is this many times `waitMs`. */
const MAX_WAIT_FACTOR = 16;

/** The bytes of the partial file so far: they are in the file, and in the hash, in their order. */
interface Received {
  bytes: number;
  hash: crypto.Hash;
  /** The size of the whole file, from the pin, Content-Length or Content-Range; undefined while not known. */
  total: number | undefined;
  /** The write to the file that has not ended yet. */
  writing: Promise<void> | undefined;
}

/** Errors that a new try cannot change: a refused URL, redirect or HTTP status, a file that is not the expected one, the file system. */
const finalErrors = new WeakSet<object>();

function final<T extends Error>(error: T): T {
  finalErrors.add(error);
  return error;
}

function isFinal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && finalErrors.has(error);
}

/** The cause of a cut, for the log: Node.js names a connection that closed before the end of the body "aborted". */
function cutReason(error: unknown): string {
  const message = errorMessage(error).replace(/\.$/, '');
  return message === 'aborted' ? 'the connection closed before the end of the file (aborted)' : message;
}

function secondsOf(ms: number): string {
  const seconds = Math.round(ms / 100) / 10;
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

function bytesOf(received: Received): string {
  return received.total === undefined ? `${received.bytes} bytes` : `${received.bytes} of ${received.total} bytes`;
}

/**
 * Downloads `url` to `target`. Throws when the URL, or the target of a redirect, is not an HTTPS URL of `host` (with
 * `anyHttpsRedirect`, a redirect only needs HTTPS), on an HTTP error, when the file has not the `expected` size and
 * SHA-256, when no bytes arrived for `stalledAfterMs`, and with an AbortError when the signal aborts. With `resume`, a
 * cut connection is not the end of the download (see `DownloadResumeOptions`). Existing `target` is replaced only after a
 * complete download.
 */
export async function downloadFile(options: DownloadOptions): Promise<void> {
  const signal = options.signal ?? new AbortController().signal;
  const { host, expected, resume } = options;
  if (!isHttpsUrlOf(options.url, host)) throw new Error(`Downloads come only from https://${host}: ${options.url}`);
  // Without a SHA-256, the host is the only check of the file.
  if (options.anyHttpsRedirect === true && expected === undefined) throw new Error('A download that may be redirected to any host needs a SHA-256.');
  if (signal.aborted) throw abortError();
  const partial = `${options.target}.download`;
  // The partial file is always a new file ('wx'), never one that exists or a link that another program put there. It
  // stays open for all tries, which write at their place in it. Removed before the request: the body must not start to
  // flow before it is read.
  await fs.promises.rm(partial, { force: true });
  const handle = await fs.promises.open(partial, 'wx');
  // The pinned size counts as the size of the file from the start, so that a body without Content-Length that ends early
  // is a cut too.
  const received: Received = { bytes: 0, hash: crypto.createHash('sha256'), total: expected?.size, writing: undefined };
  let closed = false;
  try {
    let headers = options.headers;
    let withoutBytes = 0;
    for (let tries = 1; ; tries++) {
      const before = received.bytes;
      try {
        if (tries > 1 && resume?.headers !== undefined) {
          const renew = resume.headers;
          headers = await withStallLimit(options, signal, (trySignal) => renew(trySignal));
        }
        await withStallLimit(options, signal, (trySignal, onBytes) => fetchOnce(options, handle, received, headers, trySignal, onBytes));
        break;
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (resume === undefined || isFinal(error)) throw error;
        withoutBytes = received.bytes > before ? 0 : withoutBytes + 1;
        const limit = Math.max(1, resume.triesWithoutBytes ?? 5);
        if (withoutBytes >= limit || tries >= MAX_TRIES) {
          throw new Error(
            `The download of ${options.url} stopped after ${tries} tries with ${bytesOf(received)}, the last ${withoutBytes} tries without a new byte: ${cutReason(error)}.`,
            { cause: error },
          );
        }
        const waitMs = (resume.waitMs ?? 1000) * Math.min(2 ** withoutBytes, MAX_WAIT_FACTOR);
        resume.onNotice?.(
          `The download of ${options.url} was cut after ${bytesOf(received)}: ${cutReason(error)}. Try ${tries + 1} continues at byte ${received.bytes} in ${secondsOf(waitMs)}.`,
        );
        await sleep(waitMs, signal);
      }
    }
    if (expected !== undefined) {
      const sha256 = received.hash.digest('hex');
      if ((expected.size !== undefined && received.bytes !== expected.size) || sha256 !== expected.sha256.toLowerCase()) {
        const size = expected.size === undefined ? '' : `${expected.size} bytes with `;
        throw new Error(`The download of ${options.url} is not the file of its pin: ${received.bytes} bytes with the SHA-256 ${sha256}, expected ${size}${expected.sha256}.`);
      }
    }
    closed = true;
    await handle.close();
    await fs.promises.rename(partial, options.target);
  } catch (error) {
    if (!closed) await handle.close().catch(() => undefined);
    await fs.promises.rm(partial, { force: true }).catch(() => undefined);
    if (signal.aborted) throw abortError();
    throw error;
  }
}

/**
 * `run` with a signal that also aborts when no bytes arrived for `stalledAfterMs` (also before the server answers); then
 * it fails with "The download of <url> received no bytes for <n> seconds." A cancel through `signal` stays an AbortError.
 */
async function withStallLimit<T>(options: DownloadOptions, signal: AbortSignal, run: (signal: AbortSignal, onBytes: () => void) => Promise<T>): Promise<T> {
  const { stalledAfterMs } = options;
  if (stalledAfterMs === undefined) return run(signal, () => undefined);
  const stall = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const watch = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), stalledAfterMs);
  };
  watch();
  try {
    return await run(AbortSignal.any([signal, stall.signal]), watch);
  } catch (error) {
    if (stall.signal.aborted && !signal.aborted) {
      throw new Error(`The download of ${options.url} received no bytes for ${Math.round(stalledAfterMs / 1000)} seconds.`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One try: the request of `url` (from the byte `received.bytes` on with a Range request, when it is not 0), its redirects,
 * and the body, written to `handle` at its place. Returns when the body ended with all bytes of the file (as far as its
 * size is known); throws otherwise. Errors that a new try cannot change are `final`.
 */
async function fetchOnce(
  options: DownloadOptions,
  handle: fs.promises.FileHandle,
  received: Received,
  headers: Record<string, string> | undefined,
  signal: AbortSignal,
  onBytes: () => void,
): Promise<void> {
  const get = options.get ?? nodeHttpsGet;
  const { host, expected, maxBytes } = options;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  // An earlier try received all bytes, and only its connection failed afterwards.
  if (received.bytes > 0 && received.bytes === received.total) return;
  const from = received.bytes;
  // To every host of the redirects: the storage of a registry continues the download too.
  const range: Record<string, string> | undefined = from > 0 ? { Range: `bytes=${from}-` } : undefined;
  let url = options.url;
  let response: DownloadResponse | undefined;
  for (let redirects = 0; ; redirects++) {
    if (signal.aborted) throw abortError();
    const hostHeaders = isHttpsUrlOf(url, host) ? headers : undefined;
    response = await get(url, signal, hostHeaders === undefined && range === undefined ? undefined : { ...hostHeaders, ...range });
    const location = header(response.headers, 'location');
    if (response.statusCode < 300 || response.statusCode >= 400 || !location) break;
    discard(response);
    let next: string;
    try {
      next = new URL(location, url).href;
    } catch {
      throw final(new Error(`The download of ${options.url} was redirected to "${location}", which is not a URL.`));
    }
    if (maxRedirects === 0) throw final(new Error(`The download of ${options.url} was redirected to ${next}; it takes no redirect.`));
    if (redirects >= maxRedirects) throw final(new Error(`Too many redirects for ${options.url}.`));
    // Docker's link of the latest version points to a versioned file of the same host: a redirect stays there, unless
    // `anyHttpsRedirect` lets the SHA-256 alone check the file.
    if (options.anyHttpsRedirect === true ? !isHttpsUrl(next) : !isHttpsUrlOf(next, host)) {
      throw final(new Error(`The download of ${options.url} was redirected to ${next}, which is not HTTPS${options.anyHttpsRedirect === true ? '' : ` on ${host}`}.`));
    }
    url = next;
  }
  const status = response.statusCode;
  const length = Number.parseInt(header(response.headers, 'content-length') ?? '', 10);
  const contentLength = Number.isFinite(length) && length >= 0 ? length : undefined;
  let total: number | undefined;
  if (from > 0 && status === 206) {
    const contentRange = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(header(response.headers, 'content-range') ?? '');
    const start = contentRange === null ? Number.NaN : Number(contentRange[1]);
    if (contentRange === null || start !== from || Number(contentRange[2]) < start) {
      discard(response);
      throw final(new Error(`The download of ${url} answered a continuation at byte ${from} with the range "${header(response.headers, 'content-range') ?? ''}".`));
    }
    total = contentRange[3] === '*' ? received.total : Number(contentRange[3]);
  } else if (from > 0 && status === 416) {
    // The file has no byte at `from`: the earlier try received all of it, and its size was not known.
    const whole = /^bytes \*\/(\d+)$/.exec(header(response.headers, 'content-range') ?? '');
    discard(response);
    if (whole !== null && Number(whole[1]) === from) {
      received.total = from;
      return;
    }
    throw final(new Error(`The download of ${url} failed with HTTP status 416 for a continuation at byte ${from}.`));
  } else if (status === 200) {
    total = contentLength;
    if (from > 0) {
      // The server ignores the Range header and sends the whole file.
      options.resume?.onNotice?.(`The download of ${options.url} starts again at the first byte: the server does not continue it at byte ${from}.`);
      await handle.truncate(0);
      received.bytes = 0;
      received.hash = crypto.createHash('sha256');
    }
  } else {
    discard(response);
    const error = new Error(`The download of ${url} failed with HTTP status ${status}.`);
    // A server error, or too many requests, may pass by the next try.
    throw status === 408 || status === 429 || status >= 500 ? error : final(error);
  }
  if (expected?.size !== undefined && total !== undefined && total !== expected.size) {
    discard(response);
    throw final(new Error(`The download of ${url} has ${total} bytes, not the ${expected.size} bytes of its pin.`));
  }
  if (maxBytes !== undefined && total !== undefined && total > maxBytes) {
    discard(response);
    throw final(new Error(`The download of ${url} has ${total} bytes, more than the ${maxBytes} bytes that it may have.`));
  }
  if (total !== undefined) received.total = total;
  // Counts, limits and hashes each piece once it is in the file, so that a new try continues exactly behind it.
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (maxBytes !== undefined && received.bytes + chunk.length > maxBytes) {
        callback(final(new Error(`The download of ${url} has more than the ${maxBytes} bytes that it may have.`)));
        return;
      }
      const writing = writeAll(handle, chunk, received.bytes).then(() => {
        received.hash.update(chunk);
        received.bytes += chunk.length;
        onBytes();
        options.onProgress?.(received.bytes, received.total);
      });
      received.writing = writing;
      writing.then(
        () => callback(),
        (error: unknown) => callback(final(error instanceof Error ? error : new Error(String(error)))),
      );
    },
  });
  try {
    await pipeline(response.body, sink, { signal });
  } finally {
    // A write that was under way when the pipeline failed ends before the next try continues behind it.
    await received.writing?.catch(() => undefined);
  }
  if (received.total !== undefined && received.bytes !== received.total) {
    throw new Error(`The download of ${url} ended after ${received.bytes} of ${received.total} bytes.`);
  }
}

/** Writes all of `chunk` to `handle` at `position`. */
async function writeAll(handle: fs.promises.FileHandle, chunk: Buffer, position: number): Promise<void> {
  for (let offset = 0; offset < chunk.length; ) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, position + offset);
    offset += bytesWritten;
  }
}
