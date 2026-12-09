// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The replacement of the VM of Devspaces by a new VM (R-VM-007, R-VM-009) with the real Lima of the pin, on Linux with
// KVM and QEMU, and the disk of a build of the image (DEVSPACES_LIMA_TEST_DISK): the setup of the VM as Devspaces does
// it, then a replacement with a pin that names a newer release of Debian (the same disk stands in for the new image).
// While a devspace runs, the VM stays. Without one, the script of the move saves the Docker data through the SSH of
// Lima, the old VM goes, a new VM comes from the image, and gets the data: the named volume with its file, the image
// and the stopped devspace container are there again, in a new VM. The job "lima test" of .github/workflows/vm-image.yml
// runs it (npm run test:lima).
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Logger } from '../../src/core/ports';
import { NodeProcessRunner } from '../../src/core/process';
import { installLima, limaVersion } from '../../src/core/vm/lima';
import { LimaInstance, limaEnv, limaPaths, limaSshArgs, type LimaPaths } from '../../src/core/vm/limaInstance';
import { LimaSetup } from '../../src/core/vm/limaSetup';
import { LimaVm } from '../../src/core/vm/limaVm';
import { vmImageArch, type VmImagePin } from '../../src/core/vm/vmImage';
import { limaReplacementPlatform } from '../../src/core/vm/vmPlatforms';
import { VmReplacement, vmReplacementPaths, type ReplacementProgress, type VmReplacementStep } from '../../src/core/vm/vmReplacement';

const logger: Logger = {
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
  output: (text) => process.stdout.write(text),
};
const runner = new NodeProcessRunner();
const BUSYBOX_IMAGE = 'mirror.gcr.io/library/busybox:latest';
const DEVSPACE_LABEL = 'nimblescape.devspaces.id';

let home: string | undefined;
let paths: LimaPaths;
let limactl: string | undefined;

async function inVm(command: string): Promise<string> {
  const result = await runner.run('ssh', limaSshArgs(paths, command), { env: limaEnv(process.env, paths), timeoutMs: 5 * 60_000 });
  if (result.exitCode !== 0) throw new Error(`${command}: exit code ${result.exitCode}: ${result.stderr}${result.stdout}`);
  return result.stdout.trim();
}

/** Downloads `image` into the VM, with up to three tries 30 seconds apart (mirror.gcr.io refuses for a minute at times). */
async function pullInVm(image: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await inVm(`docker pull --quiet ${image}`);
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      console.warn(`The download of ${image} failed; try ${attempt + 1} of 3 in 30 seconds. ${String(error)}`);
      await inVm('timeout 30 docker events > /dev/null || true');
    }
  }
}

