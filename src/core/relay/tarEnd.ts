// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The end of a tar archive in a stream of bytes, for the Docker pipe of the extension (dockerRequests.ts, docs/architecture.md
// "The Docker pipe"). The Docker CLI tells the engine the end of the input of `docker run -i` by a half-close of its
// connection (CloseWrite). On Windows its connection is a named pipe, and a named pipe of Node.js (byte mode) has no
// half-close, so the end never comes, and the build of the helper image in its container (buildxImage.ts, which gets the
// build context as a tar archive on its input, contextTar.ts) waits for it forever. So the pipe of the extension ends
// that input itself after the end of the archive: the finder reads the header of each entry (its checksum and its size),
// skips its data, and finds the end, two empty blocks. Input that is not a tar archive is found as such, and the pipe
// then leaves it as it is. No `vscode`.

/** The size of a header block, and of the blocks that the data of an entry is padded to. */
const BLOCK = 512;

/**
 * What the bytes so far are: `more` while the archive goes on, `end` at its end (`at`: the bytes of the last chunk up to
 * and with the two empty blocks of the end), `notTar` for bytes that are no tar archive.
 */
export type TarEndResult = { kind: 'more' } | { kind: 'end'; at: number } | { kind: 'notTar' };

/** Finds the end of one tar archive in the bytes that it gets one chunk after the other. */
export class TarEndFinder {
  /** The bytes of the block that is read now (a header, or an empty block). */
  private block: Buffer[] = [];
  private blockBytes = 0;
  /** The bytes of the data of the current entry (with its padding) that are still to skip. */
  private skip = 0;
  /** The empty blocks in a row. */
  private empty = 0;
  /** The result once it is `end` or `notTar`; a later chunk changes nothing. */
  private final: TarEndResult | undefined;
  /** All bytes so far, for the log. */
  private total = 0;

  /** The bytes of the archive up to its end, once the end came; else the bytes so far. */
  get bytes(): number {
    return this.total;
  }

  /** The next chunk of the stream. After `end` or `notTar`, the same kind again (`end` with `at` 0). */
  push(chunk: Buffer): TarEndResult {
    if (this.final !== undefined) return this.final.kind === 'end' ? { kind: 'end', at: 0 } : this.final;
    let offset = 0;
    while (offset < chunk.length) {
      if (this.skip > 0) {
        const take = Math.min(this.skip, chunk.length - offset);
        this.skip -= take;
        offset += take;
        continue;
      }
      const take = Math.min(BLOCK - this.blockBytes, chunk.length - offset);
      this.block.push(chunk.subarray(offset, offset + take));
      this.blockBytes += take;
      offset += take;
      if (this.blockBytes < BLOCK) break;
      const block = Buffer.concat(this.block, BLOCK);
      this.block = [];
      this.blockBytes = 0;
      if (block.every((byte) => byte === 0)) {
        this.empty += 1;
        if (this.empty < 2) continue;
        this.total += offset;
        this.final = { kind: 'end', at: offset };
        return this.final;
      }
      // One empty block alone, and then an entry: not the end of an archive as tar writes it.
      const size = this.empty === 0 ? entrySize(block) : undefined;
      if (size === undefined) {
        this.final = { kind: 'notTar' };
        return this.final;
      }
      this.skip = Math.ceil(size / BLOCK) * BLOCK;
    }
    this.total += chunk.length;
    return { kind: 'more' };
  }
}

/**
 * The size of the data of the entry of the header `block` (512 bytes), or undefined when the block is no header of a tar
 * archive: its checksum (the sum of its bytes, with the field of the checksum as spaces, unsigned or signed as old tar
 * programs wrote it) does not match, or a number cannot be read.
 */
function entrySize(block: Buffer): number | undefined {
  const checksum = octalField(block.subarray(148, 156));
  if (checksum === undefined) return undefined;
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : block[index];
    unsigned += byte;
    signed += byte > 0x7f ? byte - 0x100 : byte;
  }
  if (checksum !== unsigned && checksum !== signed) return undefined;
  return octalField(block.subarray(124, 136));
}

/**
 * A number of a tar header: octal digits, after spaces, ended by a NUL or spaces. Undefined for anything else, also for
 * the base-256 form of very large numbers, which no build context needs.
 */
function octalField(field: Buffer): number | undefined {
  const match = /^ *([0-7]{1,12})[ \0]*$/.exec(field.toString('latin1'));
  return match === null ? undefined : parseInt(match[1], 8);
}
