// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The replacement of the VM of Devspaces (R-VM-007) with a fake VM: the parsers of the answers of the script, the check,
// the save and the restore through the transport with their SHA-256, the order of the steps, and what stays after each
// kind of failure. The script itself runs in a real VM in the CI job "lima test" (test/lima/vmReplacement.test.ts).
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAbortError, silentLogger, type RunResult, type StartedByteProcess } from '../ports';
import {
  imageRelease,
  MAX_AUTOMATIC_TRIES,
  MOVE_BUSY_EXIT_CODE,
  MOVE_NOT_TARGET_EXIT_CODE,
  parseMoveResult,
  parseVmCheck,
  replacementKeepsFolder,
  VM_MOVE_SCRIPT,
  VM_MOVE_SCRIPT_PATH,
  VmReplacement,
  VmReplacementError,
  vmReplacementPaths,
  type ReplacementProgress,
  type ReplacementState,
  type VmPlatform,
  type VmReplacementDeps,
  type VmReplacementStep,
} from './vmReplacement';

const sha256 = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
const FINGERPRINT = 'f'.repeat(64);
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A fake VM with its Docker data, and the platform that manages it. */
class FakeVm implements VmPlatform {
  readonly name = 'the fake VM';
  present = true;
  release = 13;
  target = false;
  devspaces = 0;
  data = Buffer.from('the Docker data of the VM: images, containers, volumes '.repeat(1000));
  dockerRunning = true;
  calls: string[] = [];
  script: string | undefined;
  /** Changes the answer of `save`; `held`: the script wrote everything, but a process that it left holds its output open. */
  save: 'ok' | 'busy' | 'exit' | 'badDigest' | 'stall' | 'spawnError' | 'held' = 'ok';
  /** Changes the answer of `restore`; `lost`: it ends well in the VM, but the window gets no result. */
  restore: 'ok' | 'exit' | 'badFingerprint' | 'lost' = 'ok';
  /** The SHA-256 of the last restore that ended well (`restored` of `release`). */
  restored: string | undefined;
  /** Runs at the end of setUp (for example: another window takes the lock). */
  onSetUp: (() => void) | undefined;
  /** Runs before the answer of the check. */
  onCheck: (() => Promise<void>) | undefined;
  /** `stays`: the VM stays whole; `broken`: it stays half removed and does not answer; `gone`: it is gone. */
  failRemove: 'no' | 'stays' | 'broken' | 'gone' = 'no';
  /** The Monitor runs in the VM (`monitor=1` of the check); `save`: it starts before the save. */
  monitorRuns: false | 'check' | 'save' = false;
  /** `before`: no VM was created; `after`: the VM exists, but its Docker did not answer. */
  failSetUp: false | 'before' | 'after' = false;
  /** The script cannot be written into the new VM. */
  failTeeInNewVm = false;
  teeFails = false;
  /** The token of the last save in the VM (`source` of `release`). */
  source: string | undefined;
  /** Whether the Docker data holds a devspace or a named volume (`empty=0`). */
  holdsDevspaces = true;
  /** Lines "still working" before the archive of `save`, one every 30 ms. */
  saveBeats = 0;
  failDownload: 'no' | 'error' | 'abort' = 'no';
  newRelease = 14;
  /** Something that Devspaces did not set up has the name of the VM (on Windows: a distribution of the user). */
  foreign: 'no' | 'user' | 'unclear' = 'no';

  async exists(): Promise<boolean> {
    return this.present;
  }

  async occupied(): Promise<'no' | 'user' | 'unclear'> {
    return this.foreign;
  }

  async imageSize(): Promise<number | undefined> {
    return 1000;
  }

  /** The download of the pin in the folder of the replacement (`root` of the test). */
  async downloadFile(): Promise<string | undefined> {
    return path.join(vmReplacementPaths(root).folder, 'devspaces-vm-test.qcow2');
  }

  async run(command: readonly string[], options: { input?: string; timeoutMs: number }): Promise<RunResult> {
    const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
    if (!this.present || this.broken) return { exitCode: 1, stdout: '', stderr: 'no VM', timedOut: false };
    if (command[0] === 'tee') {
      if (this.teeFails) return { exitCode: 1, stdout: '', stderr: 'tee: /run/devspaces-move: read-only file system', timedOut: false };
      this.script = options.input;
      return ok(options.input);
    }
    expect(command.slice(0, 2)).toEqual(['sh', VM_MOVE_SCRIPT_PATH]);
    const [mode, argument] = command.slice(2);
    this.calls.push(mode === 'check' ? `check ${argument}` : mode);
    const line = `release=${this.release} target=${this.target ? 1 : 0} source=${this.source ?? '-'} restored=${this.restored ?? '-'} empty=${this.holdsDevspaces ? 0 : 1}`;
    switch (mode) {
      case 'check':
        await this.onCheck?.();
        if (Number(argument) <= this.release) return ok(`${line}\n`);
        if (this.devspaces > 0 || this.monitorRuns === 'check') return ok(`${line} devspaces=${this.devspaces} monitor=${this.monitorRuns === 'check' ? 1 : 0}\n`);
        return ok(`${line} devspaces=0 monitor=0 bytes=${this.data.length}\n`);
      case 'release':
        return ok(`${line}\n`);
      case 'mark':
        this.target = true;
        return ok();
      case 'start':
        this.source = undefined;
        this.dockerRunning = true;
        return ok();
      default:
        throw new Error(`unexpected mode ${mode}`);
    }
  }

