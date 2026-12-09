// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The replacement of the VM in a window (R-VM-007): when a window checks, the time of the schedule, the next try of a
// replacement with saved data, and the messages.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('vscode', async () => (await import('./testing/fakeVscode')).fakeVscode);

import { Actions } from '../core/messages';
import { silentLogger } from '../core/ports';
import { MAX_AUTOMATIC_TRIES, NotKeptError, VmReplacementError, type ReplacementProgress, type ReplacementState, type VmReplacementOutcome, type VmReplacementStatus } from '../core/vm/vmReplacement';
import { fakeVscode, resetFakeVscode } from './testing/fakeVscode';
import {
  replacementBlock,
  VM_REPLACEMENT_FIRST_TICK_MS,
  VM_REPLACEMENT_NO_VM_MS,
  VM_REPLACEMENT_PENDING_TICK_MS,
  VM_REPLACEMENT_TICK_MS,
  VM_REPLACEMENT_UNREADABLE_RETRY_MS,
  VmReplacementTexts,
  VmReplacementWindow,
  type VmReplacementWindowDeps,
} from './vmReplacementWindow';

const { window } = fakeVscode;
const NOW = Date.UTC(2027, 5, 1, 12, 0, 0);
const MINUTE = 60_000;
const DATA = '/home/user/.nimblescape/devspaces/replacement/data.tar';

let last: number | undefined;
let due: boolean;
let vmExists: boolean;
let pending: ReplacementState | undefined;
let status: VmReplacementStatus;
/** What the replacement gives: an outcome, or an error; `visible`: it shows its progress first. */
let result: { outcome?: VmReplacementOutcome; error?: unknown; visible: boolean };
let replacement: VmReplacementWindowDeps['replacement'] & { run: Mock<VmReplacementWindowDeps['replacement']['run']>; noteCheck: Mock<(at: number) => Promise<void>>; due: Mock<() => Promise<boolean>> };
let afterReplaced: Mock<() => Promise<void>>;
let onDidChange: Mock<() => void>;
let showLog: Mock<() => void>;

