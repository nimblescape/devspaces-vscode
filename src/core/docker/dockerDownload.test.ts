// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAbortError } from '../ports';
import { downloadFile, type DownloadResponse, type HttpGet } from './dockerDownload';

const URL_DMG = 'https://desktop.docker.com/mac/main/arm64/Docker.dmg';
const HOST = 'desktop.docker.com';

let dir: string;
let target: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-download-'));
  target = path.join(dir, 'Docker.dmg');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function respond(statusCode: number, body: string | Readable = '', headers: Record<string, string> = {}): DownloadResponse {
  return { statusCode, headers, body: typeof body === 'string' ? Readable.from([Buffer.from(body)]) : body };
}

function fakeGet(responses: Record<string, () => DownloadResponse>): { get: HttpGet; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    get: async (url) => {
      urls.push(url);
      const next = responses[url];
      if (!next) throw new Error(`unexpected ${url}`);
      return next();
    },
  };
}

describe('downloadFile', () => {
  it('writes the file and reports the progress with the length', async () => {
    const { get, urls } = fakeGet({ [URL_DMG]: () => respond(200, 'installer', { 'content-length': '9' }) });
    const progress: Array<[number, number | undefined]> = [];
    await downloadFile({ host: HOST, url: URL_DMG, target, get, onProgress: (received, total) => progress.push([received, total]) });
    expect(fs.readFileSync(target, 'utf8')).toBe('installer');
    expect(urls).toEqual([URL_DMG]);
    expect(progress).toEqual([[9, 9]]);
    expect(fs.existsSync(`${target}.download`)).toBe(false);
  });

  it('never writes through a file or link that is at the place of the partial file', async () => {
    const victim = path.join(path.dirname(target), 'victim.txt');
    fs.writeFileSync(victim, 'ORIGINAL');
    fs.symlinkSync(victim, `${target}.download`);
    const { get } = fakeGet({ [URL_DMG]: () => respond(200, 'installer') });
    await downloadFile({ host: HOST, url: URL_DMG, target, get });
    expect(fs.readFileSync(victim, 'utf8')).toBe('ORIGINAL');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('installer');
  });

  it('follows HTTPS redirects', async () => {
    const mirror = 'https://desktop.docker.com/mac/main/arm64/123456/Docker.dmg';
    const { get, urls } = fakeGet({
      [URL_DMG]: () => respond(302, '', { location: '/mac/main/arm64/123456/Docker.dmg' }),
      [mirror]: () => respond(200, 'dmg'),
    });
    await downloadFile({ host: HOST, url: URL_DMG, target, get });
    expect(urls).toEqual([URL_DMG, mirror]);
    expect(fs.readFileSync(target, 'utf8')).toBe('dmg');
  });

  it('refuses a redirect that leaves HTTPS', async () => {
    const { get } = fakeGet({ [URL_DMG]: () => respond(301, '', { location: 'http://desktop.docker.com/Docker.dmg' }) });
    await expect(downloadFile({ host: HOST, url: URL_DMG, target, get })).rejects.toThrow(/not HTTPS on desktop\.docker\.com/);
    expect(fs.existsSync(target)).toBe(false);
  });

  it.each([
    ['another domain', 'https://desktop.docker.com.evil.example/Docker.dmg', false],
    ['a look-alike domain', 'https://evildocker.com/Docker.dmg', false],
    // Only the download host itself: not even another host of Docker.
    ['another host of Docker', 'https://download.docker.com/Docker.dmg', false],
    ['the hub of Docker', 'https://hub.docker.com/Docker.dmg', false],
    ['a versioned file of the download host', 'https://desktop.docker.com/mac/main/arm64/1/Docker.dmg', true],
  ])('follows a redirect to %s only on desktop.docker.com', async (_name, location, allowed) => {
    const { get } = fakeGet({ [URL_DMG]: () => respond(302, '', { location }), [location]: () => respond(200, 'dmg') });
    const result = downloadFile({ host: HOST, url: URL_DMG, target, get });
    if (allowed) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow(/not HTTPS on desktop\.docker\.com/);
  });

  it('refuses a URL that is not HTTPS on desktop.docker.com, without a request', async () => {
    const { get, urls } = fakeGet({});
    for (const url of ['http://desktop.docker.com/mac/main/arm64/Docker.dmg', 'https://example.com/Docker.dmg']) {
      await expect(downloadFile({ host: HOST, url, target, get })).rejects.toThrow(/desktop\.docker\.com/);
    }
    expect(urls).toEqual([]);
  });

  it('stops after too many redirects', async () => {
    const { get } = fakeGet({ [URL_DMG]: () => respond(302, '', { location: URL_DMG }) });
    await expect(downloadFile({ host: HOST, url: URL_DMG, target, get })).rejects.toThrow(/Too many redirects/);
  });

  it('fails on an HTTP error and keeps an existing file', async () => {
    fs.writeFileSync(target, 'old');
    const { get } = fakeGet({ [URL_DMG]: () => respond(404, 'not found') });
    await expect(downloadFile({ host: HOST, url: URL_DMG, target, get })).rejects.toThrow(/HTTP status 404/);
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
  });

  it('fails on a short download and removes the partial file', async () => {
    const { get } = fakeGet({ [URL_DMG]: () => respond(200, 'inst', { 'content-length': '9' }) });
    await expect(downloadFile({ host: HOST, url: URL_DMG, target, get })).rejects.toThrow(/4 of 9 bytes/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is cancelled with the signal and removes the partial file', async () => {
    const body = new PassThrough();
    const { get } = fakeGet({ [URL_DMG]: () => respond(200, body) });
    const controller = new AbortController();
    const done = downloadFile({
      host: HOST,
      url: URL_DMG,
      target,
      get,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    });
    body.write(Buffer.from('part'));
    const error = await done.catch((e: unknown) => e);
    expect(isAbortError(error)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('does not start when the signal has aborted', async () => {
    const { get, urls } = fakeGet({ [URL_DMG]: () => respond(200, 'x') });
    const controller = new AbortController();
    controller.abort();
    const error = await downloadFile({ host: HOST, url: URL_DMG, target, get, signal: controller.signal }).catch((e: unknown) => e);
    expect(isAbortError(error)).toBe(true);
    expect(urls).toEqual([]);
  });
});

describe('downloadFile with another host and a pinned file', () => {
  const URL_CLI = 'https://download.docker.com/mac/static/stable/aarch64/docker-1.2.3.tgz';
  const body = 'archive';
  const sha256 = '0b80c1d2de1ad1dd0b5b0d1ccd6cbfd1d8e6a6e9a41e1fde21f1ef01ee4b4d5c';
  const realSha256 = crypto.createHash('sha256').update(body).digest('hex');

  it('takes the file of that host when it has the pinned size and SHA-256', async () => {
    const { get } = fakeGet({ [URL_CLI]: () => respond(200, body, { 'content-length': '7' }) });
    await downloadFile({ url: URL_CLI, target, get, host: 'download.docker.com', expected: { size: 7, sha256: realSha256 } });
    expect(fs.readFileSync(target, 'utf8')).toBe(body);
  });

  it('keeps nothing of a file with another SHA-256 or size', async () => {
    const { get } = fakeGet({ [URL_CLI]: () => respond(200, body) });
    await expect(downloadFile({ url: URL_CLI, target, get, host: 'download.docker.com', expected: { size: 7, sha256 } })).rejects.toThrow('is not the file of its pin');
    const sized = fakeGet({ [URL_CLI]: () => respond(200, body, { 'content-length': '7' }) });
    await expect(downloadFile({ url: URL_CLI, target, get: sized.get, host: 'download.docker.com', expected: { size: 8, sha256: realSha256 } })).rejects.toThrow('not the 8 bytes of its pin');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refuses another host, also as the target of a redirect, and the default host for another host', async () => {
    await expect(downloadFile({ url: URL_DMG, target, host: 'download.docker.com', get: fakeGet({}).get })).rejects.toThrow('Downloads come only from https://download.docker.com');
    await expect(downloadFile({ host: HOST, url: URL_CLI, target, get: fakeGet({}).get })).rejects.toThrow('Downloads come only from https://desktop.docker.com');
    const { get } = fakeGet({ [URL_CLI]: () => respond(302, '', { location: 'https://download.docker.com.example/x.tgz' }) });
    await expect(downloadFile({ url: URL_CLI, target, get, host: 'download.docker.com' })).rejects.toThrow('which is not HTTPS on download.docker.com');
    await expect(downloadFile({ url: 'https://download.docker.com:8443/x.tgz', target, host: 'download.docker.com', get: fakeGet({}).get })).rejects.toThrow('Downloads come only');
  });

  it('refuses every redirect with maxRedirects 0, also one on the same host', async () => {
    const { get, urls } = fakeGet({ [URL_CLI]: () => respond(302, '', { location: '/mac/static/stable/aarch64/docker-9.9.9.tgz' }) });
    await expect(downloadFile({ url: URL_CLI, target, get, host: 'download.docker.com', maxRedirects: 0 })).rejects.toThrow(
      `The download of ${URL_CLI} was redirected to https://download.docker.com/mac/static/stable/aarch64/docker-9.9.9.tgz; it takes no redirect.`,
    );
    expect(urls).toEqual([URL_CLI]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('downloadFile with a SHA-256 and redirects to any HTTPS host', () => {
  const URL_WSL = 'https://salsa.debian.org/debian/WSL/-/jobs/1/artifacts/raw/Debian_WSL_AMD64_v1.0.0.0.wsl';
  const STORAGE = 'https://storage.example.org/artifacts/1/Debian.wsl';
  const body = 'distribution';
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');

  it('follows a redirect to another HTTPS host and keeps the file of that SHA-256, without a known size', async () => {
    const { get, urls } = fakeGet({
      [URL_WSL]: () => respond(302, '', { location: STORAGE }),
      [STORAGE]: () => respond(200, body),
    });
    await downloadFile({ url: URL_WSL, target, get, host: 'salsa.debian.org', expected: { sha256: sha256.toUpperCase() }, anyHttpsRedirect: true });
    expect(urls).toEqual([URL_WSL, STORAGE]);
    expect(fs.readFileSync(target, 'utf8')).toBe(body);
  });

  it('stops a body with more bytes than its limit, also by its Content-Length, and keeps nothing', async () => {
    const endless = () => Readable.from((function* () { for (;;) yield Buffer.alloc(1024); })());
    const { get } = fakeGet({ [URL_WSL]: () => respond(302, '', { location: STORAGE }), [STORAGE]: () => respond(200, endless()) });
    await expect(downloadFile({ url: URL_WSL, target, get, host: 'salsa.debian.org', expected: { sha256 }, anyHttpsRedirect: true, maxBytes: 10_000 })).rejects.toThrow(
      `The download of ${STORAGE} has more than the 10000 bytes that it may have.`,
    );
    expect(fs.readdirSync(dir)).toEqual([]);
    const large = fakeGet({ [URL_WSL]: () => respond(200, body, { 'content-length': '20000' }) });
    await expect(downloadFile({ url: URL_WSL, target, get: large.get, host: 'salsa.debian.org', expected: { sha256 }, anyHttpsRedirect: true, maxBytes: 10_000 })).rejects.toThrow(
      `The download of ${URL_WSL} has 20000 bytes, more than the 10000 bytes that it may have.`,
    );
    await downloadFile({ url: URL_WSL, target, get: fakeGet({ [URL_WSL]: () => respond(200, body) }).get, host: 'salsa.debian.org', expected: { sha256 }, anyHttpsRedirect: true, maxBytes: body.length });
    expect(fs.readFileSync(target, 'utf8')).toBe(body);
  });

  it('keeps nothing of a file with another SHA-256 and names no size', async () => {
    const { get } = fakeGet({ [URL_WSL]: () => respond(302, '', { location: STORAGE }), [STORAGE]: () => respond(200, 'other') });
    await expect(downloadFile({ url: URL_WSL, target, get, host: 'salsa.debian.org', expected: { sha256 }, anyHttpsRedirect: true })).rejects.toThrow(
      `is not the file of its pin: 5 bytes with the SHA-256 ${crypto.createHash('sha256').update('other').digest('hex')}, expected ${sha256}.`,
    );
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refuses a redirect that leaves HTTPS or names a port, and the first URL of another host', async () => {
    for (const location of ['http://storage.example.org/Debian.wsl', 'https://storage.example.org:8443/Debian.wsl']) {
      const { get } = fakeGet({ [URL_WSL]: () => respond(302, '', { location }) });
      await expect(downloadFile({ url: URL_WSL, target, get, host: 'salsa.debian.org', expected: { sha256 }, anyHttpsRedirect: true })).rejects.toThrow(
        `was redirected to ${location}, which is not HTTPS.`,
      );
    }
    await expect(downloadFile({ url: STORAGE, target, get: fakeGet({}).get, host: 'salsa.debian.org', expected: { sha256 }, anyHttpsRedirect: true })).rejects.toThrow(
      'Downloads come only from https://salsa.debian.org',
    );
  });

  it('refuses redirects to any host without a SHA-256, before a request', async () => {
    const { get, urls } = fakeGet({});
    await expect(downloadFile({ url: URL_WSL, target, get, host: 'salsa.debian.org', anyHttpsRedirect: true })).rejects.toThrow('needs a SHA-256');
    expect(urls).toEqual([]);
  });
});

describe('downloadFile with resume after a cut', () => {
  const URL_BLOB = 'https://ghcr.io/v2/nimblescape/devspaces-vm/blobs/sha256:1';
  const STORAGE = 'https://pkg-containers.githubusercontent.com/ghcr1/blobs/sha256:1?se=1';
  const FILE = Buffer.from('0123456789');
  const sha256 = crypto.createHash('sha256').update(FILE).digest('hex');

  interface Request {
    url: string;
    headers?: Record<string, string>;
  }

  /** A body that sends `data` and then fails like a connection that closed before the end of the body. */
  function cutBody(data: Buffer): Readable {
    let sent = false;
    return new Readable({
      read() {
        if (sent) {
          this.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
          return;
        }
        sent = true;
        this.push(data);
      },
    });
  }

  /** ghcr.io redirects each request to the storage; `storage` answers the n-th request of the storage (from 0). */
  function server(storage: (n: number, headers: Record<string, string> | undefined) => DownloadResponse | Error): { get: HttpGet; requests: Request[] } {
    const requests: Request[] = [];
    let n = 0;
    return {
      requests,
      get: async (url, _signal, headers) => {
        requests.push(headers === undefined ? { url } : { url, headers });
        if (url === URL_BLOB) return respond(307, '', { location: STORAGE });
        const answer = storage(n++, headers);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
  }

  function partial(from: number): DownloadResponse {
    return respond(206, FILE.subarray(from).toString(), { 'content-length': String(FILE.length - from), 'content-range': `bytes ${from}-${FILE.length - 1}/${FILE.length}` });
  }

  const base = { url: URL_BLOB, host: 'ghcr.io', expected: { sha256, size: FILE.length }, anyHttpsRedirect: true, maxBytes: FILE.length };

  it('continues a cut download at the received byte, with a Range request to every host and new headers for the host', async () => {
    const { get, requests } = server((n) => (n === 0 ? respond(200, cutBody(FILE.subarray(0, 4)), { 'content-length': '10' }) : partial(4)));
    const notices: string[] = [];
    const progress: number[] = [];
    let tokens = 0;
    await downloadFile({
      ...base,
      target,
      get,
      headers: { Authorization: 'Bearer first' },
      onProgress: (received) => progress.push(received),
      resume: { waitMs: 1, headers: async () => ({ Authorization: `Bearer renewed-${++tokens}` }), onNotice: (message) => notices.push(message) },
    });
    expect(fs.readFileSync(target)).toEqual(FILE);
    expect(fs.readdirSync(dir)).toEqual(['Docker.dmg']);
    expect(requests).toEqual([
      { url: URL_BLOB, headers: { Authorization: 'Bearer first' } },
      { url: STORAGE },
      { url: URL_BLOB, headers: { Authorization: 'Bearer renewed-1', Range: 'bytes=4-' } },
      { url: STORAGE, headers: { Range: 'bytes=4-' } },
    ]);
    expect(progress).toEqual([4, 10]);
    expect(notices).toEqual([
      `The download of ${URL_BLOB} was cut after 4 of 10 bytes: the connection closed before the end of the file (aborted). Try 2 continues at byte 4 in 0 seconds.`,
    ]);
  });

  it('continues after a try without bytes for the stall time, and after HTTP status 503', async () => {
    const { get } = server((n) => {
      if (n === 0) {
        const body = new PassThrough();
        body.write(FILE.subarray(0, 3));
        return respond(200, body, { 'content-length': '10' });
      }
      return n === 1 ? respond(503, 'busy') : partial(3);
    });
    const notices: string[] = [];
    await downloadFile({ ...base, target, get, stalledAfterMs: 50, resume: { waitMs: 1, onNotice: (message) => notices.push(message) } });
    expect(fs.readFileSync(target)).toEqual(FILE);
    expect(notices).toEqual([
      `The download of ${URL_BLOB} was cut after 3 of 10 bytes: The download of ${URL_BLOB} received no bytes for 0 seconds. Try 2 continues at byte 3 in 0 seconds.`,
      `The download of ${URL_BLOB} was cut after 3 of 10 bytes: The download of ${STORAGE} failed with HTTP status 503. Try 3 continues at byte 3 in 0 seconds.`,
    ]);
  });

  it('continues a body without Content-Length that ends before the pinned size', async () => {
    const { get, requests } = server((n) => (n === 0 ? respond(200, FILE.subarray(0, 7).toString()) : partial(7)));
    await downloadFile({ ...base, target, get, resume: { waitMs: 1 } });
    expect(fs.readFileSync(target)).toEqual(FILE);
    expect(requests.at(-1)).toEqual({ url: STORAGE, headers: { Range: 'bytes=7-' } });
  });

  it('starts again at the first byte when the server answers a Range request with the whole file', async () => {
    const { get } = server((n) => (n === 0 ? respond(200, cutBody(FILE.subarray(0, 6)), { 'content-length': '10' }) : respond(200, FILE.toString(), { 'content-length': '10' })));
    const notices: string[] = [];
    await downloadFile({ ...base, target, get, resume: { waitMs: 1, onNotice: (message) => notices.push(message) } });
    expect(fs.readFileSync(target)).toEqual(FILE);
    expect(notices[1]).toBe(`The download of ${URL_BLOB} starts again at the first byte: the server does not continue it at byte 6.`);
  });

  it('fails after 5 tries in a row without a new byte, names the bytes received, and keeps nothing', async () => {
    const reset = (): Error => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const { get, requests } = server((n) => (n === 0 ? respond(200, cutBody(FILE.subarray(0, 4)), { 'content-length': '10' }) : reset()));
    await expect(downloadFile({ ...base, target, get, resume: { waitMs: 1 } })).rejects.toThrow(
      `The download of ${URL_BLOB} stopped after 6 tries with 4 of 10 bytes, the last 5 tries without a new byte: read ECONNRESET`,
    );
    expect(requests.filter((request) => request.url === STORAGE)).toHaveLength(6);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('ends at once on an answer that a new try cannot change: an HTTP error, or another range', async () => {
    for (const answer of [respond(404, 'gone'), respond(206, 'x', { 'content-range': 'bytes 0-9/10' })]) {
      const { get, requests } = server((n) => (n === 0 ? respond(200, cutBody(FILE.subarray(0, 4)), { 'content-length': '10' }) : answer));
      await expect(downloadFile({ ...base, target, get, resume: { waitMs: 1 } })).rejects.toThrow(/HTTP status 404|answered a continuation at byte 4 with the range "bytes 0-9\/10"/);
      expect(requests.filter((request) => request.url === STORAGE)).toHaveLength(2);
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });

  it('takes the bytes received as the whole file when the server has no byte behind them (HTTP status 416), without a known size', async () => {
    const { get } = server((n) => (n === 0 ? respond(200, cutBody(FILE)) : respond(416, '', { 'content-range': `bytes */${FILE.length}` })));
    await downloadFile({ ...base, target, get, expected: { sha256 }, resume: { waitMs: 1 } });
    expect(fs.readFileSync(target)).toEqual(FILE);
    const other = server((n) => (n === 0 ? respond(200, cutBody(FILE.subarray(0, 4))) : respond(416, '', { 'content-range': 'bytes */99' })));
    await expect(downloadFile({ ...base, target, get: other.get, expected: { sha256 }, resume: { waitMs: 1 } })).rejects.toThrow(
      `The download of ${STORAGE} failed with HTTP status 416 for a continuation at byte 4.`,
    );
  });

  it('checks the whole file at the end, also when the continuation is of another file', async () => {
    const { get } = server((n) =>
      n === 0 ? respond(200, cutBody(FILE.subarray(0, 4)), { 'content-length': '10' }) : respond(206, 'XXXXXX', { 'content-range': 'bytes 4-9/10', 'content-length': '6' }),
    );
    await expect(downloadFile({ ...base, target, get, resume: { waitMs: 1 } })).rejects.toThrow('is not the file of its pin: 10 bytes with the SHA-256');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is cancelled during the wait before a new try, and keeps nothing', async () => {
    const { get, requests } = server(() => respond(200, cutBody(FILE.subarray(0, 4)), { 'content-length': '10' }));
    const controller = new AbortController();
    const done = downloadFile({ ...base, target, get, signal: controller.signal, resume: { waitMs: 60_000, onNotice: () => controller.abort() } });
    const error = await done.catch((e: unknown) => e);
    expect(isAbortError(error)).toBe(true);
    expect(requests.filter((request) => request.url === STORAGE)).toHaveLength(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('fails at the first cut without resume', async () => {
    const { get } = server(() => respond(200, cutBody(FILE.subarray(0, 4)), { 'content-length': '10' }));
    await expect(downloadFile({ ...base, target, get })).rejects.toThrow('aborted');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
