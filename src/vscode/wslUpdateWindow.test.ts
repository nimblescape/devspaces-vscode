// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The message that WSL on this Windows computer is too old (R-VM-011).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', async () => (await import('./testing/fakeVscode')).fakeVscode);

import { WslReleasesLimited, type WslRelease, type WslVersion } from '../core/docker/wslUpdate';
import { fakeVscode, resetFakeVscode } from './testing/fakeVscode';
import {
  WSL_UPDATE_CHECK_MS,
  WSL_UPDATE_CHECKED_KEY,
  WSL_UPDATE_FIRST_TICK_MS,
  WSL_UPDATE_LATER_KEY,
  WSL_UPDATE_LATER_MS,
  WSL_UPDATE_LIMITED_MAX_MS,
  WSL_UPDATE_LIMITED_MIN_MS,
  WSL_UPDATE_TICK_MS,
  WslUpdateTexts,
  WslUpdateWindow,
  type WslUpdateWindowDeps,
} from './wslUpdateWindow';

const { window } = fakeVscode;
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-12-22T12:00:00Z');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), output: vi.fn() };
let values: Map<string, unknown>;
let now: number;
let installed: WslVersion[];
let releases: WslRelease[];
let running: string[] | undefined;
let calls: string[];
let deps: WslUpdateWindowDeps;

