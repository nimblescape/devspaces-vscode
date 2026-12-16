// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The download of the image of the VM (vmImage.ts) from the real ghcr.io, cut after its first megabytes as a slow
// network gets it cut when the link to the storage in the redirect of ghcr.io runs out: the download takes a new token
// and a new link and continues at the byte received with a Range request, which the storage of GitHub answers with 206,
// and the whole file has the SHA-256 of the pin. It needs no Docker engine; it is here because CI reaches ghcr.io and its
// storage only in these jobs, and `npm test` makes no requests to the internet.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { afterAll, describe, expect, it } from 'vitest';
import { nodeHttpsGet, type HttpGet } from '../../src/core/docker/dockerDownload';
import { downloadVmImage, vmImageFile } from '../../src/core/vm/vmImage';

/** The bytes after which the first answer of the storage is cut. */
const CUT_AFTER = 8 * 1024 * 1024;

/** The pieces of `source` up to at least `limit` bytes; then it fails as a connection that closed before the end. */
async function* cutAfter(source: AsyncIterable<Buffer>, limit: number): AsyncGenerator<Buffer> {
  let passed = 0;
  for await (const chunk of source) {
    yield chunk;
    passed += chunk.length;
    if (passed >= limit) throw Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
  }
}

describe('the download of the image of the VM from ghcr.io after a cut', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-vm-resume-'));
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('continues at the byte received with a new link, and the file has the SHA-256 of the pin', async () => {
    const file = vmImageFile('wsl', 'x64');
    expect(file).toBeDefined();
    const storage: Array<{ range: string | undefined; status: number; contentRange: unknown }> = [];
    let cut = false;
    const get: HttpGet = async (url, signal, headers) => {
      const response = await nodeHttpsGet(url, signal, headers);
      if (new URL(url).host === 'ghcr.io') return response;
      storage.push({ range: headers?.Range, status: response.statusCode, contentRange: response.headers['content-range'] });
      if (cut) return response;
      cut = true;
      return { ...response, body: Readable.from(cutAfter(response.body as AsyncIterable<Buffer>, CUT_AFTER)) };
    };
    const notices: string[] = [];
    const target = path.join(folder, 'devspaces-vm.wsl');
    await downloadVmImage({ kind: 'wsl', arch: 'x64', target, get, resumeWaitMs: 10, onNotice: (message) => notices.push(message) });
    expect(fs.statSync(target).size).toBe(file?.size);
    expect(storage).toHaveLength(2);
    expect(storage[0]).toMatchObject({ range: undefined, status: 200 });
    const from = Number(/^bytes=(\d+)-$/.exec(storage[1].range ?? '')?.[1]);
    expect(from).toBeGreaterThan(0);
    expect(storage[1]).toMatchObject({ status: 206, contentRange: `bytes ${from}-${(file?.size ?? 0) - 1}/${file?.size}` });
    expect(notices).toEqual([expect.stringMatching(new RegExp(`was cut after ${from} of ${file?.size} bytes: the connection closed before the end of the file \\(aborted\\)\\. Try 2 continues at byte ${from} in `))]);
  });
});
