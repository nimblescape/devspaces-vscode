// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The tries of the fetch of a VS Code server into the shared store: the answer of the update service and the download
// each run again after a broken connection (also in the body) or HTTP 429 or 5xx, at most SERVER_FETCH_TRIES times in
// all, with one line in the log for each new try. Another failure (HTTP 404, a SHA-256 that does not match) ends the
// fetch at once, and a cancel ends the wait between two tries. In CI, one "read ECONNRESET" of the download made the
// attach test of the shared store fail (the Dev Containers extension then installed the server itself).
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { HttpResponse, HttpStreamResponse } from '../http';
import { silentLogger, type Logger } from '../ports';
import { SERVER_FETCH_TRIES, ensureServer, isServerReady, serverFolder, serverVersionUrl, unpackServer, type VscodeStoreDeps } from './vscodeServerStore';

const SERVER = { commit: '0123456789abcdef0123456789abcdef01234567', quality: 'stable' as const };
const DOWNLOAD = 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/0123/vscode-server-linux-x64.tar.gz';
const API = serverVersionUrl(SERVER, 'linux-x64');

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A server archive with bin/code-server and node in one top folder. */
function archive(): Buffer {
  const dir = tempDir('devspaces-vscode-retries-archive-');
  const top = path.join(dir, 'vscode-server-linux-x64');
  fs.mkdirSync(path.join(top, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(top, 'bin', 'code-server'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(top, 'node'), 'ELF', { mode: 0o755 });
  const file = path.join(dir, 'server.tar.gz');
  const made = spawnSync('tar', ['-czf', file, '-C', dir, 'vscode-server-linux-x64']);
  if (made.status !== 0) throw new Error(`tar: ${made.stderr.toString()}`);
  return fs.readFileSync(file);
}

const BODY = archive();
const SHA256 = createHash('sha256').update(BODY).digest('hex');

const reset = (): Error => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
const ok = (): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify({ url: DOWNLOAD, sha256hash: SHA256 }) });
const archiveAnswer = (): HttpStreamResponse => ({ status: 200, headers: { 'content-length': String(BODY.length) }, body: Readable.from([BODY]) });
const status = (code: number): HttpStreamResponse => ({ status: code, headers: {}, body: Readable.from([]) });

/**
 * A fetch whose transport takes the answers of the update service (`api`) and of the download (`download`) in turn,
 * each an answer or an error to throw; after the list, the good answer. Records each URL.
 */
function harness(
  api: Array<HttpResponse | Error>,
  download: Array<HttpStreamResponse | Error | (() => HttpStreamResponse)>,
  retryWaitsMs: readonly number[] = [0, 0],
) {
  const root = tempDir('devspaces-vscode-retries-');
  const log: string[] = [];
  const urls: string[] = [];
  const logger: Logger = { ...silentLogger, info: (message) => log.push(`info ${message}`), warn: (message) => log.push(`warn ${message}`) };
  const deps: VscodeStoreDeps = {
    root,
    transport: {
      request: async (request) => {
        urls.push(request.url);
        const answer = api.shift() ?? ok();
        if (answer instanceof Error) throw answer;
        return answer;
      },
      stream: async (url) => {
        urls.push(url);
        const answer = download.shift() ?? archiveAnswer;
        if (answer instanceof Error) throw answer;
        return typeof answer === 'function' ? answer() : answer;
      },
    },
    architecture: async () => 'x86_64',
    lock: async () => () => {},
    unpack: (file, folder, signal) => unpackServer(file, folder, signal),
    logger,
    retryWaitsMs,
  };
  return { deps, root, log, urls, folder: serverFolder(root, SERVER, 'linux-x64') };
}

const never = (): AbortSignal => new AbortController().signal;
const tries = (log: string[]) => log.filter((line) => line.includes(' failed (') && line.includes(' try '));
const tmpEntries = (root: string): string[] => (fs.existsSync(path.join(root, 'tmp')) ? fs.readdirSync(path.join(root, 'tmp')) : []);

