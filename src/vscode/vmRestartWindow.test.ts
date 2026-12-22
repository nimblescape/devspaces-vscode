// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The message that the VM of Devspaces should start again for its updates (R-VM-007).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', async () => (await import('./testing/fakeVscode')).fakeVscode);

import type { VmUpdateCheck } from '../core/vm/vmUpdates';
import { fakeVscode, resetFakeVscode } from './testing/fakeVscode';
import { VM_RESTART_FIRST_TICK_MS, VM_RESTART_MESSAGE_MS, VM_RESTART_SHOWN_KEY, VM_RESTART_TICK_MS, VmRestartTexts, VmRestartWindow, type VmRestartWindowDeps } from './vmRestartWindow';

const { window } = fakeVscode;
const DAY = 24 * 60 * 60;
const VM_NOW = 1_766_400_000;
const NOW = 1_800_000_000_000;

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), output: vi.fn() };
let values: Map<string, unknown>;
let check: VmUpdateCheck | undefined;
let now: number;
let restart: ReturnType<typeof vi.fn<() => Promise<void>>>;
let checks: number;

/** A memory that all windows of the test share, as the global state of VS Code. */
const memory: VmRestartWindowDeps['memory'] = {
  get: ((key: string) => values.get(key)) as VmRestartWindowDeps['memory']['get'],
  update: async (key: string, value: unknown) => {
    values.set(key, value);
  },
};

function restartWindow(extra: Partial<VmRestartWindowDeps> = {}): VmRestartWindow {
  return new VmRestartWindow({
    logger,
    check: async () => {
      checks += 1;
      return check;
    },
    memory,
    restart,
    now: () => now,
    ...extra,
  });
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetFakeVscode();
  vi.clearAllMocks();
  values = new Map();
  now = NOW;
  checks = 0;
  restart = vi.fn(async () => undefined);
  check = { now: VM_NOW, upgrading: false, stale: [{ part: 'docker', changedAt: VM_NOW - 2 * DAY - 60 }, { part: 'containerd', changedAt: VM_NOW - 2 * DAY }] };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('VmRestartWindow', () => {
  it('shows the message once a day for all windows when a new version waits for a day, and restarts the VM on its button', async () => {
    window.showInformationMessage.mockResolvedValueOnce(VmRestartTexts.restart);
    await restartWindow().tick();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'An update of Docker Engine was installed in the VM of Devspaces 2 days ago. The VM still runs the old version until it starts again.',
      'Restart the VM…',
    );
    expect(values.get(VM_RESTART_SHOWN_KEY)).toBe(NOW);
    await settle();
    expect(restart).toHaveBeenCalledTimes(1);

    // Another window, within a day: no check in the VM and no message.
    await restartWindow().tick();
    expect(checks).toBe(1);
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
    // A day later, again.
    now = NOW + VM_RESTART_MESSAGE_MS;
    await restartWindow().tick();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(2);
    expect(values.get(VM_RESTART_SHOWN_KEY)).toBe(NOW + VM_RESTART_MESSAGE_MS);
    await settle();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('shows nothing for a VM that does not run, before a day, while the upgrade runs, and without an old version', async () => {
    const quiet = async (value: VmUpdateCheck | undefined): Promise<void> => {
      check = value;
      await restartWindow().tick();
    };
    await quiet(undefined);
    await quiet({ now: VM_NOW, upgrading: false, stale: [{ part: 'kernel', changedAt: VM_NOW - DAY + 60 }] });
    await quiet({ now: VM_NOW, upgrading: true, stale: [{ part: 'kernel', changedAt: VM_NOW - 5 * DAY }] });
    await quiet({ now: VM_NOW, upgrading: false, stale: [] });
    expect(checks).toBe(4);
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    expect(values.has(VM_RESTART_SHOWN_KEY)).toBe(false);
  });

  it('names Docker Engine and the Linux kernel, and leaves out a time that is not known', () => {
    expect(VmRestartTexts.due(['docker', 'kernel'], 1)).toBe(
      'Updates of Docker Engine and the Linux kernel were installed in the VM of Devspaces 1 day ago. The VM still runs the old versions until it starts again.',
    );
    expect(VmRestartTexts.due(['kernel'], undefined)).toBe('An update of the Linux kernel was installed in the VM of Devspaces. The VM still runs the old version until it starts again.');
    expect(VmRestartTexts.due(['containerd'], 3)).toBe('An update of Docker Engine was installed in the VM of Devspaces 3 days ago. The VM still runs the old version until it starts again.');
  });

  it('takes a time of the last message after now (a clock that went back) as none', async () => {
    values.set(VM_RESTART_SHOWN_KEY, NOW + 60_000);
    await restartWindow().tick();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
  });

  it('logs a failed check, and checks first after 10 minutes and then every hour until it ends', async () => {
    vi.useFakeTimers();
    const failing = restartWindow({
      check: async () => {
        checks += 1;
        throw new Error('the shell ended');
      },
    });
    failing.start();
    await vi.advanceTimersByTimeAsync(VM_RESTART_FIRST_TICK_MS - 1);
    expect(checks).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(checks).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith('The VM of Devspaces could not be checked for updates that wait for a new start: the shell ended');
    await vi.advanceTimersByTimeAsync(VM_RESTART_TICK_MS);
    expect(checks).toBe(2);
    failing.dispose();
    await vi.advanceTimersByTimeAsync(2 * VM_RESTART_TICK_MS);
    expect(checks).toBe(2);
  });
});
