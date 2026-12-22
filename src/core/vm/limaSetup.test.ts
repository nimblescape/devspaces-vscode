// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger, type ProcessRunner, type RunResult } from '../ports';
import { limaPaths } from './limaInstance';
import { limaDiskDownload, LimaSetup, LimaSetupError, type LimaSetupDeps, type LimaSetupStep } from './limaSetup';
import { LimaVm } from './limaVm';
import { VM_SETUP_UPGRADE_SCRIPT } from './vmUpdates';

const GIB = 2 ** 30;
const DIGEST = `sha256:${'b'.repeat(64)}`;
let home: string;
let bin: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-lima-setup-'));
  bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['ssh', 'qemu-system-x86_64', 'qemu-img']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** The answer of the package upgrade of a new VM that installed nothing that needs a new start. */
const UPGRADED_NOTHING = 'started 0\nnow 1766400000\nupgrade inactive\ndocker 0 1766300000\ncontainerd 0 1766300000\nkernel 0 1766300000\n';

/**
 * A runner for `limactl` (list answers with `state`), for `ssh … docker info`, and for the package upgrade of a new VM
 * over `ssh … sh -s` (`upgrade`); it records the calls.
 */
function fakeRunner(state: { status: string }, docker: Partial<RunResult> = { stdout: '29.1.0\n' }, upgrade = UPGRADED_NOTHING): { runner: ProcessRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    runner: {
      run: async (file, args, options): Promise<RunResult> => {
        calls.push([path.basename(file), ...args]);
        const base = { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        if (path.basename(file) === 'ssh' && options?.input === VM_SETUP_UPGRADE_SCRIPT) return { ...base, stdout: upgrade };
        if (path.basename(file) === 'ssh') return { ...base, ...docker };
        if (args[0] === 'stop') state.status = 'Stopped';
        if (args[0] === 'list') return { ...base, stdout: state.status === '' ? '' : JSON.stringify({ name: 'devspaces', status: state.status }) };
        if (args[0] === 'create') state.status = 'Stopped';
        if (args[0] === 'start') state.status = 'Running';
        return base;
      },
    },
  };
}

function setup(runner: ProcessRunner, overrides: Partial<LimaSetupDeps> = {}): LimaSetup {
  const paths = limaPaths(home);
  const platform = overrides.platform ?? 'darwin';
  const vm = new LimaVm({ runner, logger: silentLogger, platform, arch: 'arm64', paths, install: async () => '/lima/bin/limactl' });
  return new LimaSetup({
    vm,
    runner,
    logger: silentLogger,
    platform,
    arch: 'arm64',
    env: { PATH: bin },
    machine: { totalMemory: 16 * GIB, cpus: 10 },
    imageDigest: () => DIGEST,
    downloadImage: async (options) => {
      options.onProgress?.(5, 10);
      fs.writeFileSync(options.target, 'disk');
    },
    ...overrides,
  });
}