  async startBytes(command: readonly string[]): Promise<StartedByteProcess> {
    expect(command.slice(0, 2)).toEqual(['sh', VM_MOVE_SCRIPT_PATH]);
    const [mode, ...args] = command.slice(2);
    this.calls.push(mode);
    if (mode === 'save') {
      expect(args[0]).toMatch(/^[0-9a-f]{32}$/);
      return this.saveProcess(args[0] ?? '');
    }
    if (mode === 'restore') return this.restoreProcess(args[0], args[1]);
    throw new Error(`unexpected mode ${mode}`);
  }

  async download(onProgress: (received: number, total: number | undefined) => void, signal?: AbortSignal): Promise<void> {
    this.calls.push('download');
    if (this.failDownload === 'error') throw new Error('ghcr.io answered 503');
    if (this.failDownload === 'abort') {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    expect(signal?.aborted).toBe(false);
    onProgress(500, 1000);
    onProgress(1000, 1000);
  }

  broken = false;

  async remove(): Promise<void> {
    this.calls.push('remove');
    if (this.failRemove === 'stays') throw new Error('limactl delete failed');
    if (this.failRemove === 'broken') {
      this.broken = true;
      throw new Error('limactl delete removed the disk and then failed');
    }
    this.present = false;
    if (this.failRemove === 'gone') throw new Error('the VM is gone, but limactl complained');
  }

  async setUp(): Promise<void> {
    this.calls.push('setUp');
    if (this.failSetUp === 'before') throw new Error('the setup failed');
    this.present = true;
    this.broken = false;
    this.release = this.newRelease;
    this.target = false;
    this.source = undefined;
    this.holdsDevspaces = false;
    this.teeFails = this.failTeeInNewVm;
    this.restored = undefined;
    this.data = Buffer.from('the empty Docker data of a new VM');
    this.onSetUp?.();
    if (this.failSetUp === 'after') throw new Error('Docker Engine in the new VM does not answer');
  }

  private saveProcess(token: string): StartedByteProcess {
    if (this.save === 'spawnError') return spawnFailure();
    const data = this.data;
    const chunks = this.save === 'stall' ? [] : [data.subarray(0, 1000), data.subarray(1000, 20_000), data.subarray(20_000)];
    const result =
      this.monitorRuns === 'save'
        ? { stderr: 'devspaces-move busy monitor\n', exitCode: MOVE_BUSY_EXIT_CODE }
        : this.save === 'busy'
        ? { stderr: 'devspaces-move busy\n', exitCode: MOVE_BUSY_EXIT_CODE }
        : this.save === 'exit'
          ? { stderr: 'tar: write error\ndevspaces-move failed\n', exitCode: 1 }
          : { stderr: `devspaces-move saved ${this.save === 'badDigest' ? '0'.repeat(64) : sha256(data)} ${FINGERPRINT} 3 2\n`, exitCode: 0 };
    if (this.save === 'ok' || this.save === 'badDigest' || this.save === 'held') {
      this.dockerRunning = false;
      // The trap of a failed save removes the token; a save that ended keeps it in the old VM.
      this.source = token;
    }
    const busy = this.save === 'busy' || this.monitorRuns === 'save';
    if (busy) this.source = undefined;
    return fakeProcess({ chunks: busy ? [] : chunks, ...result, hang: this.save === 'stall', beats: this.saveBeats, held: this.save === 'held' });
  }

  private restoreProcess(expected: string | undefined, fingerprint: string | undefined): StartedByteProcess {
    const received: Buffer[] = [];
    return fakeProcess({
      chunks: [],
      onInput: (chunk) => received.push(chunk),
      atEnd: () => {
        if (!this.target) return { stderr: 'devspaces-move notTarget\n', exitCode: MOVE_NOT_TARGET_EXIT_CODE };
        const data = Buffer.concat(received);
        if (this.restore === 'exit' || sha256(data) !== expected) return { stderr: 'tar: unexpected end\ndevspaces-move failed\n', exitCode: 1 };
        this.data = data;
        this.dockerRunning = true;
        this.holdsDevspaces = true;
        if (this.restore === 'badFingerprint') return { stderr: 'Docker lists other volumes\ndevspaces-move failed\n', exitCode: 1 };
        this.target = false;
        this.restored = expected;
        if (this.restore === 'lost') return { stderr: 'Connection to the VM closed.\n', exitCode: 255 };
        return { stderr: `devspaces-move restored ${expected} ${fingerprint} 3 2\n`, exitCode: 0 };
      },
    });
  }
}

/** A program that could not start: `exited` has the error, and its output never ends. */
function spawnFailure(): StartedByteProcess {
  return {
    write: () => true,
    onDrain: () => undefined,
    end: () => undefined,
    kill: () => undefined,
    onStdout: () => undefined,
    pauseStdout: () => undefined,
    resumeStdout: () => undefined,
    onStderr: () => undefined,
    exited: Promise.resolve({ exitCode: null, error: new Error('spawn ssh EACCES') }),
  };
}

/**
 * A program with byte streams: its standard output (`chunks`, paced by pauseStdout and resumeStdout) after the end of its
 * standard input, then its error output and its exit code (or what `atEnd` gives then); `hang`: it never writes.
 */
function fakeProcess(how: {
  chunks: Buffer[];
  stderr?: string;
  exitCode?: number;
  hang?: boolean;
  /** Lines "still working" on the error output before the standard output, one every 30 ms. */
  beats?: number;
  /** A process that the program left holds its output open: neither the output nor the program ends, and kill reaches nothing. */
  held?: boolean;
  onInput?: (chunk: Buffer) => void;
  atEnd?: () => { stderr: string; exitCode: number };
}): StartedByteProcess {
  let onStdout: ((chunk: Buffer) => void) | undefined;
  let onStdoutEnd: (() => void) | undefined;
  let onStderr: ((text: string) => void) | undefined;
  let paused = false;
  let resume: (() => void) | undefined;
  let ended = false;
  let finish!: (value: { exitCode: number | null }) => void;
  const exited = new Promise<{ exitCode: number | null; error?: Error }>((resolve) => {
    finish = resolve;
  });
  const run = async (): Promise<void> => {
    await tick();
    for (let beat = 0; beat < (how.beats ?? 0); beat++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      onStderr?.('still working\n');
    }
    for (const chunk of how.chunks) {
      while (paused) await new Promise<void>((resolve) => (resume = resolve));
      onStdout?.(chunk);
      await tick();
    }
    while (paused) await new Promise<void>((resolve) => (resume = resolve));
    const end = how.atEnd?.() ?? { stderr: how.stderr ?? '', exitCode: how.exitCode ?? 0 };
    onStderr?.(end.stderr);
    if (how.held === true) return;
    onStdoutEnd?.();
    finish({ exitCode: end.exitCode });
  };
  return {
    write: (chunk) => {
      how.onInput?.(Buffer.from(chunk));
      return true;
    },
    onDrain: () => undefined,
    end: () => {
      if (ended) return;
      ended = true;
      if (!how.hang) void run();
    },
    kill: () => {
      if (how.held === true) return;
      onStdoutEnd?.();
      finish({ exitCode: null });
    },
    onStdout: (listener, onEnd) => {
      onStdout = listener;
      onStdoutEnd = onEnd;
    },
    pauseStdout: () => {
      paused = true;
    },
    resumeStdout: () => {
      paused = false;
      resume?.();
    },
    onStderr: (listener) => {
      onStderr = listener;
    },
    exited,
  };
}

let root: string;
let vm: FakeVm;
let steps: VmReplacementStep['kind'][];
let removedConnections: number;

/** A progress that notes the kinds of steps (each kind once in a row). */
const progress: ReplacementProgress = (task) =>
  task((step) => {
    if (steps.at(-1) !== step.kind) steps.push(step.kind);
  }, new AbortController().signal);

function replacement(extra: Partial<VmReplacementDeps> = {}): VmReplacement {
  return new VmReplacement({
    platform: vm,
    root,
    logger: silentLogger,
    pinVersion: '14.20270601.0000',
    beforeRemove: () => {
      removedConnections += 1;
    },
    freeSpace: async () => 10 ** 12,
    ...extra,
  });
}

const readState = (): ReplacementState | undefined => {
  const file = vmReplacementPaths(root).state;
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as ReplacementState) : undefined;
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-replacement-'));
  vm = new FakeVm();
  steps = [];
  removedConnections = 0;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the answers of the script', () => {
  it('reads the release of Debian of an image version', () => {
    expect(imageRelease('13.20261204.0549')).toBe(13);
    expect(imageRelease('14.20270601.0000')).toBe(14);
    expect(imageRelease(null)).toBeUndefined();
    expect(imageRelease('trixie')).toBeUndefined();
  });

