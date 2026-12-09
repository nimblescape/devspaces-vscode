// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The management of the VM for its replacement (R-VM-007): the transports as root, the download into the folder of the
// replacement before the removal of the old VM, and its move to where the setup takes it.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WslImage, WslRegistration, WslSetup } from '../docker/wslSetup';
import { silentLogger, type ProcessRunner, type RunResult } from '../ports';
import { limaPaths } from './limaInstance';
import { limaDiskDownload, type LimaSetup } from './limaSetup';
import type { LimaVm } from './limaVm';
import type { DownloadVmImageOptions, VmImagePin } from './vmImage';
import { limaReplacementPlatform, wslReplacementPlatform } from './vmPlatforms';

const CONTENT = Buffer.from('the file of the image');
const DIGEST = `sha256:${crypto.createHash('sha256').update(CONTENT).digest('hex')}`;
const PIN: VmImagePin = {
  version: '14.20270601.0000',
  repository: 'ghcr.io/nimblescape/devspaces-vm',
  files: { arm64: { lima: { name: 'devspaces-vm-arm64.qcow2', digest: DIGEST, size: CONTENT.length }, wsl: { name: 'devspaces-vm-arm64.wsl', digest: DIGEST, size: CONTENT.length } } },
};

let home: string;
let bin: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-vm-platforms-'));
  bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\n', { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function recordingRunner(): { runner: ProcessRunner; calls: { file: string; args: readonly string[]; input?: string | Uint8Array }[] } {
  const calls: { file: string; args: readonly string[]; input?: string | Uint8Array }[] = [];
  return {
    calls,
    runner: {
      run: async (file, args, options): Promise<RunResult> => {
        calls.push({ file, args, input: options?.input });
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
    },
  };
}

const downloader = () => {
  const downloads: string[] = [];
  const download = async (options: DownloadVmImageOptions): Promise<void> => {
    downloads.push(options.target);
    options.onProgress?.(CONTENT.length, CONTENT.length);
    fs.writeFileSync(options.target, CONTENT);
  };
  return { downloads, download };
};

describe('limaReplacementPlatform', () => {
  function lima(overrides: { remove?: () => Promise<boolean | 'setUp'> } = {}) {
    const paths = limaPaths(home);
    const vm = { paths, exists: vi.fn(async () => true), ready: vi.fn(async () => undefined), forgetRunning: vi.fn() };
    const setup = { remove: vi.fn(overrides.remove ?? (async () => true)), setUp: vi.fn(async () => undefined) };
    const { runner, calls } = recordingRunner();
    const { downloads, download } = downloader();
    const platform = limaReplacementPlatform({
      vm: vm as unknown as LimaVm,
      setup: setup as unknown as LimaSetup,
      runner,
      env: { PATH: bin },
      platform: 'darwin',
      arch: 'arm64',
      logger: silentLogger,
      pin: PIN,
      download,
    });
    return { paths, vm, setup, calls, downloads, platform };
  }

  it('runs a command as root over the SSH of Lima after a fresh check that the VM runs, and refuses a word that needs quotes', async () => {
    const { vm, calls, platform } = lima();
    await platform.run(['tee', '/run/devspaces-move'], { input: 'script', timeoutMs: 1000 });
    expect(vm.forgetRunning).toHaveBeenCalled();
    expect(vm.ready).toHaveBeenCalled();
    expect(path.basename(calls[0].file)).toBe('ssh');
    expect(calls[0].args.at(-1)).toBe('sudo -n tee /run/devspaces-move');
    expect(calls[0].input).toBe('script');
    await expect(platform.run(['sh', '-c', 'rm -rf /'], { timeoutMs: 1000 })).rejects.toThrow('without quotes');
    expect(await platform.imageSize()).toBe(CONTENT.length);
  });

  it('downloads the disk into the folder of the replacement once, and moves it to where the setup takes it', async () => {
    const { paths, setup, downloads, platform } = lima();
    const prefetched = path.join(paths.root, 'replacement', 'devspaces-vm-arm64.qcow2');
    const progress: number[] = [];
    await platform.download((received) => progress.push(received));
    expect(downloads).toEqual([prefetched]);
    // A second try (after a failure later on) uses the file that is there.
    await platform.download((received) => progress.push(received));
    expect(downloads).toEqual([prefetched]);
    expect(progress).toEqual([CONTENT.length, CONTENT.length]);
    await platform.setUp();
    expect(fs.existsSync(prefetched)).toBe(false);
    expect(fs.readFileSync(limaDiskDownload(paths, 'arm64')).equals(CONTENT)).toBe(true);
    expect(setup.setUp).toHaveBeenCalledTimes(1);
  });

  it('removes the VM with the setup of Lima, and fails when another window set it up again meanwhile', async () => {
    await lima().platform.remove();
    await expect(lima({ remove: async () => 'setUp' }).platform.remove()).rejects.toThrow('set up again');
  });
});

