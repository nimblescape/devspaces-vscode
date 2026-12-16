// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The management of the VM of Devspaces for its replacement (src/core/vm/vmReplacement.ts, R-VM-007), one per platform:
// the Lima VM on macOS and Linux (the SSH of Lima as root), the WSL distribution on Windows (`wsl.exe` as root). Both
// download the image of the pin into the folder of the replacement first, while the old VM still runs, and put it where
// their setup takes it only after the removal of the old VM: the removal on Windows deletes the folder of the
// distribution with its downloads. No `vscode`.
import * as fs from 'fs';
import * as path from 'path';
import { findExecutable } from '../docker/dockerCli';
import { WSL_DISTRIBUTION, wslCommandArgs, wslEnv, wslText } from '../docker/dockerHost';
import { isWslSetupError, type WslImage, type WslSetup } from '../docker/wslSetup';
import type { Logger, ProcessRunner, RunResult, StartedByteProcess } from '../ports';
import { wslProcess } from '../relay/transport';
import { limaEnv, limaSshArgs } from './limaInstance';
import { limaDiskDownload, type LimaSetup } from './limaSetup';
import type { LimaVm } from './limaVm';
import { downloadVmImage, verifiedFileSize, vmImageFile, type DownloadVmImageOptions, type VmImagePin } from './vmImage';
import { vmReplacementPaths, type VmPlatform } from './vmReplacement';

/** Downloads `file` of the pin to `target`, unless `target` has its SHA-256 already (an earlier try that did not end). */
async function prefetch(
  options: Omit<DownloadVmImageOptions, 'target'> & { target: string; digest: string; logger: Logger; download?: (options: DownloadVmImageOptions) => Promise<unknown> },
): Promise<void> {
  const { target, digest, logger, download, ...rest } = options;
  const kept = await verifiedFileSize(target, digest.slice('sha256:'.length));
  if (kept !== undefined) {
    logger.info(`The image of the VM in ${target} is already downloaded and has the SHA-256 of the pin.`);
    rest.onProgress?.(kept, kept);
    return;
  }
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await (download ?? downloadVmImage)({ ...rest, target, onNotice: (message) => logger.info(message) });
}

/** Moves the downloaded image `from` to `to`, where the setup takes it; nothing when `from` is missing (the setup downloads). */
async function placeDownload(from: string, to: string, logger: Logger): Promise<void> {
  try {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rename(from, to);
  } catch (error) {
    logger.info(`The downloaded image ${from} could not be moved to ${to}, so the setup downloads it again: ${(error as Error).message}`);
  }
}

/** A text of words for the SSH of Lima, which gives the command to a shell of the VM: every word must be plain. */
function plainCommand(command: readonly string[]): string {
  for (const word of command) {
    if (!/^[A-Za-z0-9/._=-]+$/.test(word)) throw new Error(`The word ${JSON.stringify(word)} cannot go to the VM without quotes.`);
  }
  return command.join(' ');
}

export interface LimaReplacementPlatformDeps {
  vm: LimaVm;
  setup: LimaSetup;
  runner: ProcessRunner;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** The processor of the VM (readVmArch). */
  arch: string;
  logger: Logger;
  /** For tests. Default: VM_IMAGE_PIN. */
  pin?: VmImagePin;
  /** For tests. Default: downloadVmImage. */
  download?: (options: DownloadVmImageOptions) => Promise<unknown>;
}