describe('LimaSetup.stop and LimaSetup.remove (R-VM-010)', () => {
  it('stops a running VM with limactl stop, and nothing for a VM that does not run', async () => {
    const running = fakeRunner({ status: 'Running' });
    await setup(running.runner).stop();
    expect(running.calls.map((call) => call.slice(0, 3).join(' '))).toEqual(['limactl list --json', 'limactl stop devspaces']);
    const stopped = fakeRunner({ status: 'Stopped' });
    await setup(stopped.runner).stop();
    expect(stopped.calls.map((call) => call[1])).toEqual(['list']);
  });

  it('removes the VM with its disk under the lock of the setup, and says false when there was none', async () => {
    const folder = path.join(limaPaths(home).home, 'devspaces');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'lima.yaml'), 'images: []\n');
    const existing = fakeRunner({ status: 'Stopped' });
    await expect(setup(existing.runner).remove()).resolves.toBe(true);
    expect(existing.calls.map((call) => call.slice(0, 4).join(' '))).toEqual(['limactl list --json', 'limactl delete --force devspaces']);
    expect(fs.existsSync(path.join(home, '.nimblescape', 'devspaces', 'vm-setup.lock'))).toBe(false);
    // Without the folder of the VM, no Lima is needed (it is not installed for that).
    fs.rmSync(folder, { recursive: true });
    let installed = false;
    const missing = fakeRunner({ status: '' });
    await expect(
      setup(missing.runner, {
        vm: new LimaVm({ runner: missing.runner, logger: silentLogger, platform: 'darwin', arch: 'arm64', paths: limaPaths(home), install: async () => ((installed = true), '/lima/bin/limactl') }),
      }).remove(),
    ).resolves.toBe(false);
    expect(missing.calls).toEqual([]);
    expect(installed).toBe(false);
  });

  // Mutation: a folder of the VM without its lima.yaml, or with a lima.yaml that Lima does not list, that stays, so that
  // the folder of Devspaces stays at every run of "Remove Devspaces from This Computer…".
  it('removes the folder of a VM that limactl create left without its lima.yaml, and a folder with a lima.yaml that Lima does not list', async () => {
    const folder = path.join(limaPaths(home).home, 'devspaces');
    fs.mkdirSync(path.join(folder, 'cidata'), { recursive: true });
    // Also when Lima cannot be installed (offline).
    const halfDone = fakeRunner({ status: '' });
    const offline = new LimaVm({ runner: halfDone.runner, logger: silentLogger, platform: 'darwin', arch: 'arm64', paths: limaPaths(home), install: async () => Promise.reject(new Error('offline')) });
    await expect(setup(halfDone.runner, { vm: offline }).remove()).resolves.toBe(true);
    expect(fs.existsSync(folder)).toBe(false);
    expect(halfDone.calls).toEqual([]);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'lima.yaml'), 'images: []\n');
    const unlisted = fakeRunner({ status: '' });
    await expect(setup(unlisted.runner).remove()).resolves.toBe(true);
    expect(fs.existsSync(folder)).toBe(false);
    // limactl delete first, which stops a VM that runs when Lima still knows it.
    expect(unlisted.calls.map((call) => call[1])).toEqual(['list', 'delete']);
    // Mutation: the folder deleted after a failed limactl delete, under a VM that may still run.
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'lima.yaml'), 'images: []\n');
    const failing = fakeRunner({ status: '' });
    const runner: ProcessRunner = {
      run: async (file, args, options) => (args[0] === 'delete' ? { exitCode: 1, stdout: '', stderr: 'FATA[0000] instance "devspaces" is running', timedOut: false } : failing.runner.run(file, args, options)),
    };
    await expect(setup(runner).remove()).rejects.toThrow(/running/);
    expect(fs.existsSync(path.join(folder, 'lima.yaml'))).toBe(true);
  });

  // Mutation: a VM that another window set up after a question that named only the files of a setup deleted with every
  // devspace in it, because the check before the lock did not see it yet.
  it('keeps a VM with its lima.yaml when only the files of a setup are to go, and removes those files', async () => {
    const folder = path.join(limaPaths(home).home, 'devspaces');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'lima.yaml'), 'images: []\n');
    let installed = false;
    const { runner, calls } = fakeRunner({ status: 'Stopped' });
    const vm = new LimaVm({ runner, logger: silentLogger, platform: 'darwin', arch: 'arm64', paths: limaPaths(home), install: async () => ((installed = true), '/lima/bin/limactl') });
    await expect(setup(runner, { vm }).remove(true)).resolves.toBe('setUp');
    expect(calls).toEqual([]);
    expect(installed).toBe(false);
    expect(fs.existsSync(path.join(folder, 'lima.yaml'))).toBe(true);
    fs.rmSync(path.join(folder, 'lima.yaml'));
    await expect(setup(runner, { vm }).remove(true)).resolves.toBe(true);
    expect(fs.existsSync(folder)).toBe(false);
  });

  // Mutation: Lima installed under the lock of the setup, so that its download holds the lock of all windows.
  it('installs Lima for the removal before it takes the lock of the setup', async () => {
    const folder = path.join(limaPaths(home).home, 'devspaces');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'lima.yaml'), 'images: []\n');
    const lock = path.join(home, '.nimblescape', 'devspaces', 'vm-setup.lock');
    const locked: boolean[] = [];
    const { runner } = fakeRunner({ status: 'Stopped' });
    const vm = new LimaVm({ runner, logger: silentLogger, platform: 'darwin', arch: 'arm64', paths: limaPaths(home), install: async () => (locked.push(fs.existsSync(lock)), '/lima/bin/limactl') });
    await expect(setup(runner, { vm }).remove()).resolves.toBe(true);
    expect(locked).toEqual([false]);
  });

  it('removes nothing while another window sets up the VM', async () => {
    const { runner, calls } = fakeRunner({ status: 'Stopped' });
    fs.mkdirSync(path.join(home, '.nimblescape', 'devspaces', 'vm-setup.lock'), { recursive: true });
    await expect(setup(runner).remove()).rejects.toMatchObject({ problem: 'busy' });
    expect(calls).toEqual([]);
  });
});