describe('the tries of the fetch of a VS Code server', () => {
  it('tries the update service again after a broken connection and HTTP 503, and the download after HTTP 429', async () => {
    const h = harness([reset(), { status: 503, headers: {}, body: '' }], [status(429)]);
    expect(await ensureServer(h.deps, SERVER, 'linux-x64', never())).toBe(true);
    expect(await isServerReady(h.folder, 'stable')).toBe(true);
    expect(h.urls).toEqual([API, API, API, DOWNLOAD, DOWNLOAD]);
    expect(tries(h.log)).toEqual([
      'info The request of the update service failed (read ECONNRESET); try 2 of 3 in 0 s.',
      'info The request of the update service failed (the update service answered HTTP 503); try 3 of 3 in 0 s.',
      'info The download of the VS Code server failed (the download answered HTTP 429); try 2 of 3 in 0 s.',
    ]);
    expect(tmpEntries(h.root)).toEqual([]);
  });

  it('also tries again after a name that cannot be resolved, and after an error that wraps a network error', async () => {
    const wrapped = Object.assign(new Error('the request failed'), { cause: reset() });
    const h = harness([Object.assign(new Error('getaddrinfo ENOTFOUND update.code.visualstudio.com'), { code: 'ENOTFOUND' })], [wrapped]);
    expect(await ensureServer(h.deps, SERVER, 'linux-x64', never())).toBe(true);
    expect(h.urls).toEqual([API, API, DOWNLOAD, DOWNLOAD]);
    expect(tries(h.log)).toHaveLength(2);
  });

  it('tries the download again after a connection reset in its body, with a new file', async () => {
    const broken = (): HttpStreamResponse => ({
      status: 200,
      headers: { 'content-length': String(BODY.length) },
      body: Readable.from(
        (async function* () {
          yield BODY.subarray(0, 10);
          throw reset();
        })(),
      ),
    });
    const h = harness([], [broken]);
    expect(await ensureServer(h.deps, SERVER, 'linux-x64', never())).toBe(true);
    expect(h.urls).toEqual([API, DOWNLOAD, DOWNLOAD]);
    expect(tries(h.log)).toHaveLength(1);
    expect(tries(h.log)[0]).toMatch(/^info The download of the VS Code server failed \(read ECONNRESET after 0\.0 of 0\.0 MiB in \d+ s\); try 2 of 3 in 0 s\.$/);
  });

  it(`gives up after ${SERVER_FETCH_TRIES} tries with the last reason; the temporary files go`, async () => {
    const h = harness([], [status(502), reset(), status(500)]);
    expect(await ensureServer(h.deps, SERVER, 'linux-x64', never())).toBe(false);
    expect(h.urls).toEqual([API, DOWNLOAD, DOWNLOAD, DOWNLOAD]);
    expect(tries(h.log)).toHaveLength(2);
    expect(h.log.at(-1)).toContain('could not be fetched into the shared store (the download answered HTTP 500)');
    expect(tmpEntries(h.root)).toEqual([]);
  });

  it('never tries again after HTTP 404, an error that is no network error, or a SHA-256 that does not match', async () => {
    const notFound = harness([{ status: 404, headers: {}, body: '' }], []);
    expect(await ensureServer(notFound.deps, SERVER, 'linux-x64', never())).toBe(false);
    expect(notFound.urls).toEqual([API]);
    const tls = harness([], [Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })]);
    expect(await ensureServer(tls.deps, SERVER, 'linux-x64', never())).toBe(false);
    expect(tls.urls).toEqual([API, DOWNLOAD]);
    const other = harness([], [() => ({ status: 200, headers: {}, body: Readable.from([Buffer.from('not the archive')]) })]);
    expect(await ensureServer(other.deps, SERVER, 'linux-x64', never())).toBe(false);
    expect(other.urls).toEqual([API, DOWNLOAD]);
    for (const h of [notFound, tls, other]) expect(tries(h.log)).toEqual([]);
  });

  it('a cancel during the wait before the next try ends the fetch at once', async () => {
    const h = harness([reset()], [], [60_000]);
    const open = new AbortController();
    setTimeout(() => open.abort(), 50);
    const started = Date.now();
    expect(await ensureServer(h.deps, SERVER, 'linux-x64', open.signal)).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(h.urls).toEqual([API]);
    expect(h.log.at(-1)).toContain('(the open was cancelled)');
  });
});
