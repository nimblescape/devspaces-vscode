// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The end of the tar archive of the input of an attach, which the Docker pipe of the extension passes on itself: the
// Docker CLI on Windows cannot end its input through a named pipe of Node.js.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { contextTar } from '../docker/contextTar';
import { TarEndFinder, type TarEndResult } from './tarEnd';

const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.promises.rm(folder, { recursive: true, force: true });
});

/** A context folder with `files`. */
async function contextFolder(files: Record<string, string | Buffer>): Promise<string> {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'devspaces-tar-end-'));
  folders.push(folder);
  for (const [name, content] of Object.entries(files)) await fs.promises.writeFile(path.join(folder, name), content);
  return folder;
}

/** Gives `bytes` to a new finder in chunks of `size` bytes; the results of all chunks, and the bytes until the end. */
function feed(bytes: Buffer, size: number): { results: TarEndResult[]; until: number; finder: TarEndFinder } {
  const finder = new TarEndFinder();
  const results: TarEndResult[] = [];
  let until = -1;
  for (let offset = 0; offset < bytes.length; offset += size) {
    const result = finder.push(bytes.subarray(offset, offset + size));
    results.push(result);
    if (result.kind === 'end' && until < 0) until = offset + result.at;
  }
  return { results, until, finder };
}

describe('TarEndFinder', () => {
  it('finds the end of the build context of the helper image (contextTar) in any chunks', async () => {
    const archive = await contextTar(await contextFolder({ Dockerfile: 'FROM debian:trixie-slim\nRUN true\n', 'start.sh': '#!/bin/sh\nexec "$@"\n' }));
    for (const size of [1, 7, 511, 512, 513, 1024, archive.length]) {
      const { results, until, finder } = feed(archive, size);
      expect(until, `chunks of ${size} bytes`).toBe(archive.length);
      expect(results.slice(0, -1).every((result) => result.kind === 'more')).toBe(true);
      expect(finder.bytes).toBe(archive.length);
    }
  });

  it('does not end in data that has empty blocks, and stops right after the two empty blocks of the end', async () => {
    const archive = await contextTar(await contextFolder({ Dockerfile: 'FROM scratch\n', zeros: Buffer.alloc(4096, 0) }));
    const after = Buffer.from('more bytes after the archive');
    const { until, finder } = feed(Buffer.concat([archive, after]), 100);
    expect(until).toBe(archive.length);
    expect(finder.bytes).toBe(archive.length);
    expect(finder.push(Buffer.from('later'))).toEqual({ kind: 'end', at: 0 });
  });

  it('finds the end of an archive of the tar program, before the padding of its last record', async () => {
    const folder = await contextFolder({ Dockerfile: 'FROM scratch\n', 'a.txt': 'x'.repeat(700) });
    // COPYFILE_DISABLE: the tar of macOS adds no entries for extended attributes.
    const archive = execFileSync('tar', ['-C', folder, '-cf', '-', 'Dockerfile', 'a.txt'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const { until } = feed(archive, 300);
    // At least a header and the data of each file, then the two empty blocks; tar pads the archive with empty blocks
    // to its records of 10240 bytes, after the end.
    expect(until).toBeGreaterThanOrEqual((1 + 1 + 1 + 2 + 2) * 512);
    expect(until % 512).toBe(0);
    expect(archive.length).toBeGreaterThan(until);
    expect(archive.subarray(until - 1024).every((byte) => byte === 0)).toBe(true);
    expect(archive.subarray(until - 1536, until - 1024).every((byte) => byte === 0)).toBe(false);
  });

  it.each([
    ['text', Buffer.from('{"Hello": "World"}\n'.repeat(40))],
    ['random bytes', Buffer.from(Array.from({ length: 1024 }, (_, index) => (index * 7919 + 13) % 251))],
  ])('finds that %s is no tar archive', (_name, bytes) => {
    const { results } = feed(bytes, 600);
    expect(results.at(-1)).toEqual({ kind: 'notTar' });
  });

  it('finds that a header with a wrong checksum, or one empty block before an entry, is no tar archive', async () => {
    const archive = await contextTar(await contextFolder({ Dockerfile: 'FROM scratch\n' }));
    const broken = Buffer.from(archive);
    broken[0] ^= 0x01;
    expect(new TarEndFinder().push(broken)).toEqual({ kind: 'notTar' });
    const gap = Buffer.concat([Buffer.alloc(512, 0), archive]);
    expect(new TarEndFinder().push(gap)).toEqual({ kind: 'notTar' });
    const finder = new TarEndFinder();
    finder.push(gap);
    expect(finder.push(archive)).toEqual({ kind: 'notTar' });
  });

  it('waits for more while the archive is not complete', async () => {
    const archive = await contextTar(await contextFolder({ Dockerfile: 'FROM scratch\n' }));
    // Without the second empty block of the end.
    expect(new TarEndFinder().push(archive.subarray(0, archive.length - 512))).toEqual({ kind: 'more' });
  });
});