describe('LimaSetup', () => {
  it('downloads the disk, creates the VM with the configuration of Devspaces, starts it, and waits for Docker Engine', async () => {
    const state = { status: '' };
    const { runner, calls } = fakeRunner(state);
    const steps: LimaSetupStep[] = [];
    await setup(runner, { resources: () => ({ memoryGiB: 6 }) }).setUp((step) => steps.push(step));
    expect(steps.map((step) => step.kind)).toEqual(['lima', 'download', 'download', 'create', 'start', 'docker', 'update']);
    expect(steps[2]).toEqual({ kind: 'download', received: 5, total: 10 });
    const config = path.join(home, '.nimblescape', 'devspaces', 'lima.yaml');
    // The package upgrade of the new VM installed nothing that needs a new start.
    expect(calls.map((call) => call.slice(0, 2).join(' '))).toEqual(['limactl list', 'limactl create', 'limactl list', 'limactl start', 'ssh -F', 'ssh -F']);
    expect(calls[5].at(-1)).toBe('sudo -n sh -s');
    expect(calls[1]).toEqual(['limactl', 'create', '--name=devspaces', '--tty=false', config]);
    const written = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    expect(written).toMatchObject({ vmType: 'vz', arch: 'aarch64', memory: '6GiB', cpus: 4 });
    expect(written.images).toEqual([{ location: path.join(home, '.nimblescape', 'devspaces', 'download', 'devspaces-vm-arm64.qcow2'), arch: 'aarch64', digest: DIGEST }]);
    expect(calls[4].at(-1)).toBe("sudo -n docker info --format '{{.ServerVersion}}'");
    // Lima keeps its own copy of the disk.
    expect(fs.readdirSync(path.join(home, '.nimblescape', 'devspaces', 'download'))).toEqual([]);
  });

  it('uses a disk that is already downloaded with the SHA-256 of the pin (the replacement of the VM), and downloads one with another content', async () => {
    const content = Buffer.from('the disk of the image');
    const digest = `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
    const disk = limaDiskDownload(limaPaths(home), 'arm64');
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    fs.writeFileSync(disk, content);
    let downloads = 0;
    const steps: LimaSetupStep[] = [];
    const downloadImage: LimaSetupDeps['downloadImage'] = async (options) => {
      downloads += 1;
      fs.writeFileSync(options.target, content);
    };
    await setup(fakeRunner({ status: '' }).runner, { imageDigest: () => digest, downloadImage }).setUp((step) => steps.push(step));
    expect(downloads).toBe(0);
    expect(steps.filter((step) => step.kind === 'download').at(-1)).toEqual({ kind: 'download', received: content.length, total: content.length });
    expect(fs.existsSync(disk)).toBe(false);
    // Another content (a disk of another version): downloaded again.
    fs.rmSync(path.join(home, '.nimblescape', 'devspaces', 'vm'), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(disk), { recursive: true });
    fs.writeFileSync(disk, 'an older disk');
    await setup(fakeRunner({ status: '' }).runner, { imageDigest: () => digest, downloadImage }).setUp(() => undefined);
    expect(downloads).toBe(1);
  });

  it('starts a new VM again when its package upgrade installed a new Docker Engine, containerd or kernel', async () => {
    const stale = 'started 0\nnow 1766400000\nupgrade inactive\ndocker 1 1766399000\ncontainerd 0 1766300000\nkernel 1 1766399000\n';
    const { runner, calls } = fakeRunner({ status: '' }, undefined, stale);
    const steps: LimaSetupStep[] = [];
    const lines: string[] = [];
    await setup(runner, { logger: { ...silentLogger, info: (line) => lines.push(line) } }).setUp((step) => steps.push(step));
    expect(steps.map((step) => step.kind).slice(-4)).toEqual(['start', 'docker', 'update', 'restart']);
    expect(calls.map((call) => call[1])).toEqual(['list', 'create', 'list', 'start', '-F', '-F', 'stop', 'list', 'start', '-F']);
    expect(lines).toContain('The new Lima VM of Devspaces starts again, so that it runs the new Docker Engine and the kernel of its package upgrade.');
  });

  it('never creates a VM that exists, and runs no package upgrade in it', async () => {
    const stopped = fakeRunner({ status: 'Stopped' });
    await setup(stopped.runner).setUp(() => undefined);
    expect(stopped.calls.map((call) => call[1])).toEqual(['list', 'list', 'start', '-F']);
    await expect(setup(fakeRunner({ status: 'Broken' }).runner).setUp(() => undefined)).rejects.toMatchObject({ problem: 'broken' });
  });

  it('creates nothing while another window holds the lock of the setup', async () => {
    const { runner, calls } = fakeRunner({ status: '' });
    const lock = path.join(home, '.nimblescape', 'devspaces', 'vm-setup.lock');
    fs.mkdirSync(lock, { recursive: true });
    await expect(setup(runner).setUp(() => undefined)).rejects.toMatchObject({ problem: 'busy' });
    expect(calls.map((call) => call[1])).toEqual([]);
    // The lock of a window that ended (older than a minute) is taken.
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    await setup(runner).setUp(() => undefined);
    expect(calls.map((call) => call[1])).toEqual(['list', 'create', 'list', 'start', '-F', '-F']);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('stops before a download without a published image, and names a Docker Engine that does not answer', async () => {
    await expect(setup(fakeRunner({ status: '' }).runner, { imageDigest: () => undefined }).setUp(() => undefined)).rejects.toMatchObject({ problem: 'imageMissing' });
    const silent = fakeRunner({ status: 'Running' }, { exitCode: 1, stderr: 'Cannot connect to the Docker daemon' });
    await expect(setup(silent.runner).setUp(() => undefined)).rejects.toThrow(
      new LimaSetupError('failed', 'Docker Engine in the VM of Devspaces did not answer: Cannot connect to the Docker daemon'),
    );
  });

  it('needs /dev/kvm with access and QEMU on Linux, and a processor of the VM', () => {
    const { runner } = fakeRunner({ status: '' });
    expect(setup(runner, { platform: 'linux', kvm: () => 'missing' }).precondition()?.problem).toBe('kvmMissing');
    expect(setup(runner, { platform: 'linux', kvm: () => 'access' }).precondition()?.problem).toBe('kvmAccess');
    fs.rmSync(path.join(bin, 'qemu-img'));
    expect(setup(runner, { platform: 'linux', kvm: () => 'ok', arch: 'x64' }).precondition()).toEqual(new LimaSetupError('qemuMissing', 'QEMU is not installed: qemu-img not found.'));
    expect(setup(runner, { platform: 'darwin' }).precondition()).toBeUndefined();
    expect(setup(runner, { platform: 'win32' }).precondition()?.problem).toBe('platform');
    expect(setup(runner, { arch: 'ia32' }).precondition()?.problem).toBe('platform');
  });
});