function replacementWindow(now: () => number = () => NOW): VmReplacementWindow {
  return new VmReplacementWindow({
    replacement,
    logger: silentLogger,
    showLog,
    schedule: async () => ({ schedule: 60, timeZone: 'UTC' }),
    afterReplaced,
    onDidChange,
    now,
    progress: (task) => task(() => undefined, new AbortController().signal),
  });
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetFakeVscode();
  last = NOW - 61 * MINUTE;
  due = true;
  vmExists = true;
  pending = undefined;
  status = 'none';
  result = { outcome: { kind: 'replaced', from: 13, to: 14 }, visible: true };
  afterReplaced = vi.fn(async () => undefined);
  onDidChange = vi.fn();
  showLog = vi.fn();
  replacement = {
    run: vi.fn(async (progress: ReplacementProgress) => {
      const finish = async (): Promise<VmReplacementOutcome> => {
        if (result.error !== undefined) throw result.error;
        return result.outcome as VmReplacementOutcome;
      };
      return result.visible ? progress(finish) : finish();
    }),
    due: vi.fn(async () => due),
    lastCheck: vi.fn(async () => last),
    noteCheck: vi.fn(async (at: number) => {
      last = at;
    }),
    pending: vi.fn(async () => pending),
    status: vi.fn(async () => status),
    vmExists: vi.fn(async () => vmExists),
    targetRelease: 14,
    paths: { folder: '', state: '', record: '', data: DATA, lock: '', active: '' },
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('VmReplacementWindow.tick', () => {
  it('replaces the VM at the first check after a time of the schedule, and notes the check first', async () => {
    await replacementWindow().tick();
    expect(replacement.noteCheck).toHaveBeenCalledWith(NOW);
    expect(replacement.run).toHaveBeenCalledTimes(1);
    expect(afterReplaced).toHaveBeenCalledTimes(1);
    expect(onDidChange).toHaveBeenCalledTimes(1);
    expect(window.showInformationMessage).toHaveBeenCalledWith(VmReplacementTexts.replaced(13, 14));
  });

  it('waits for a time of the schedule after the last check', async () => {
    last = NOW - 30 * MINUTE;
    await replacementWindow().tick();
    expect(replacement.run).not.toHaveBeenCalled();
    expect(replacement.noteCheck).not.toHaveBeenCalled();
  });

  it('only notes the time before the first check, and after a clock that went back', async () => {
    for (const value of [undefined, NOW + MINUTE]) {
      last = value;
      replacement.noteCheck.mockClear();
      await replacementWindow().tick();
      expect(replacement.noteCheck).toHaveBeenCalledWith(NOW);
    }
    expect(replacement.run).not.toHaveBeenCalled();
  });

  it('tries again at the next check while the Monitor works, without a new time of the schedule', async () => {
    const before = last;
    result = { outcome: { kind: 'monitorRuns', from: 13, to: 14 }, visible: false };
    await replacementWindow().tick();
    expect(replacement.run).toHaveBeenCalledTimes(1);
    expect(replacement.noteCheck.mock.calls).toEqual([[NOW], [before]]);
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    result = { outcome: { kind: 'replaced', from: 13, to: 14 }, visible: true };
    await replacementWindow().tick();
    expect(replacement.run).toHaveBeenCalledTimes(2);
    expect(window.showInformationMessage).toHaveBeenCalledWith(VmReplacementTexts.replaced(13, 14));
  });

  it('writes nothing on a computer without the VM, and asks again only after 6 hours', async () => {
    vmExists = false;
    last = undefined;
    let clock = NOW;
    const checking = replacementWindow(() => clock);
    await checking.tick();
    expect(replacement.noteCheck).not.toHaveBeenCalled();
    expect(replacement.run).not.toHaveBeenCalled();
    clock += VM_REPLACEMENT_TICK_MS;
    await checking.tick();
    expect(replacement.vmExists).toHaveBeenCalledTimes(1);
    clock = NOW + VM_REPLACEMENT_NO_VM_MS;
    vmExists = true;
    await checking.tick();
    expect(replacement.vmExists).toHaveBeenCalledTimes(2);
    expect(replacement.noteCheck).toHaveBeenCalledWith(clock);
  });

  it('runs once an hour in a window while a file of the state is there that cannot be read, and shows its error with Try Again', async () => {
    status = 'pending';
    due = false;
    result = { error: new VmReplacementError(true, 'The state cannot be read: EACCES', DATA, false, true), visible: false };
    let clock = NOW;
    const checking = replacementWindow(() => clock);
    await checking.tick();
    clock += VM_REPLACEMENT_TICK_MS;
    await checking.tick();
    expect(replacement.run).toHaveBeenCalledTimes(1);
    // Once an hour, so that a dismissed message does not leave the flows waiting for good.
    clock = NOW + VM_REPLACEMENT_UNREADABLE_RETRY_MS;
    await checking.tick();
    expect(replacement.run).toHaveBeenCalledTimes(2);
    // Its message at each of these runs: it has the only Try Again.
    expect(window.showErrorMessage).toHaveBeenCalledTimes(2);
    expect(replacement.noteCheck).not.toHaveBeenCalled();
    expect(window.showErrorMessage).toHaveBeenCalledWith(VmReplacementTexts.unreadable(DATA), Actions.tryAgain, Actions.showDetails);
    // Later, saved data that waits for Try Again after the automatic tries still gets its message.
    status = 'none';
    pending = { phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, failures: 3 };
    await checking.tick();
    expect(window.showErrorMessage).toHaveBeenCalledWith(VmReplacementTexts.notFinished(DATA, false), Actions.tryAgain, Actions.showDetails);
  });

  it('asks the VM nothing while the image of the pin has no newer release than the last check found', async () => {
    due = false;
    await replacementWindow().tick();
    expect(replacement.lastCheck).not.toHaveBeenCalled();
    expect(replacement.run).not.toHaveBeenCalled();
  });

  it('goes on with saved data at once, without the schedule, and stops after the automatic tries with one message', async () => {
    last = NOW - MINUTE;
    pending = { phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, failures: 2 };
    await replacementWindow().tick();
    expect(replacement.run).toHaveBeenCalledTimes(1);
    expect(replacement.noteCheck).not.toHaveBeenCalled();

    pending = { ...pending, failures: 3 };
    replacement.run.mockClear();
    let clock = NOW;
    const shown = replacementWindow(() => clock);
    await shown.tick();
    clock += VM_REPLACEMENT_TICK_MS;
    await shown.tick();
    expect(replacement.run).not.toHaveBeenCalled();
    expect(window.showErrorMessage).toHaveBeenCalledTimes(1);
    expect(window.showErrorMessage).toHaveBeenCalledWith(VmReplacementTexts.notFinished(DATA, false), Actions.tryAgain, Actions.showDetails);
    // Again after an hour: its Try Again is the way on for the flows that wait.
    clock = NOW + VM_REPLACEMENT_UNREADABLE_RETRY_MS;
    await shown.tick();
    expect(window.showErrorMessage).toHaveBeenCalledTimes(2);
  });

  it('stops its automatic tries after its own failed runs, also when the count of failures cannot be written', async () => {
    pending = { phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, failures: 0 };
    result = { error: new VmReplacementError(true, 'the restore failed', DATA), visible: true };
    const checking = replacementWindow();
    for (let tick = 0; tick < MAX_AUTOMATIC_TRIES + 2; tick++) await checking.tick();
    expect(replacement.run).toHaveBeenCalledTimes(MAX_AUTOMATIC_TRIES);
    expect(window.showErrorMessage).toHaveBeenLastCalledWith(VmReplacementTexts.notFinished(DATA, false), Actions.tryAgain, Actions.showDetails);
  });

  it('warns without the free space, with the sizes', async () => {
    result = { outcome: { kind: 'noSpace', from: 13, to: 14, needed: 12e9, free: 3e9 }, visible: false };
    await replacementWindow().tick();
    expect(window.showWarningMessage).toHaveBeenCalledWith(VmReplacementTexts.noSpace(13, 14, 12e9, 3e9), Actions.showDetails);
    expect(VmReplacementTexts.noSpace(13, 14, 12e9, 3e9)).toContain('12.0 GB');
    expect(afterReplaced).not.toHaveBeenCalled();
  });

  it('says nothing when a devspace runs or the VM is current, unless the user asked', async () => {
    for (const outcome of [{ kind: 'devspacesRun', from: 13, to: 14 }, { kind: 'current', release: 14 }, { kind: 'busy' }] as const) {
      result = { outcome, visible: false };
      last = NOW - 61 * MINUTE;
      await replacementWindow().tick();
    }
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    result = { outcome: { kind: 'devspacesRun', from: 13, to: 14 }, visible: false };
    await replacementWindow().tryAgain();
    expect(window.showInformationMessage).toHaveBeenCalledWith(VmReplacementTexts.devspacesRun);
    // Try Again after the removal of the VM, or with a version of Devspaces without an image for this computer.
    for (const [outcome, text] of [
      [{ kind: 'notSetUp' }, VmReplacementTexts.notSetUp],
      [{ kind: 'noImage' }, VmReplacementTexts.noImage],
    ] as const) {
      result = { outcome, visible: false };
      await replacementWindow().tryAgain();
      expect(window.showInformationMessage).toHaveBeenCalledWith(text);
    }
  });

  it('only logs a failure before anything changed, and warns about one after the visible part began', async () => {
    result = { error: new VmReplacementError(false, 'the check failed'), visible: false };
    await replacementWindow().tick();
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    result = { error: new VmReplacementError(false, 'the save failed'), visible: true };
    last = NOW - 61 * MINUTE;
    await replacementWindow().tick();
    expect(window.showWarningMessage).toHaveBeenCalledWith(VmReplacementTexts.notReplaced(14), Actions.showDetails);
    expect(onDidChange).toHaveBeenCalledTimes(1);
  });

  it('shows the saved data after a failed restore, and Try Again tries once more', async () => {
    result = { error: new VmReplacementError(true, 'the restore failed', DATA), visible: true };
    pending = { phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, failures: 1 };
    window.showErrorMessage.mockResolvedValueOnce(Actions.tryAgain);
    await replacementWindow().tick();
    expect(window.showErrorMessage).toHaveBeenCalledWith(VmReplacementTexts.notFinished(DATA, true), Actions.tryAgain, Actions.showDetails);
    await settle();
    await settle();
    expect(replacement.run).toHaveBeenCalledTimes(2);
  });

  it('only logs a try that the next check repeats by itself, unless the user asked, and names why the data stays', async () => {
    result = { error: new NotKeptError('A VM was set up meanwhile. The data could not be moved: EBUSY', DATA, true), visible: true };
    pending = { phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, failures: 1 };
    await replacementWindow().tick();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    await replacementWindow().tryAgain();
    expect(window.showErrorMessage).toHaveBeenCalledWith(VmReplacementTexts.notKept(DATA, 'A VM was set up meanwhile. The data could not be moved: EBUSY'), Actions.tryAgain, Actions.showDetails);
  });

  it('names a VM that it did not set up, without Try Again', async () => {
    result = { error: new VmReplacementError(true, 'not the new VM', DATA, true), visible: true };
    await replacementWindow().tick();
    expect(window.showErrorMessage).toHaveBeenCalledWith(VmReplacementTexts.notTarget(DATA, 'not the new VM'), Actions.showDetails);
  });
});

describe('VmReplacementWindow.start', () => {
  it('checks 5 minutes after the start, then every 10 minutes, and 30 seconds after the start while saved data waits', async () => {
    vi.useFakeTimers();
    due = false;
    const checking = replacementWindow();
    checking.start();
    await vi.advanceTimersByTimeAsync(VM_REPLACEMENT_FIRST_TICK_MS - 1);
    expect(replacement.due).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(replacement.due).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(VM_REPLACEMENT_TICK_MS);
    expect(replacement.due).toHaveBeenCalledTimes(2);
    checking.dispose();
    await vi.advanceTimersByTimeAsync(VM_REPLACEMENT_TICK_MS);
    expect(replacement.due).toHaveBeenCalledTimes(2);

    pending = { phase: 'saved', from: 13, to: 14, version: 'v', startedAt: 1, failures: 0 };
    status = 'pending';
    const resuming = replacementWindow();
    resuming.start();
    await vi.advanceTimersByTimeAsync(VM_REPLACEMENT_PENDING_TICK_MS);
    expect(replacement.run).toHaveBeenCalledTimes(1);
    resuming.dispose();
  });
});

describe('replacementBlock', () => {
  it('stops a use while a replacement runs or waits, and a removal only while one runs', async () => {
    const guard = (status: VmReplacementStatus) => ({ status: async () => status });
    expect(await replacementBlock(undefined, 'use')).toBeUndefined();
    expect(await replacementBlock(guard('none'), 'use')).toBeUndefined();
    expect(await replacementBlock(guard('running'), 'use')).toBe('running');
    expect(await replacementBlock(guard('pending'), 'use')).toBe('pending');
    expect(await replacementBlock(guard('running'), 'removal')).toBe('running');
    expect(await replacementBlock(guard('pending'), 'removal')).toBeUndefined();
    expect(await replacementBlock({ status: async () => Promise.reject(new Error('unreadable')) }, 'use')).toBeUndefined();
  });
});