  it('reads the check, with and without the Docker part', () => {
    expect(parseVmCheck('release=13 target=0\n')).toEqual({ release: 13, target: false });
    expect(parseVmCheck(`release=13 target=0 source=${'ab'.repeat(16)} empty=1\n`)).toEqual({ release: 13, target: false, source: 'ab'.repeat(16), empty: true });
    expect(parseVmCheck('release=14 target=1 source=- empty=0\n')).toEqual({ release: 14, target: true, empty: false });
    expect(parseVmCheck('noise\nrelease=12 target=1 devspaces=2 bytes=12345\n')).toEqual({ release: 12, target: true, devspaces: 2, bytes: 12345 });
    expect(parseVmCheck('')).toBeUndefined();
    expect(parseVmCheck('release=x target=0')).toBeUndefined();
  });

  it('reads the result line of a save and a restore', () => {
    const digest = 'a'.repeat(64);
    expect(parseMoveResult(`tar: note\ndevspaces-move saved ${digest} ${FINGERPRINT} 3 2\n`)).toEqual({ kind: 'saved', digest, fingerprint: FINGERPRINT, volumes: 3, containers: 2 });
    expect(parseMoveResult('devspaces-move busy')).toEqual({ kind: 'busy', monitor: false });
    expect(parseMoveResult('still working\ndevspaces-move busy monitor\n')).toEqual({ kind: 'busy', monitor: true });
    expect(parseMoveResult('devspaces-move notTarget')).toEqual({ kind: 'notTarget' });
    expect(parseMoveResult('devspaces-move failed')).toEqual({ kind: 'failed' });
    expect(parseMoveResult(`devspaces-move saved ${digest} short 3 2`)).toBeUndefined();
    expect(parseMoveResult('nothing')).toBeUndefined();
  });