const settle = async (): Promise<void> => {
  for (let index = 0; index < 5; index++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function updateWindow(extra: Partial<WslUpdateWindowDeps> = {}): WslUpdateWindow {
  return new WslUpdateWindow({ ...deps, ...extra });
}

beforeEach(() => {
  resetFakeVscode();
  vi.clearAllMocks();
  values = new Map();
  now = NOW;
  // The version before an update, then the one after it.
  installed = [[2, 6, 1]];
  releases = [
    { version: [2, 6, 3], publishedAt: NOW - 3 * DAY },
    { version: [2, 6, 2], publishedAt: NOW - 20 * DAY },
  ];
  running = ['devspaces', 'Ubuntu'];
  calls = [];
  deps = {
    logger,
    showLog: vi.fn(),
    applies: vi.fn(async () => true),
    updater: {
      installedVersion: vi.fn(async () => (installed.length > 1 ? installed.shift() : installed[0])),
      runningDistributions: vi.fn(async () => running),
      update: vi.fn(async (web: boolean) => {
        calls.push(web ? 'update --web-download' : 'update');
      }),
    },
    releases: vi.fn(async () => {
      calls.push('releases');
      return releases;
    }),
    memory: {
      get: ((key: string) => values.get(key)) as WslUpdateWindowDeps['memory']['get'],
      update: async (key: string, value: unknown) => {
        values.set(key, value);
      },
    },
    closeConnections: vi.fn(() => {
      calls.push('close');
    }),
    onDidChange: vi.fn(),
    now: () => now,
  };
  window.withProgress.mockImplementation(async (_options: unknown, task: (...args: unknown[]) => Promise<unknown>) =>
    task({ report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('WslUpdateWindow: the check', () => {
  it('shows the message when a newer release is out for 14 days, once a day for all windows', async () => {
    await updateWindow().tick();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'WSL on this computer has version 2.6.1. Version 2.6.3 has security fixes for WSL and its Linux kernel.',
      'Update WSL',
      'Later',
    );
    expect(values.get(WSL_UPDATE_CHECKED_KEY)).toBe(NOW);
    // Another window within a day: no request to GitHub.
    await updateWindow().tick();
    expect(calls).toEqual(['releases']);
    now = NOW + WSL_UPDATE_CHECK_MS;
    await updateWindow().tick();
    expect(calls).toEqual(['releases', 'releases']);
    expect(window.showInformationMessage).toHaveBeenCalledTimes(2);
  });

  it('checks nothing without the WSL distribution of Devspaces, and shows nothing for a WSL that is new enough', async () => {
    await updateWindow({ applies: async () => false }).tick();
    expect(calls).toEqual([]);
    expect(values.has(WSL_UPDATE_CHECKED_KEY)).toBe(false);
    installed = [[2, 6, 2]];
    await updateWindow().tick();
    expect(calls).toEqual(['releases']);
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('WSL 2.6.2 on this computer is up to date: no newer release of WSL is out for 14 days or longer.');
  });

  it('waits a day after a failed request to GitHub, and logs it', async () => {
    await updateWindow({ releases: async () => Promise.reject(new Error('GitHub answered … with HTTP 403.')) }).tick();
    expect(logger.warn).toHaveBeenCalledWith('Devspaces could not read the releases of WSL on GitHub, so it checks WSL again in a day: GitHub answered … with HTTP 403.');
    expect(values.get(WSL_UPDATE_CHECKED_KEY)).toBe(NOW);
    await updateWindow().tick();
    expect(calls).toEqual([]);
  });

  it('after the limit of GitHub for requests without a login, checks again after 1 to 6 hours, at random', async () => {
    const limited = (random: number) =>
      updateWindow({ random: () => random, releases: async () => (calls.push('releases'), Promise.reject(new WslReleasesLimited('GitHub answered … with HTTP 403: …'))) });
    await limited(0).tick();
    expect(logger.warn).toHaveBeenCalledWith('Devspaces could not read the releases of WSL on GitHub, so it checks WSL again in 60 minutes: GitHub answered … with HTTP 403: …');
    now = NOW + WSL_UPDATE_LIMITED_MIN_MS - 1;
    await limited(0).tick();
    expect(calls).toEqual(['releases']);
    now = NOW + WSL_UPDATE_LIMITED_MIN_MS;
    await limited(0.5).tick();
    expect(calls).toEqual(['releases', 'releases']);
    // The longest wait: 6 hours.
    now += WSL_UPDATE_LIMITED_MAX_MS - 60_000;
    await limited(0.99999).tick();
    now += WSL_UPDATE_LIMITED_MAX_MS - 60_000;
    await updateWindow().tick();
    expect(calls).toEqual(['releases', 'releases', 'releases']);
    now += 60_000;
    await updateWindow().tick();
    expect(calls).toEqual(['releases', 'releases', 'releases', 'releases']);
  });

  it('Later holds the message back for 7 days', async () => {
    window.showInformationMessage.mockResolvedValueOnce(WslUpdateTexts.later);
    await updateWindow().tick();
    await settle();
    expect(values.get(WSL_UPDATE_LATER_KEY)).toBe(NOW + WSL_UPDATE_LATER_MS);
    now = NOW + 2 * DAY;
    await updateWindow().tick();
    expect(calls).toEqual(['releases']);
    now = NOW + WSL_UPDATE_LATER_MS;
    await updateWindow().tick();
    expect(calls).toEqual(['releases', 'releases']);
    // A time of Later far ahead (a clock that went back) does not count.
    values.set(WSL_UPDATE_LATER_KEY, now + 30 * DAY);
    values.delete(WSL_UPDATE_CHECKED_KEY);
    await updateWindow().tick();
    expect(calls).toEqual(['releases', 'releases', 'releases']);
  });

  it('looks first after 10 minutes and then every hour, until the window ends', async () => {
    vi.useFakeTimers();
    let looks = 0;
    const timed = updateWindow({ applies: async () => ((looks += 1), false) });
    timed.start();
    await vi.advanceTimersByTimeAsync(WSL_UPDATE_FIRST_TICK_MS - 1);
    expect(looks).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(looks).toBe(1);
    await vi.advanceTimersByTimeAsync(WSL_UPDATE_TICK_MS);
    expect(looks).toBe(2);
    timed.dispose();
    await vi.advanceTimersByTimeAsync(3 * WSL_UPDATE_TICK_MS);
    expect(looks).toBe(2);
  });
});

describe('WslUpdateWindow: Update WSL', () => {
  it('asks first and names the running distributions, then updates from the Store and says the new version', async () => {
    // update() reads the version only after the update.
    installed = [[2, 6, 3]];
    await updateWindow().update([2, 6, 1], false);
    expect(window.showWarningMessage).toHaveBeenCalledWith(WslUpdateTexts.question, { modal: true, detail: WslUpdateTexts.questionDetail(['devspaces', 'Ubuntu']) }, WslUpdateTexts.update);
    expect(WslUpdateTexts.questionDetail(['devspaces', 'Ubuntu'])).toBe(
      'The update stops the WSL distributions that run now: devspaces, Ubuntu. The devspaces in the WSL distribution of Devspaces stop too, and their windows lose their connection. Nothing is deleted. Windows may ask for administrator rights.',
    );
    expect(calls).toEqual([]);
    window.showWarningMessage.mockResolvedValueOnce(WslUpdateTexts.update);
    await updateWindow().update([2, 6, 1], false);
    expect(calls).toEqual(['close', 'update']);
    expect(deps.onDidChange).toHaveBeenCalledTimes(1);
    await settle();
    expect(window.showInformationMessage).toHaveBeenCalledWith('WSL has version 2.6.3 now.');
  });

  it('updates without a question while no distribution runs, and asks when WSL does not tell', async () => {
    running = [];
    installed = [[2, 6, 3]];
    await updateWindow().update([2, 6, 1], false);
    expect(window.showWarningMessage).not.toHaveBeenCalled();
    expect(calls).toEqual(['close', 'update']);
    running = undefined;
    await updateWindow().update([2, 6, 1], false);
    expect(window.showWarningMessage).toHaveBeenCalledWith(WslUpdateTexts.question, { modal: true, detail: WslUpdateTexts.questionDetail(undefined) }, WslUpdateTexts.update);
  });

  it('offers the update from GitHub when the Store fails or brings no newer version', async () => {
    running = [];
    const failing = updateWindow({
      updater: {
        ...deps.updater,
        update: vi.fn(async (web: boolean) => {
          calls.push(web ? 'update --web-download' : 'update');
          if (!web) throw new Error('wsl.exe --update failed (exit code 1): The Microsoft Store is blocked.');
        }),
      },
    });
    installed = [[2, 6, 3]];
    window.showErrorMessage.mockResolvedValueOnce(WslUpdateTexts.fromGitHub);
    await failing.update([2, 6, 1], false);
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      'WSL could not be updated from the Microsoft Store. wsl.exe --update failed (exit code 1): The Microsoft Store is blocked.',
      WslUpdateTexts.fromGitHub,
      'Show details',
    );
    await settle();
    expect(calls).toEqual(['close', 'update', 'close', 'update --web-download']);
    expect(window.showInformationMessage).toHaveBeenCalledWith('WSL has version 2.6.3 now.');

    // The Store brought nothing newer.
    vi.clearAllMocks();
    installed = [[2, 6, 1]];
    await updateWindow().update([2, 6, 1], false);
    await settle();
    expect(window.showErrorMessage).toHaveBeenCalledWith('The Microsoft Store brought no newer version of WSL: WSL still has version 2.6.1.', WslUpdateTexts.fromGitHub, 'Show details');
    // From GitHub without a newer version: only the error.
    await updateWindow().update([2, 6, 1], true);
    await settle();
    expect(window.showErrorMessage).toHaveBeenLastCalledWith(WslUpdateTexts.failed, 'Show details');
  });
});
