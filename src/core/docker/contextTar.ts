// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The build context of an image as a tar archive, for a build that reads the context from its standard input (`-`):
// the build of the helper image in a container of the build image on the engine (BootstrapDocker.buildImage,
// buildxImage.ts), whose buildx gets the context through `docker run -i`. Only the files at the top of the folder (the folder
// of the helper image has only its Dockerfile), each with the mode 0755 and the time 0, so that the same files give
// the same archive. The mode is the one that the Docker CLI on Windows gives every file of a context that it sends to an
// engine on Linux (Windows has no such mode), so the image is the same as from that Docker CLI. The archive ends with
// its two empty blocks and nothing after them: the Docker pipe of the extension ends the input there (tarEnd.ts),
// because the Docker CLI on Windows cannot end it through the pipe. No `vscode`.
import * as fs from 'fs';
import * as path from 'path';

/**
 * The size of a header block, and of the blocks that the data is padded to: TAR_BLOCK_BYTES of tarFile.ts, not imported,
 * so that the bundle of the extension does not hold that reader of the worker.
 */
const BLOCK = 512;
/** The longest name of a file in the header of the archive (ustar, without the prefix field). */
const MAX_NAME_BYTES = 100;
/** The largest context: the folder of the helper image has a few kilobytes. */
const MAX_CONTEXT_BYTES = 1024 * 1024;

/** The ustar header of the file `name` (ASCII) with `size` bytes. */
function header(name: string, size: number): Buffer {
  const block = Buffer.alloc(BLOCK, 0);
  const field = (offset: number, length: number, value: string): void => {
    block.write(value, offset, length, 'ascii');
  };
  /** A number in octal with its NUL, in a field of `length` bytes. */
  const octal = (offset: number, length: number, value: number): void => field(offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
  field(0, MAX_NAME_BYTES, name);
  octal(100, 8, 0o755);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  // The checksum is counted with its own field as spaces.
  field(148, 8, '        ');
  field(156, 1, '0');
  field(257, 6, 'ustar\0');
  field(263, 2, '00');
  let sum = 0;
  for (const byte of block) sum += byte;
  field(148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

/**
 * The files at the top of `folder` as a tar archive (ustar), sorted by name; a link to a file is packed as that file.
 * Throws for anything else in the folder (a folder, or a link to one), which the archive does not hold, for a name that
 * is not ASCII or longer than 100 bytes, and for a context larger than 1 MiB (checked before the files are read).
 */
export async function contextTar(folder: string): Promise<Buffer> {
  const names = (await fs.promises.readdir(folder)).sort();
  const tooLarge = (): Error => new Error(`The build context ${folder} is larger than ${MAX_CONTEXT_BYTES} bytes.`);
  let total = 0;
  for (const name of names) {
    if (!/^[\x20-\x7e]+$/.test(name) || name.length > MAX_NAME_BYTES) throw new Error(`The build context has a file whose name a tar header cannot hold: ${name}`);
    const stat = await fs.promises.stat(path.join(folder, name));
    if (!stat.isFile()) throw new Error(`The build context ${folder} has ${name}, which is not a file: only the files at the top of the folder are packed.`);
    total += stat.size;
    if (total > MAX_CONTEXT_BYTES) throw tooLarge();
  }
  const parts: Buffer[] = [];
  total = 0;
  for (const name of names) {
    const content = await fs.promises.readFile(path.join(folder, name));
    // Again for the content, which can have grown since its size was read.
    total += content.length;
    if (total > MAX_CONTEXT_BYTES) throw tooLarge();
    parts.push(header(name, content.length), content, Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK, 0));
  }
  // The end of the archive: two empty blocks.
  parts.push(Buffer.alloc(2 * BLOCK, 0));
  return Buffer.concat(parts);
}