  it('the script knows every mode that Devspaces runs, and quotes no word that a transport would change', () => {
    for (const mode of ['check)', 'release)', 'save)', 'restore)', 'mark)', 'start)']) expect(VM_MOVE_SCRIPT).toContain(mode);
    expect(VM_MOVE_SCRIPT.startsWith('#!/bin/sh\n')).toBe(true);
    expect(VM_MOVE_SCRIPT).not.toContain('\r');
  });
});

describe('VmReplacement.run', () => {
  it('replaces an older VM: download, save, removal, setup, mark and restore, and keeps the data', async () => {
    const before = vm.data;
    const outcome = await replacement().run(progress);
    expect(outcome).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['check 14', 'download', 'save', 'release', 'remove', 'setUp', 'mark', 'restore']);
    expect(steps).toEqual(['download', 'save', 'remove', 'create', 'restore']);
    expect(vm.data.equals(before)).toBe(true);
    expect(vm.release).toBe(14);
    expect(vm.target).toBe(false);
    expect(removedConnections).toBe(1);
    expect(vm.script).toBe(VM_MOVE_SCRIPT);
    const paths = vmReplacementPaths(root);
    expect(fs.existsSync(paths.data)).toBe(false);
    expect(fs.existsSync(paths.state)).toBe(false);
    expect(fs.existsSync(paths.lock)).toBe(false);
    // The new release is noted, so the next window does not check the VM again.
    expect(await replacement().due()).toBe(false);
  });

  it('changes nothing when the VM has the release of the pin or a newer one, and notes it', async () => {
    vm.release = 14;
    const replacing = replacement();
    expect(await replacing.due()).toBe(true);
    expect(await replacing.run(progress)).toEqual({ kind: 'current', release: 14 });
    expect(vm.calls).toEqual(['check 14']);
    expect(steps).toEqual([]);
    expect(await replacing.due()).toBe(false);
  });

  it('changes nothing without an image or without a VM', async () => {
    expect(await replacement({ pinVersion: null }).run(progress)).toEqual({ kind: 'noImage' });
    vm.present = false;
    expect(await replacement().run(progress)).toEqual({ kind: 'notSetUp' });
    expect(vm.calls).toEqual([]);
  });

  it('waits while a devspace runs in the VM, and stays due', async () => {
    vm.devspaces = 1;
    const replacing = replacement();
    expect(await replacing.run(progress)).toEqual({ kind: 'devspacesRun', from: 13, to: 14 });
    expect(vm.calls).toEqual(['check 14']);
    expect(steps).toEqual([]);
    expect(await replacing.due()).toBe(true);
  });

  it('waits without the free space for the data, the image and 1 GiB', async () => {
    const outcome = await replacement({ freeSpace: async () => vm.data.length + 1000 }).run(progress);
    expect(outcome).toMatchObject({ kind: 'noSpace', from: 13, to: 14, needed: vm.data.length + 1000 + 2 ** 30 });
    expect(vm.calls).toEqual(['check 14']);
  });

  it('waits when a devspace started before the save, and removes the files of the save', async () => {
    vm.save = 'busy';
    expect(await replacement().run(progress)).toEqual({ kind: 'devspacesRun', from: 13, to: 14 });
    expect(vm.calls).toEqual(['check 14', 'download', 'save']);
    expect(fs.existsSync(vmReplacementPaths(root).data)).toBe(false);
    expect(readState()).toBeUndefined();
  });

  it.each([
    ['a failed tar', 'exit'],
    ['another SHA-256 in the VM', 'badDigest'],
  ] as const)('keeps the old VM after %s, starts its Docker again, and removes the files of the save', async (_name, save) => {
    vm.save = save;
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VmReplacementError);
    expect((error as VmReplacementError).saved).toBe(false);
    expect(vm.calls).toEqual(['check 14', 'download', 'save', 'start']);
    expect(vm.present).toBe(true);
    expect(vm.dockerRunning).toBe(true);
    expect(fs.existsSync(vmReplacementPaths(root).data)).toBe(false);
    expect(readState()).toBeUndefined();
  });

  it('stops a save that moves no byte, and keeps the old VM', async () => {
    vm.save = 'stall';
    const error = await replacement({ stalledAfterMs: 50 }).run(progress).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VmReplacementError);
    expect((error as VmReplacementError).saved).toBe(false);
    expect((error as Error).message).toContain('no byte came');
    expect(vm.present).toBe(true);
  });

  it('does not wait forever for the end of a program whose output a process that it left holds open', async () => {
    vm.save = 'held';
    const error = await replacement({ stalledAfterMs: 50 }).run(progress).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VmReplacementError);
    expect((error as VmReplacementError).saved).toBe(false);
    expect((error as Error).message).toContain('no byte came');
    expect(vm.calls.at(-1)).toBe('start');
    expect(vm.present).toBe(true);
    expect(fs.existsSync(vmReplacementPaths(root).data)).toBe(false);
  });

  it('keeps the old VM when the program of the save cannot start, and does not wait for its output', async () => {
    vm.save = 'spawnError';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: false });
    expect((error as Error).message).toContain('EACCES');
    expect(vm.present).toBe(true);
    expect(readState()).toBeUndefined();
  });

  it('does not stop a save that waits with lines "still working" (the lock of the package upgrade, Docker)', async () => {
    vm.saveBeats = 5;
    expect(await replacement({ stalledAfterMs: 80 }).run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
  });

  it('keeps the old VM when the download fails, and gives the abort of the window as an AbortError', async () => {
    vm.failDownload = 'error';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: false });
    vm.failDownload = 'abort';
    const aborted = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(isAbortError(aborted)).toBe(true);
    expect(vm.calls.filter((call) => call === 'save')).toEqual([]);
    expect(vm.present).toBe(true);
  });

  it('keeps the old VM when it cannot be removed, and starts its Docker again', async () => {
    vm.failRemove = 'stays';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: false });
    // The old VM still answers with the token of the save, so it is whole.
    expect(vm.calls).toEqual(['check 14', 'download', 'save', 'release', 'remove', 'release', 'start']);
    expect(vm.present).toBe(true);
    expect(fs.existsSync(vmReplacementPaths(root).data)).toBe(false);
    expect(readState()).toBeUndefined();
  });

  it('keeps the saved data when the removal broke the old VM halfway', async () => {
    const before = vm.data;
    vm.failRemove = 'broken';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: false });
    expect(vm.calls).not.toContain('start');
    expect(readState()).toMatchObject({ phase: 'saved', failures: 1, removing: true });
    expect(fs.readFileSync(vmReplacementPaths(root).data).equals(before)).toBe(true);
    // The next try removes the broken old VM, which does not answer any more, and goes on.
    vm.failRemove = 'no';
    vm.calls = [];
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['remove', 'setUp', 'mark', 'restore']);
    expect(vm.data.equals(before)).toBe(true);
  });

  it('waits for the Monitor, also when it starts before the save, and removes nothing of the old VM', async () => {
    vm.monitorRuns = 'check';
    expect(await replacement().run(progress)).toEqual({ kind: 'monitorRuns', from: 13, to: 14 });
    expect(vm.calls).toEqual(['check 14']);
    vm.monitorRuns = 'save';
    vm.calls = [];
    expect(await replacement().run(progress)).toEqual({ kind: 'monitorRuns', from: 13, to: 14 });
    expect(vm.calls).toEqual(['check 14', 'download', 'save']);
    expect(vm.present).toBe(true);
    expect(readState()).toBeUndefined();
  });

  it('needs no space again for a download of an earlier try, and removes the downloads of earlier pins', async () => {
    const folder = vmReplacementPaths(root).folder;
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'devspaces-vm-test.qcow2'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(folder, 'devspaces-vm-old.qcow2'), 'an earlier pin');
    fs.writeFileSync(path.join(folder, 'kept-2027-01-01T00-00-00-000Z.tar'), 'kept');
    // Just enough for the data and 1 GiB: the image is on the disk already.
    const outcome = await replacement({ freeSpace: async () => vm.data.length + 2 ** 30 }).run(progress);
    expect(outcome).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(fs.readdirSync(folder).sort()).toEqual(['kept-2027-01-01T00-00-00-000Z.tar', 'record.json']);
  });

  it('removes the download when the VM has the release of the pin already', async () => {
    const folder = vmReplacementPaths(root).folder;
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'devspaces-vm-test.qcow2'), 'downloaded');
    vm.release = 14;
    expect(await replacement().run(progress)).toEqual({ kind: 'current', release: 14 });
    expect(fs.readdirSync(folder)).toEqual(['record.json']);
  });

  it('ends a saved state whose data is gone, and checks the VM as usual', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, token: 'cd'.repeat(16), bytes: 5, sha256: '0'.repeat(64), fingerprint: FINGERPRINT }));
    const replacing = replacement();
    expect(await replacing.status()).toBe('none');
    expect(await replacing.pending()).toBeUndefined();
    expect(await replacing.run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls[0]).toBe('check 14');
  });

  it('runs a removal of the user under the lock, and refuses it while a replacement runs', async () => {
    const replacing = replacement();
    expect(await replacing.whileNoReplacement(async () => 'removed')).toEqual({ value: 'removed' });
    expect(fs.existsSync(vmReplacementPaths(root).lock)).toBe(false);
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.lock, { recursive: true });
    fs.writeFileSync(path.join(paths.lock, 'owner'), 'a replacement');
    let ran = false;
    expect(
      await replacing.whileNoReplacement(async () => {
        ran = true;
      }),
    ).toBeUndefined();
    expect(ran).toBe(false);
  });

  it('removes the mark of a run whose window ended when a removal of the user takes the lock', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.active, '');
    const replacing = replacement();
    expect(await replacing.whileNoReplacement(() => replacing.status())).toEqual({ value: 'none' });
    expect(fs.existsSync(paths.active)).toBe(false);
  });

  it('leaves the mark of the run to the window that took the lock, and leaves no folder without a VM', async () => {
    vm.onSetUp = () => fs.writeFileSync(path.join(vmReplacementPaths(root).lock, 'owner'), 'the token of another window');
    expect(await replacement().run(progress)).toEqual({ kind: 'busy' });
    expect(fs.existsSync(vmReplacementPaths(root).active)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root);
    vm = new FakeVm();
    vm.present = false;
    expect(await replacement().run(progress)).toEqual({ kind: 'notSetUp' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('counts a removal of the user under the lock as no replacement, and a run as one from its check on', async () => {
    const replacing = replacement();
    expect(await replacing.whileNoReplacement(() => replacing.status())).toEqual({ value: 'none' });
    let during: string | undefined;
    vm.onCheck = async () => {
      during = await replacing.status();
    };
    vm.release = 14;
    await replacing.run(progress);
    expect(during).toBe('running');
    expect(fs.existsSync(vmReplacementPaths(root).active)).toBe(false);
    expect(await replacing.status()).toBe('none');
  });

  it('keeps the data in a file when something that Devspaces did not set up has the name of the VM after the removal', async () => {
    const paths = vmReplacementPaths(root);
    vm.failSetUp = 'before';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    expect(vm.present).toBe(false);
    // As a distribution "devspaces" that the user registered meanwhile.
    vm.foreign = 'user';
    vm.failSetUp = false;
    vm.calls = [];
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    expect(vm.calls).toEqual([]);
    const kept = fs.readdirSync(paths.folder).filter((name) => name.startsWith('kept-'));
    expect(kept).toHaveLength(1);
    expect((error as VmReplacementError).file).toBe(path.join(paths.folder, kept[0] ?? ''));
    expect(readState()).toBeUndefined();
  });

  it('tries again while something unclear has the name of the VM, and keeps the data after the automatic tries', async () => {
    const paths = vmReplacementPaths(root);
    vm.failSetUp = 'before';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    vm.failSetUp = false;
    vm.calls = [];
    // As a distribution that WSL lists without its entry in the registry.
    vm.foreign = 'unclear';
    // Its own count, and no failure: the automatic tries go on until it keeps the data.
    for (let unclear = 1; unclear < MAX_AUTOMATIC_TRIES; unclear++) {
      const error = await replacement().run(progress).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ saved: true, notTarget: false });
      expect(readState()).toMatchObject({ unclear, failures: 1 });
    }
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    expect(fs.readdirSync(paths.folder).filter((name) => name.startsWith('kept-'))).toHaveLength(1);
    expect(readState()).toBeUndefined();
    expect(vm.calls).not.toContain('setUp');
  });

  it('forgets the unclear tries when the name is free again', async () => {
    vm.failSetUp = 'before';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    vm.failSetUp = false;
    vm.foreign = 'unclear';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    expect(readState()).toMatchObject({ unclear: 1 });
    vm.foreign = 'no';
    vm.failSetUp = 'after';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    expect(readState()?.unclear).toBeUndefined();
  });

  it('stays pending when the saved data cannot be moved to a file of its own, so that a later try keeps it', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'saved');
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, bytes: 5, sha256: sha256(Buffer.from('saved')), fingerprint: FINGERPRINT }));
    vm.release = 14;
    const rename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (from === paths.data) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return rename(from, to);
    });
    try {
      // Quiet tries first, which change no VM; from the MAX_AUTOMATIC_TRIES-th on, a failed try with its message.
      for (let keepFailures = 1; keepFailures <= MAX_AUTOMATIC_TRIES; keepFailures++) {
        const error = await replacement().run(progress).catch((caught: unknown) => caught);
        expect(error).toMatchObject({ saved: true, notTarget: false, file: paths.data, quiet: keepFailures < MAX_AUTOMATIC_TRIES });
        expect(await replacement().status()).toBe('pending');
        expect(readState()).toMatchObject({ keepFailures });
        expect(readState()?.failures).toBe(keepFailures < MAX_AUTOMATIC_TRIES ? undefined : 1);
      }
    } finally {
      spy.mockRestore();
    }
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    expect(await replacement().status()).toBe('none');
  });

  it('removes the saved data that a finished replacement could not remove, at the next run', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'left by a replacement that ended');
    vm.release = 14;
    expect(await replacement().run(progress)).toEqual({ kind: 'current', release: 14 });
    expect(fs.existsSync(paths.data)).toBe(false);
  });

  it('keeps the saved data while the file of the state cannot be read, and changes nothing', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'the only copy of the devspaces');
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1 }));
    // As while a virus scanner holds the file.
    const readFile = fs.promises.readFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      if (file === paths.state) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return readFile(file, options);
    });
    try {
      const replacing = replacement();
      expect(await replacing.status()).toBe('pending');
      expect(await replacementKeepsFolder(root)).toContain('saved data');
      // Nothing changes: the error names the file of the data, for Try Again.
      const error = await replacing.run(progress).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ saved: true, notTarget: false, file: paths.data });
      expect((error as Error).message).toContain('EBUSY');
      expect(vm.calls).toEqual([]);
      expect(fs.readFileSync(paths.data, 'utf8')).toBe('the only copy of the devspaces');
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the saved data in a file of its own when the file of the state is damaged', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'the only copy of the devspaces');
    fs.writeFileSync(paths.state, '{"phase": "sav');
    const replacing = replacement();
    expect(await replacing.status()).toBe('pending');
    const error = await replacing.run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    const kept = fs.readdirSync(paths.folder).filter((name) => name.startsWith('kept-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(paths.folder, kept[0] ?? ''), 'utf8')).toBe('the only copy of the devspaces');
    expect(fs.existsSync(paths.state)).toBe(false);
    expect(await replacing.status()).toBe('none');
    // The VM that is there gets its Docker back (a save stops it).
    expect(vm.calls).toEqual(['start']);
    // Valid JSON of another shape, and `null`, are damaged too, also for the uninstall hook.
    for (const text of ['{"phase": "saving"}', 'null']) {
      fs.writeFileSync(paths.data, 'saved');
      fs.writeFileSync(paths.state, text);
      expect(await replacing.status()).toBe('pending');
      expect(await replacementKeepsFolder(root)).toContain('saved data');
      fs.rmSync(paths.data);
      fs.rmSync(paths.state);
    }
  });

  it('ends the replacement when the file of the data cannot be removed at its end', async () => {
    const paths = vmReplacementPaths(root);
    const rm = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (file === paths.data) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return rm(file, options);
    });
    try {
      expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
      expect(readState()).toBeUndefined();
      expect(fs.existsSync(paths.data)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // The replacement stays due, so its next run removes the file, and then notes the release.
    expect(await replacement().due()).toBe(true);
    expect(await replacement().status()).toBe('none');
    expect(await replacement().run(progress)).toEqual({ kind: 'current', release: 14 });
    expect(fs.existsSync(paths.data)).toBe(false);
    expect(await replacement().due()).toBe(false);
  });

  it('goes on when the removal reported a failure but the old VM is gone', async () => {
    vm.failRemove = 'gone';
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
  });

  it('keeps the saved data when the new VM cannot get it, and goes on with it at the next try', async () => {
    const before = vm.data;
    vm.restore = 'exit';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: false, file: vmReplacementPaths(root).data });
    expect(readState()).toMatchObject({ phase: 'saved', from: 13, to: 14, failures: 1, sha256: sha256(before) });
    expect(fs.readFileSync(vmReplacementPaths(root).data).equals(before)).toBe(true);
    const replacing = replacement();
    expect(await replacing.status()).toBe('pending');
    expect(await replacing.pending()).toMatchObject({ failures: 1 });

    // The next try: the new VM has the mark, so it gets the data again, without a new setup.
    vm.restore = 'ok';
    vm.calls = [];
    steps = [];
    expect(await replacing.run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['release', 'restore']);
    expect(steps).toEqual(['restore']);
    expect(vm.data.equals(before)).toBe(true);
    expect(await replacing.status()).toBe('none');
  });

  it('counts a fingerprint that differs as a failure of the restore', async () => {
    vm.restore = 'badFingerprint';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true });
    expect(readState()).toMatchObject({ phase: 'saved', failures: 1 });
  });

  it('counts a script that cannot be written into the new VM as a failed try, not as a kept old VM', async () => {
    vm.failTeeInNewVm = true;
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: false });
    expect(readState()).toMatchObject({ phase: 'saved', failures: 1 });
  });

  it('sets up the new VM at the next try when its setup failed after the removal', async () => {
    vm.failSetUp = 'before';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true });
    expect(vm.present).toBe(false);
    vm.failSetUp = false;
    vm.calls = [];
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['setUp', 'mark', 'restore']);
  });

  it('ends a replacement whose restore ended in the VM although its window did not see the end', async () => {
    const before = vm.data;
    vm.restore = 'lost';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: false });
    vm.calls = [];
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['release']);
    expect(vm.data.equals(before)).toBe(true);
    expect(fs.existsSync(vmReplacementPaths(root).data)).toBe(false);
    expect(readState()).toBeUndefined();
  });

  it('stops its part when another window took the lock, and leaves the saved data to that window', async () => {
    vm.onSetUp = () => fs.writeFileSync(path.join(vmReplacementPaths(root).lock, 'owner'), 'the token of another window');
    expect(await replacement().run(progress)).toEqual({ kind: 'busy' });
    expect(vm.calls.at(-1)).toBe('mark');
    expect(readState()).toMatchObject({ phase: 'saved', creating: true });
    expect(readState()?.failures).toBeUndefined();
    expect(fs.existsSync(vmReplacementPaths(root).data)).toBe(true);
  });

  it('removes a new VM whose setup did not end before its mark, and sets it up again at the next try', async () => {
    const before = vm.data;
    vm.failSetUp = 'after';
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: false });
    expect(readState()).toMatchObject({ phase: 'saved', creating: true, failures: 1 });
    expect(vm.present).toBe(true);
    expect(vm.target).toBe(false);
    vm.failSetUp = false;
    vm.calls = [];
    steps = [];
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['release', 'remove', 'setUp', 'mark', 'restore']);
    expect(steps).toEqual(['remove', 'create', 'restore']);
    expect(vm.data.equals(before)).toBe(true);
  });

  it('removes a new VM that does not answer after its setup was cut, and sets it up again', async () => {
    const before = vm.data;
    vm.failSetUp = 'after';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    expect(readState()).toMatchObject({ creating: true });
    // As a VM whose `limactl create` was killed: it exists, but it does not start.
    vm.broken = true;
    vm.failSetUp = false;
    vm.calls = [];
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['remove', 'setUp', 'mark', 'restore']);
    expect(vm.data.equals(before)).toBe(true);
  });

  it('starts Docker in the old VM again when the state of the save cannot be written', async () => {
    const paths = vmReplacementPaths(root);
    const rename = fs.promises.rename.bind(fs.promises);
    let writes = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      // The first write (the phase `save`) works, the write of the phase `saved` fails.
      if (to === paths.state && ++writes > 1) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      return rename(from, to);
    });
    try {
      const error = await replacement().run(progress).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ saved: false });
      expect(vm.calls).toEqual(['check 14', 'download', 'save', 'start']);
      expect(vm.dockerRunning).toBe(true);
      expect(vm.present).toBe(true);
      expect(fs.existsSync(paths.data)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps an unmarked VM of the new release that holds devspaces, also after a setup that did not end', async () => {
    vm.failSetUp = 'after';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    // Devspaces of the user in that VM: it is not the empty new VM of the replacement.
    vm.holdsDevspaces = true;
    vm.calls = [];
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    expect(vm.calls).toEqual(['release']);
    expect(vm.present).toBe(true);
  });

  it('removes the old VM at the next try when a window ended after the save', async () => {
    const before = vm.data;
    // As after a save whose window ended before the removal.
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, before);
    const token = 'cd'.repeat(16);
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: '14.20270601.0000', startedAt: 1, token, bytes: before.length, sha256: sha256(before), fingerprint: FINGERPRINT, volumes: 3, containers: 2 }));
    vm.source = token;
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    expect(vm.calls).toEqual(['release', 'remove', 'setUp', 'mark', 'restore']);
    expect(vm.data.equals(before)).toBe(true);
  });

  it('does not remove a VM of an older release that is not the old VM of the save, and keeps the data in a file', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'saved');
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, token: 'cd'.repeat(16), bytes: 5, sha256: sha256(Buffer.from('saved')), fingerprint: FINGERPRINT }));
    // A VM that an earlier version of Devspaces set up meanwhile: no token of this save.
    vm.release = 12;
    const error = await replacement().run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    expect(vm.calls).toEqual(['release']);
    expect(vm.present).toBe(true);
    const [kept] = fs.readdirSync(paths.folder).filter((name) => name.startsWith('kept-'));
    expect((error as VmReplacementError).file).toBe(path.join(paths.folder, kept ?? ''));
    expect(await replacement().status()).toBe('none');
  });

  it('does not put the saved data into a VM of the new release that the replacement did not set up', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'saved');
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, bytes: 5, sha256: sha256(Buffer.from('saved')), fingerprint: FINGERPRINT }));
    vm.release = 14;
    const replacing = replacement();
    const error = await replacing.run(progress).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ saved: true, notTarget: true });
    expect(vm.calls).toEqual(['release']);
    // The data moves to a kept file of its own, and the replacement ends, so that the flows use the VM again.
    const kept = fs.readdirSync(paths.folder).filter((name) => name.startsWith('kept-'));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^kept-[0-9TZ-]+\.tar$/);
    expect(fs.readFileSync(path.join(paths.folder, kept[0] ?? ''), 'utf8')).toBe('saved');
    expect((error as VmReplacementError).file).toBe(path.join(paths.folder, kept[0] ?? ''));
    expect(fs.existsSync(paths.data)).toBe(false);
    expect(readState()).toBeUndefined();
    expect(await replacing.status()).toBe('none');
    expect(await replacementKeepsFolder(root)).toContain('kept');
    // A removal of the VM does not remove the kept data of the earlier VM.
    await replacing.discard();
    expect(fs.readdirSync(paths.folder)).toEqual(kept);
  });

  it('drops a save that a window left unfinished, and then checks the VM as usual', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.data, 'half');
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'save', from: 13, to: 14, version: 'v', startedAt: 1 }));
    expect(await replacement().status()).toBe('none');
    expect(await replacement().run(progress)).toEqual({ kind: 'replaced', from: 13, to: 14 });
    // Docker in the old VM starts again first: the save may have ended there before the window wrote its state.
    expect(vm.calls.slice(0, 2)).toEqual(['start', 'check 14']);
  });

  it('is busy while another window holds the lock', async () => {
    const paths = vmReplacementPaths(root);
    fs.mkdirSync(paths.lock, { recursive: true });
    fs.writeFileSync(path.join(paths.lock, 'owner'), 'another window');
    const replacing = replacement();
    // A lock without the mark of a run is a removal of the user: the flows do not wait for it.
    expect(await replacing.status()).toBe('none');
    expect(await replacementKeepsFolder(root)).toContain('replaces the VM');
    expect(await replacing.run(progress)).toEqual({ kind: 'busy' });
    expect(vm.calls).toEqual([]);
    // A run of another window (its mark, from the check on): they wait.
    fs.mkdirSync(paths.folder, { recursive: true });
    fs.writeFileSync(paths.active, '');
    expect(await replacing.status()).toBe('running');
    // A removal of the user while saved data waits: the data still waits, and no replacement runs.
    fs.rmSync(paths.active);
    fs.writeFileSync(paths.data, 'saved');
    fs.writeFileSync(paths.state, JSON.stringify({ phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1 }));
    expect(await replacing.status()).toBe('pending');
  });
});

describe('the files of the replacement', () => {
  it('keeps the folder of Devspaces while saved data waits, and discard removes it', async () => {
    expect(await replacementKeepsFolder(root)).toBeUndefined();
    vm.restore = 'exit';
    await replacement()
      .run(progress)
      .catch(() => undefined);
    expect(await replacementKeepsFolder(root)).toContain('saved data');
    await replacement().discard();
    expect(fs.existsSync(vmReplacementPaths(root).folder)).toBe(false);
    expect(await replacement().status()).toBe('none');
  });

  it('notes the time of a check and keeps the release of the last check', async () => {
    const replacing = replacement();
    expect(await replacing.lastCheck()).toBeUndefined();
    await replacing.noteCheck(1234);
    expect(await replacing.lastCheck()).toBe(1234);
    vm.release = 14;
    await replacing.run(progress);
    expect(await replacing.lastCheck()).toBe(1234);
    expect(await replacing.due()).toBe(false);
    // A newer pin makes it due again.
    expect(await replacement({ pinVersion: '15.20290101.0000' }).due()).toBe(true);
  });
});