describe('wslReplacementPlatform', () => {
  const image: WslImage = { name: 'devspaces-vm-arm64.wsl', digest: DIGEST, size: CONTENT.length, version: '14.20270601.0000', arch: 'arm64', repository: PIN.repository };

  function wsl(registration: WslRegistration, options: { busy?: boolean; inRegistry?: boolean } = {}) {
    const root = path.join(home, 'devspaces');
    const folder = path.join(root, 'wsl');
    const state = { registration };
    const setup = {
      registration: vi.fn(async () => state.registration),
      userDistribution: vi.fn(async () => state.registration === 'foreign' && options.inRegistry !== false),
      image: vi.fn(async () => image),
      remove: vi.fn(async () => {
        state.registration = 'none';
        fs.rmSync(folder, { recursive: true, force: true });
        return true;
      }),
      setUp: vi.fn(async () => {
        state.registration = 'own';
        return { version: '29.1.0', separation: { state: 'separate' } };
      }),
      locked: vi.fn(async <T>(task: () => Promise<T>) => (options.busy === true ? undefined : { value: await task() })),
    };
    const { runner, calls } = recordingRunner();
    const { downloads, download } = downloader();
    const platform = wslReplacementPlatform({ setup: setup as unknown as WslSetup, runner, env: {}, wslPath: () => 'C:\\Windows\\System32\\wsl.exe', folder, root, logger: silentLogger, download });
    return { root, folder, state, setup, calls, downloads, platform };
  }

  it('counts only the distribution that Devspaces set up, and runs commands as root with wsl.exe', async () => {
    expect(await wsl('own').platform.exists()).toBe(true);
    expect(await wsl('foreign').platform.exists()).toBe(false);
    expect(await wsl('none').platform.exists()).toBe(false);
    const { calls, platform } = wsl('own');
    await platform.run(['sh', '/run/devspaces-move', 'release'], { timeoutMs: 1000 });
    expect(calls[0].args).toEqual(['-d', 'devspaces', '-u', 'root', '--cd', '/', '--exec', 'sh', '/run/devspaces-move', 'release']);
  });

  it('counts as taken only a distribution of the user in the registry, not one whose registration did not end', async () => {
    expect(await wsl('foreign').platform.occupied()).toBe(true);
    expect(await wsl('foreign', { inRegistry: false }).platform.occupied()).toBe(false);
    expect(await wsl('own').platform.occupied()).toBe(false);
    expect(await wsl('none').platform.occupied()).toBe(false);
  });

  it('removes only its own distribution, under the lock of the setup', async () => {
    const own = wsl('own');
    await own.platform.remove();
    expect(own.setup.remove).toHaveBeenCalledTimes(1);
    expect(own.setup.locked).toHaveBeenCalledTimes(1);
    const foreign = wsl('foreign');
    await expect(foreign.platform.remove()).rejects.toThrow('not set up by Devspaces');
    expect(foreign.setup.remove).not.toHaveBeenCalled();
    await expect(wsl('own', { busy: true }).platform.remove()).rejects.toThrow('Another window');
  });

  it('downloads the .wsl file outside of the folder of the distribution, and moves it into its download folder after the removal', async () => {
    const { root, folder, setup, downloads, platform } = wsl('own');
    fs.mkdirSync(folder, { recursive: true });
    await platform.download(() => undefined);
    const prefetched = path.join(root, 'replacement', image.name);
    expect(downloads).toEqual([prefetched]);
    await platform.remove();
    expect(fs.existsSync(prefetched)).toBe(true);
    await platform.setUp();
    expect(fs.readFileSync(path.join(folder, 'download', image.name)).equals(CONTENT)).toBe(true);
    expect(setup.setUp).toHaveBeenCalledWith(image, expect.any(Function));
    await expect(platform.setUp()).rejects.toThrow('exists already');
  });
});