async function sha256(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

beforeAll(() => {
  if (!process.env.DEVSPACES_LIMA_TEST_DISK) throw new Error('DEVSPACES_LIMA_TEST_DISK names no disk of a build of the image (vm/build.sh).');
  if (limaVersion() === undefined) throw new Error('The pin of Lima names no version yet (scripts/lima-pin.mjs).');
  // A short home folder: Lima puts its sockets into the folder of the instance.
  home = fs.mkdtempSync('/tmp/dsr-');
  paths = limaPaths(home);
});

afterAll(async () => {
  if (limactl !== undefined) {
    const lines = path.join(paths.home, 'devspaces', 'serial.log');
    if (fs.existsSync(lines)) console.log(`The end of the serial console of the VM:\n${fs.readFileSync(lines, 'utf8').slice(-4000)}`);
    await new LimaInstance({ limactl, paths, runner, logger }).delete().catch((error: unknown) => console.warn(`The VM could not be deleted: ${String(error)}`));
  }
  if (home !== undefined) fs.rmSync(home, { recursive: true, force: true });
});

describe('the replacement of the VM of Devspaces', () => {
  it('waits while a devspace runs, then moves the volumes, the images and the devspace containers into a new VM', async () => {
    const installed = await installLima({ folder: paths.lima, platform: process.platform, arch: process.arch, logger });
    limactl = installed;
    const disk = path.resolve(process.env.DEVSPACES_LIMA_TEST_DISK ?? '');
    const digest = `sha256:${await sha256(disk)}`;
    const size = fs.statSync(disk).size;
    const arch = vmImageArch(process.arch);
    if (arch === undefined) throw new Error(`No image for ${process.arch}.`);
    // The same disk stands in for the image of a newer release of Debian.
    const pin: VmImagePin = { version: '99.20990101.0000', repository: 'ghcr.io/nimblescape/devspaces-vm', files: { [arch]: { lima: { name: `devspaces-vm-${process.arch}.qcow2`, digest, size } } } };
    const copyDisk = async (options: { target: string; onProgress?: (received: number, total: number | undefined) => void }): Promise<void> => {
      fs.mkdirSync(path.dirname(options.target), { recursive: true });
      fs.copyFileSync(disk, options.target);
      options.onProgress?.(size, size);
    };
    const vm = new LimaVm({ runner, logger, platform: process.platform, arch: process.arch, paths, install: async () => installed });
    const setup = new LimaSetup({
      vm,
      runner,
      logger,
      platform: process.platform,
      arch: process.arch,
      env: process.env,
      machine: { totalMemory: os.totalmem(), cpus: os.availableParallelism() },
      imageDigest: () => digest,
      downloadImage: copyDisk,
    });
    await setup.setUp((step) => console.log(`setup: ${step.kind}`));

    // The data of the old VM: an image, a named volume with a file, a stopped devspace container; and a file outside of
    // the Docker data, which a new VM does not have.
    await pullInVm(BUSYBOX_IMAGE);
    await inVm(`docker run --rm -v devspaces-acme-api:/workspaces ${BUSYBOX_IMAGE} sh -c 'echo kept > /workspaces/file'`);
    await inVm(`docker create --name devspaces-acme-api --label ${DEVSPACE_LABEL}=acme-api -v devspaces-acme-api:/workspaces ${BUSYBOX_IMAGE} true`);
    await inVm('touch /root/only-in-the-old-vm');
    const imageId = await inVm(`docker image inspect --format '{{.Id}}' ${BUSYBOX_IMAGE}`);
    const containerId = await inVm('docker inspect --format "{{.Id}}" devspaces-acme-api');

    const platform = limaReplacementPlatform({ vm, setup, runner, env: process.env, platform: process.platform, arch: process.arch, logger, pin, download: copyDisk });
    const replacement = new VmReplacement({ platform, root: paths.root, logger, pinVersion: pin.version });
    const steps: VmReplacementStep['kind'][] = [];
    const progress: ReplacementProgress = (task) =>
      task((step) => {
        if (steps.at(-1) !== step.kind) {
          steps.push(step.kind);
          console.log(`replacement: ${step.kind}`);
        }
      }, new AbortController().signal);

    // A devspace runs: the VM stays.
    await inVm(`docker run -d --name devspaces-running --label ${DEVSPACE_LABEL}=running ${BUSYBOX_IMAGE} sleep 600`);
    expect(await replacement.run(progress)).toEqual({ kind: 'devspacesRun', from: 13, to: 99 });
    expect(steps).toEqual([]);
    await inVm('docker rm -f devspaces-running');

    const outcome = await replacement.run(progress);
    expect(outcome).toEqual({ kind: 'replaced', from: 13, to: 99 });
    expect(steps).toEqual(['download', 'save', 'remove', 'create', 'restore']);

    // A new VM, with the data of the old one.
    expect(await inVm('test -e /root/only-in-the-old-vm && echo old || echo new')).toBe('new');
    expect(await inVm(`docker run --rm -v devspaces-acme-api:/workspaces ${BUSYBOX_IMAGE} cat /workspaces/file`)).toBe('kept');
    expect(await inVm(`docker image inspect --format '{{.Id}}' ${BUSYBOX_IMAGE}`)).toBe(imageId);
    expect(await inVm(`docker ps --all --quiet --no-trunc --filter label=${DEVSPACE_LABEL}`)).toBe(containerId);
    // The mark of the new VM is gone, the idle check runs again, and the files of the replacement are gone.
    expect(await inVm('test -e /var/lib/devspaces/move-target && echo marked || echo unmarked')).toBe('unmarked');
    expect(await inVm('pgrep -x idle > /dev/null && echo idle || echo none')).toBe('idle');
    expect(fs.readdirSync(vmReplacementPaths(paths.root).folder)).toEqual(['record.json']);
    expect(await replacement.status()).toBe('none');
    expect(await replacement.due()).toBe(false);
    // The idle check is no paused process (state T) after the move.
    expect(await inVm("ps -o stat= -C idle | tr -d ' '")).not.toContain('T');
  });
});
