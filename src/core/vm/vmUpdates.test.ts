// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger, type Logger, type RunResult } from '../ports';
import {
  VM_SETUP_UPGRADE_SCRIPT,
  VM_SETUP_UPGRADE_TIMEOUT_MS,
  VM_UPDATE_CHECK_SCRIPT,
  parseVmSetupUpgrade,
  parseVmUpdateCheck,
  readVmUpdateCheck,
  upgradeNewVm,
  vmPartNames,
  vmRestartDue,
  type VmUpdateCheck,
} from './vmUpdates';

const DAY = 24 * 60 * 60;
const NOW = 1_766_400_000;

function result(stdout: string, overrides: Partial<RunResult> = {}): RunResult {
  return { exitCode: 0, stdout, stderr: '', timedOut: false, ...overrides };
}

function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return { ...silentLogger, lines, info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`) };
}

describe('the check of a VM for updates that wait for a new start (R-VM-007)', () => {
  it('reads the answer of the check, with and without the kernel', () => {
    expect(parseVmUpdateCheck(`now ${NOW}\nupgrade inactive\ndocker 1 ${NOW - DAY}\ncontainerd 0 ${NOW - 9 * DAY}\nkernel 1 ${NOW - 2 * DAY}\n`)).toEqual({
      now: NOW,
      upgrading: false,
      stale: [
        { part: 'docker', changedAt: NOW - DAY },
        { part: 'kernel', changedAt: NOW - 2 * DAY },
      ],
    });
    // WSL: no kernel of its own; a failed upgrade is no running one, and an empty state is the answer of no systemctl.
    expect(parseVmUpdateCheck(`now ${NOW}\nupgrade failed\ndocker 0 ${NOW}\ncontainerd 0 0\n`)).toEqual({ now: NOW, upgrading: false, stale: [] });
    expect(parseVmUpdateCheck(`now ${NOW}\nupgrade \ndocker 0 0\ncontainerd 0 0\n`)).toEqual({ now: NOW, upgrading: false, stale: [] });
    for (const state of ['activating', 'active', 'deactivating', 'reloading']) {
      expect(parseVmUpdateCheck(`now ${NOW}\nupgrade ${state}\ndocker 1 ${NOW}\ncontainerd 0 0\n`)?.upgrading).toBe(true);
    }
  });

  it('refuses an answer that is not one of the check', () => {
    const good = `now ${NOW}\nupgrade inactive\ndocker 0 1\ncontainerd 0 1\n`;
    expect(parseVmUpdateCheck(good)).toBeDefined();
    for (const bad of [
      '',
      'sh: 1: systemctl: not found\n',
      `upgrade inactive\ndocker 0 1\ncontainerd 0 1\n`,
      `now ${NOW}\ndocker 0 1\ncontainerd 0 1\n`,
      `now ${NOW}\nupgrade inactive\ncontainerd 0 1\n`,
      `now ${NOW}\nupgrade inactive\ndocker 0 1\n`,
      `now x\nupgrade inactive\ndocker 0 1\ncontainerd 0 1\n`,
      `now ${NOW}\nupgrade inactive\ndocker 2 1\ncontainerd 0 1\n`,
      `now ${NOW}\nupgrade inactive\ndocker 0\ncontainerd 0 1\n`,
      `now ${NOW}\nupgrade inactive\ndocker 0 -1\ncontainerd 0 1\n`,
      `${good}docker 0 1\n`,
      `${good}runc 1 1\n`,
    ]) {
      expect(parseVmUpdateCheck(bad), bad).toBeUndefined();
    }
  });

  it('is due when the oldest new version waits for a day, never while the upgrade runs, and never for a time after the clock', () => {
    const check = (stale: VmUpdateCheck['stale'], upgrading = false): VmUpdateCheck => ({ now: NOW, upgrading, stale });
    expect(vmRestartDue(check([]), DAY)).toBeUndefined();
    expect(vmRestartDue(check([{ part: 'docker', changedAt: NOW - DAY + 1 }]), DAY)).toBeUndefined();
    expect(vmRestartDue(check([{ part: 'docker', changedAt: NOW - DAY }]), DAY)).toEqual({ parts: ['docker'], since: NOW - DAY });
    expect(
      vmRestartDue(
        check([
          { part: 'docker', changedAt: NOW - 60 },
          { part: 'kernel', changedAt: NOW - 3 * DAY },
        ]),
        DAY,
      ),
    ).toEqual({ parts: ['docker', 'kernel'], since: NOW - 3 * DAY });
    expect(vmRestartDue(check([{ part: 'docker', changedAt: NOW - 3 * DAY }], true), DAY)).toBeUndefined();
    expect(vmRestartDue(check([{ part: 'docker', changedAt: NOW + 60 }]), 0)).toBeUndefined();
    // A time that cannot be read (0) is an old one.
    expect(vmRestartDue(check([{ part: 'containerd', changedAt: 0 }]), DAY)).toEqual({ parts: ['containerd'], since: 0 });
    expect(vmPartNames(['docker'])).toBe('Docker Engine');
    expect(vmPartNames(['docker', 'containerd', 'kernel'])).toBe('Docker Engine, containerd and the kernel');
  });

  it('reads the answer of the upgrade in the setup with the lines of the journal', () => {
    const answer = `started 0\njournal devspaces-upgrade done 12 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.\nnow ${NOW}\nupgrade inactive\ndocker 1 ${NOW}\ncontainerd 1 ${NOW}\n`;
    expect(parseVmSetupUpgrade(answer)).toEqual({
      started: 0,
      journal: ['devspaces-upgrade done 12 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.'],
      check: { now: NOW, upgrading: false, stale: [{ part: 'docker', changedAt: NOW }, { part: 'containerd', changedAt: NOW }] },
    });
    expect(parseVmSetupUpgrade('started 1\n')).toEqual({ started: 1, journal: [], check: undefined });
  });
});

describe('the package upgrade in the setup of a new VM (R-VM-007)', () => {
  const stale = `now ${NOW}\nupgrade inactive\ndocker 1 ${NOW}\ncontainerd 1 ${NOW}\nkernel 1 ${NOW}\n`;

  it('runs the script of the upgrade within its time limit, and names the parts that need a new start of the VM', async () => {
    const calls: [string, number][] = [];
    const logger = recordingLogger();
    const parts = await upgradeNewVm(async (script, timeoutMs) => (calls.push([script, timeoutMs]), result(`started 0\njournal devspaces-upgrade done 3 upgraded\n${stale}`)), logger);
    expect(parts).toEqual(['docker', 'containerd', 'kernel']);
    expect(calls).toEqual([[VM_SETUP_UPGRADE_SCRIPT, VM_SETUP_UPGRADE_TIMEOUT_MS]]);
    expect(logger.lines).toEqual(['info The package upgrade of the new VM of Devspaces ended. The service devspaces-upgrade wrote: devspaces-upgrade done 3 upgraded']);
  });

  it('starts nothing again while the upgrade runs, after its time limit, and when the answer is no check', async () => {
    const logger = recordingLogger();
    expect(await upgradeNewVm(async () => result(`started 0\nnow ${NOW}\nupgrade activating\ndocker 1 ${NOW}\ncontainerd 0 0\n`), logger)).toEqual([]);
    expect(await upgradeNewVm(async () => result('started 0\n', { exitCode: null, timedOut: true }), logger)).toEqual([]);
    expect(await upgradeNewVm(async () => result('', { exitCode: 127, stderr: 'sh: systemctl: not found' }), logger)).toEqual([]);
    expect(await upgradeNewVm(async () => Promise.reject(new Error('spawn ssh ENOENT')), logger)).toEqual([]);
    expect(logger.lines).toEqual([
      'info The package upgrade of the new VM of Devspaces ended.',
      'info The package upgrade still runs in the new VM of Devspaces. Its new versions run after the next start of the VM.',
      'warn The package upgrade of the new VM of Devspaces did not end within 15 minutes. It goes on in the VM, and its new versions run after the next start of the VM.',
      'warn The package upgrade of the new VM of Devspaces could not be checked: sh: systemctl: not found',
      'warn The package upgrade of the new VM of Devspaces could not run: spawn ssh ENOENT',
    ]);
  });

  it('logs a failed upgrade and still starts the VM again for the parts that it installed', async () => {
    const logger = recordingLogger();
    expect(await upgradeNewVm(async () => result(`started 1\njournal E: Unable to fetch some archives\n${stale}`), logger)).toEqual(['docker', 'containerd', 'kernel']);
    expect(logger.lines).toEqual(['warn The package upgrade of the new VM of Devspaces failed (systemctl start: exit code 1). It tries again in the VM after 6 hours. The service devspaces-upgrade wrote: E: Unable to fetch some archives']);
  });

  it('ends with an AbortError when the setup is cancelled', async () => {
    const controller = new AbortController();
    const run = async (): Promise<RunResult> => {
      controller.abort();
      return result('', { exitCode: null });
    };
    await expect(upgradeNewVm(run, silentLogger, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('the check of a VM that runs, on its shared shell (R-VM-004)', () => {
  const answer = `now ${NOW}\nupgrade inactive\ndocker 1 ${NOW - 2 * DAY}\ncontainerd 0 0\n`;

  it('uses the open shell without a login, and logs in only to a VM that runs, once', async () => {
    const calls: { login?: boolean; relogin?: boolean; timeoutMs: number }[] = [];
    let open = true;
    let running = true;
    const run = async (command: string, options: { timeoutMs: number; login?: boolean; relogin?: boolean }) => {
      calls.push(options);
      expect(command).toMatch(/^\{ printf '%b' '.*' \| sh -s; \}$/s);
      return options.login === false && !open ? undefined : result(answer);
    };
    const deps = { run, running: async () => running, logger: silentLogger };
    expect(await readVmUpdateCheck(deps)).toEqual({ now: NOW, upgrading: false, stale: [{ part: 'docker', changedAt: NOW - 2 * DAY }] });
    expect(calls).toEqual([{ timeoutMs: 60_000, login: false }]);
    open = false;
    calls.length = 0;
    expect(await readVmUpdateCheck(deps)).toBeDefined();
    expect(calls).toEqual([
      { timeoutMs: 60_000, login: false },
      { timeoutMs: 60_000, relogin: false },
    ]);
    running = false;
    calls.length = 0;
    expect(await readVmUpdateCheck(deps)).toBeUndefined();
    expect(calls).toEqual([{ timeoutMs: 60_000, login: false }]);
  });

  it('logs an answer that is no check, and a failure of the shell', async () => {
    const logger = recordingLogger();
    expect(await readVmUpdateCheck({ run: async () => result('', { exitCode: 127, stderr: 'sh: systemctl: not found' }), running: async () => true, logger })).toBeUndefined();
    expect(await readVmUpdateCheck({ run: async () => Promise.reject(new Error('the shell ended')), running: async () => true, logger })).toBeUndefined();
    expect(logger.lines).toEqual([
      'warn The VM of Devspaces could not be checked for updates that wait for a new start: sh: systemctl: not found',
      'warn The VM of Devspaces could not be checked for updates that wait for a new start: the shell ended',
    ]);
  });
});

describe.runIf(process.platform === 'linux')('the scripts in a shell (Linux)', () => {
  let folder: string | undefined;
  let sleeper: ReturnType<typeof spawn> | undefined;

  afterEach(() => {
    sleeper?.kill();
    if (folder !== undefined) fs.rmSync(folder, { recursive: true, force: true });
  });

  it('finds a service whose program was replaced since its start, as dpkg replaces it', async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-updates-'));
    // A program whose file is replaced while it runs: a copy of sleep, which a rename replaces, as dpkg does.
    const program = path.join(folder, 'dockerd');
    fs.copyFileSync(spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).stdout.trim(), program);
    fs.chmodSync(program, 0o755);
    sleeper = spawn(program, ['60'], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    fs.copyFileSync(program, `${program}.new`);
    fs.renameSync(`${program}.new`, program);
    // systemctl of the VM: the main process of docker.service is the copy, containerd.service runs this shell's parent.
    const bin = path.join(folder, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'systemctl'),
      `#!/bin/sh\ncase "$*" in\n*ActiveState*) echo inactive ;;\n*docker.service*) echo ${sleeper.pid} ;;\n*containerd.service*) echo ${process.pid} ;;\n*) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
    const check = spawnSync('sh', ['-s'], { input: VM_UPDATE_CHECK_SCRIPT, encoding: 'utf8', env });
    expect(check.status, check.stderr).toBe(0);
    const parsed = parseVmUpdateCheck(check.stdout);
    expect(parsed, check.stdout).toBeDefined();
    expect(Math.abs((parsed?.now ?? 0) - Math.floor(Date.now() / 1000))).toBeLessThan(5);
    expect(parsed?.upgrading).toBe(false);
    expect(parsed?.stale.filter((item) => item.part !== 'kernel').map((item) => item.part)).toEqual(['docker']);

    // The script of the setup: systemctl start answers, journalctl may be missing.
    const upgrade = spawnSync('sh', ['-s'], { input: VM_SETUP_UPGRADE_SCRIPT, encoding: 'utf8', env });
    expect(upgrade.status, upgrade.stderr).toBe(0);
    const setup = parseVmSetupUpgrade(upgrade.stdout);
    expect(setup.started).toBe(1);
    expect(setup.check?.stale.filter((item) => item.part !== 'kernel').map((item) => item.part)).toEqual(['docker']);
  });
});