/** The Lima VM of Devspaces (macOS and Linux) for its replacement. */
export function limaReplacementPlatform(deps: LimaReplacementPlatformDeps): VmPlatform {
  const { vm, setup, runner, env, platform, arch, logger } = deps;
  const prefetched = (): string | undefined => {
    const file = vmImageFile('lima', arch, deps.pin);
    return file === undefined ? undefined : path.join(vmReplacementPaths(vm.paths.root).folder, file.name);
  };
  const ssh = (): string => {
    const file = findExecutable('ssh', env, platform);
    if (file === undefined) throw new Error('The SSH client (ssh) was not found on this computer.');
    return file;
  };
  return {
    name: 'the Lima VM of Devspaces',
    exists: () => vm.exists(),
    // The instance of Lima lives in the own folder of Devspaces (LIMA_HOME): nothing else takes its name.
    occupied: async () => 'no' as const,
    imageSize: async () => vmImageFile('lima', arch, deps.pin)?.size,
    downloadFile: async () => prefetched(),
    async run(command, options): Promise<RunResult> {
      const text = plainCommand(command);
      // The VM may have stopped meanwhile (its idle check, during the download): ready() checks it anew.
      vm.forgetRunning();
      await vm.ready(options.signal);
      return runner.run(ssh(), limaSshArgs(vm.paths, text), {
        env: limaEnv(env, vm.paths),
        timeoutMs: options.timeoutMs,
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    },
    async startBytes(command): Promise<StartedByteProcess> {
      const text = plainCommand(command);
      if (runner.startBytes === undefined) throw new Error('This runner cannot start a program with bytes.');
      vm.forgetRunning();
      await vm.ready();
      return runner.startBytes(ssh(), limaSshArgs(vm.paths, text), { env: limaEnv(env, vm.paths) });
    },
    async download(onProgress, signal): Promise<void> {
      const file = vmImageFile('lima', arch, deps.pin);
      const target = prefetched();
      if (file === undefined || target === undefined) throw new Error(`Devspaces has no image of its VM for Lima on ${arch}.`);
      await prefetch({ kind: 'lima', arch, target, digest: file.digest, logger, onProgress, ...(signal !== undefined ? { signal } : {}), ...(deps.pin !== undefined ? { pin: deps.pin } : {}), ...(deps.download !== undefined ? { download: deps.download } : {}) });
    },
    async remove(): Promise<void> {
      // Throws LimaSetupError `busy` while another window sets up or removes the VM.
      const removed = await setup.remove();
      if (removed === 'setUp') throw new Error('The Lima VM of Devspaces was set up again meanwhile.');
    },
    async setUp(): Promise<void> {
      const target = prefetched();
      if (target !== undefined) await placeDownload(target, limaDiskDownload(vm.paths, arch), logger);
      await setup.setUp(() => undefined);
    },
  };
}

export interface WslReplacementPlatformDeps {
  setup: Pick<WslSetup, 'registration' | 'userDistribution' | 'image' | 'setUp' | 'remove' | 'locked'>;
  runner: ProcessRunner;
  env: NodeJS.ProcessEnv;
  wslPath: () => string | undefined;
  /** The folder of the distribution (wslSetupFolder): its setup takes the image from `<folder>/download`. */
  folder: string;
  /** The folder of Devspaces outside of VS Code: the parent of `folder`. */
  root: string;
  logger: Logger;
  /** For tests. Default: downloadVmImage. */
  download?: (options: DownloadVmImageOptions) => Promise<unknown>;
}

/** The WSL distribution of Devspaces (Windows) for its replacement. Only a distribution that Devspaces set up counts. */
export function wslReplacementPlatform(deps: WslReplacementPlatformDeps): VmPlatform {
  const { setup, runner, env, logger } = deps;
  const wsl = (): string => {
    const file = deps.wslPath();
    if (file === undefined) throw new Error('wsl.exe was not found on this computer.');
    return file;
  };
  const image = async (): Promise<WslImage | undefined> => {
    try {
      return await setup.image();
    } catch (error) {
      if (isWslSetupError(error) && error.problem === 'noImage') return undefined;
      throw error;
    }
  };
  const prefetched = (name: string): string => path.join(vmReplacementPaths(deps.root).folder, name);
  /** Runs `task` under the lock of the setup for all windows; throws while another window holds it. */
  const locked = async <T>(task: () => Promise<T>): Promise<T> => {
    const done = await setup.locked(task);
    if (done === undefined) throw new Error('Another window sets up or removes the WSL distribution of Devspaces now.');
    return done.value;
  };
  return {
    name: `the WSL distribution ${WSL_DISTRIBUTION}`,
    // `sure`: a distribution that cannot be told is no missing one.
    exists: async () => (await setup.registration(undefined, true)) === 'own',
    // A distribution that WSL lists without its entry in the registry (a registration or a removal that did not end) is
    // not clearly one of the user.
    occupied: async () => {
      if ((await setup.registration(undefined, true)) !== 'foreign') return 'no';
      return (await setup.userDistribution()) ? 'user' : 'unclear';
    },
    imageSize: async () => (await image())?.size,
    downloadFile: async () => {
      const file = await image();
      return file === undefined ? undefined : prefetched(file.name);
    },
    // An older wsl.exe writes its own messages in UTF-16 (wslText); the script writes ASCII.
    run: async (command, options) => {
      const result = await runner.run(wsl(), wslCommandArgs(WSL_DISTRIBUTION, command), {
        env: wslEnv(env),
        timeoutMs: options.timeoutMs,
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      return { ...result, stdout: wslText(result.stdout), stderr: wslText(result.stderr) };
    },
    async startBytes(command): Promise<StartedByteProcess> {
      if (runner.startBytes === undefined) throw new Error('This runner cannot start a program with bytes.');
      return wslProcess(runner.startBytes(wsl(), wslCommandArgs(WSL_DISTRIBUTION, command), { env: wslEnv(env) }));
    },
    async download(onProgress, signal): Promise<void> {
      const file = await image();
      if (file === undefined) throw new Error('Devspaces has no .wsl file of its VM for this computer.');
      await prefetch({ kind: 'wsl', arch: file.arch, target: prefetched(file.name), digest: file.digest, logger, onProgress, ...(signal !== undefined ? { signal } : {}), ...(deps.download !== undefined ? { download: deps.download } : {}) });
    },
    async remove(): Promise<void> {
      await locked(async () => {
        const registration = await setup.registration(undefined, true);
        if (registration === 'none') return;
        if (registration !== 'own') throw new Error(`The WSL distribution ${WSL_DISTRIBUTION} was not set up by Devspaces, so Devspaces does not remove it.`);
        await setup.remove();
      });
    },
    async setUp(): Promise<void> {
      const file = await image();
      if (file === undefined) throw new Error('Devspaces has no .wsl file of its VM for this computer.');
      await locked(async () => {
        if ((await setup.registration(undefined, true)) !== 'none') throw new Error(`The WSL distribution ${WSL_DISTRIBUTION} exists already.`);
        await placeDownload(prefetched(file.name), path.join(deps.folder, 'download', file.name), logger);
        await setup.setUp(file, () => undefined);
      });
    },
  };
}
