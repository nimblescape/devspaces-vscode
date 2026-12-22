// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

import { describe, expect, it, vi } from 'vitest';
import type { HttpRequest } from '../http';
import type { RunOptions, RunResult } from '../ports';
import {
  WSL_RELEASE_AGE_MS,
  WSL_RELEASES_URL,
  WSL_UPDATE_ARGS,
  WSL_UPDATE_TIMEOUT_MS,
  WSL_WEB_UPDATE_ARGS,
  WslReleasesLimited,
  WslUpdater,
  compareWslVersions,
  fetchWslReleases,
  parseWslReleases,
  wslUpdateDue,
  type WslRelease,
} from './wslUpdate';

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-12-22T12:00:00Z');
const WSL = 'C:\\Program Files\\WSL\\wsl.exe';

function release(tag: string, published: string, extra: Record<string, unknown> = {}) {
  return { tag_name: tag, draft: false, prerelease: false, published_at: published, ...extra };
}

function result(stdout: string, overrides: Partial<RunResult> = {}): RunResult {
  return { exitCode: 0, stdout, stderr: '', timedOut: false, ...overrides };
}

/** The output of an older wsl.exe in UTF-16 (little endian), read as UTF-8: a NUL after each character. */
function utf16(text: string): string {
  return Buffer.from(text, 'utf16le').toString('utf8');
}

describe('the releases of WSL on GitHub (R-VM-011)', () => {
  it('takes the releases that are no draft and no pre-release, with a version as their tag', () => {
    const body = JSON.stringify([
      release('2.7.0', '2026-12-18T17:00:00Z', { prerelease: true }),
      release('2.6.3', '2026-12-01T10:00:00Z'),
      release('v2.6.2', '2026-11-10T10:00:00Z'),
      release('2.6.1', '2026-10-01T10:00:00Z', { draft: true }),
      release('nightly', '2026-10-01T10:00:00Z'),
      release('2.5.9', 'not a time'),
      'not a release',
    ]);
    expect(parseWslReleases(body)).toEqual([
      { version: [2, 6, 3], publishedAt: Date.parse('2026-12-01T10:00:00Z') },
      { version: [2, 6, 2], publishedAt: Date.parse('2026-11-10T10:00:00Z') },
    ]);
    expect(parseWslReleases('{"message":"API rate limit exceeded"}')).toBeUndefined();
    expect(parseWslReleases('<html>')).toBeUndefined();
  });

  it('is due when a newer release is out for 14 days, and names the newest release', () => {
    const releases: WslRelease[] = [
      { version: [2, 6, 3], publishedAt: NOW - 3 * DAY },
      { version: [2, 6, 2], publishedAt: NOW - WSL_RELEASE_AGE_MS },
      { version: [2, 5, 10], publishedAt: NOW - 60 * DAY },
    ];
    expect(wslUpdateDue([2, 6, 1], releases, NOW)?.version).toEqual([2, 6, 3]);
    expect(wslUpdateDue([2, 6, 2], releases, NOW)).toBeUndefined();
    expect(wslUpdateDue([2, 6, 3], releases, NOW)).toBeUndefined();
    expect(wslUpdateDue([2, 7, 0], releases, NOW)).toBeUndefined();
    // A release a minute younger than 14 days does not count yet, and a time after now never counts.
    expect(wslUpdateDue([2, 6, 1], [{ version: [2, 6, 2], publishedAt: NOW - WSL_RELEASE_AGE_MS + 60_000 }], NOW)).toBeUndefined();
    expect(wslUpdateDue([2, 6, 1], [{ version: [2, 6, 2], publishedAt: NOW + WSL_RELEASE_AGE_MS }], NOW + 1)).toBeUndefined();
    expect(wslUpdateDue([2, 6, 1], [], NOW)).toBeUndefined();
    expect(compareWslVersions([2, 10, 0], [2, 9, 9])).toBeGreaterThan(0);
    expect(compareWslVersions([2, 6, 1], [2, 6, 1])).toBe(0);
  });

  it('asks GitHub without a login and refuses an answer without releases', async () => {
    const requests: HttpRequest[] = [];
    const answer = { status: 200, headers: {}, body: JSON.stringify([release('2.6.3', '2026-12-01T10:00:00Z')]) };
    const transport = { request: vi.fn(async (request: HttpRequest) => (requests.push(request), answer)) };
    await expect(fetchWslReleases(transport)).resolves.toEqual([{ version: [2, 6, 3], publishedAt: Date.parse('2026-12-01T10:00:00Z') }]);
    expect(requests[0]).toMatchObject({ method: 'GET', url: WSL_RELEASES_URL, headers: { Accept: 'application/vnd.github+json' } });
    expect(requests[0].headers).not.toHaveProperty('Authorization');
    answer.status = 500;
    await expect(fetchWslReleases(transport)).rejects.toThrow(`GitHub answered ${WSL_RELEASES_URL} with HTTP 500.`);
    answer.status = 403;
    await expect(fetchWslReleases(transport)).rejects.toThrow(WslReleasesLimited);
    answer.status = 429;
    await expect(fetchWslReleases(transport)).rejects.toThrow('with HTTP 429: the requests without a login from this network reached the limit of GitHub.');
    answer.status = 200;
    answer.body = '{}';
    await expect(fetchWslReleases(transport)).rejects.toThrow('with no list of releases');
  });
});

describe('WslUpdater', () => {
  /** `wslPath` null: no wsl.exe. */
  function updater(answer: (args: readonly string[], options?: RunOptions) => RunResult | Error, wslPath: string | null = WSL) {
    const calls: { args: readonly string[]; options?: RunOptions }[] = [];
    const runner = {
      run: vi.fn(async (_file: string, args: readonly string[], options?: RunOptions) => {
        calls.push({ args, options });
        const value = answer(args, options);
        if (value instanceof Error) throw value;
        return value;
      }),
    };
    return { calls, updater: new WslUpdater({ runner, wslPath: () => wslPath ?? undefined, env: {} }) };
  }

  it('reads the version of WSL, also from an older wsl.exe in UTF-16 and in another language', async () => {
    expect(await updater(() => result('WSL version: 2.6.1.0\nKernel version: 6.6.87.2-1\n')).updater.installedVersion()).toEqual([2, 6, 1]);
    expect(await updater(() => result(utf16('WSL-Version: 2.4.13.0\r\nKernelversion: 5.15.167.4-1\r\n'))).updater.installedVersion()).toEqual([2, 4, 13]);
    expect(await updater(() => result('', { exitCode: 1 })).updater.installedVersion()).toBeUndefined();
    expect(await updater(() => new Error('spawn EACCES')).updater.installedVersion()).toBeUndefined();
    expect(await updater(() => result('WSL version: 2.6.1.0'), null).updater.installedVersion()).toBeUndefined();
  });

  it('lists the running distributions, none, or undefined when WSL does not tell', async () => {
    const { updater: running, calls } = updater(() => result(utf16('devspaces\r\nUbuntu\r\n')));
    expect(await running.runningDistributions()).toEqual(['devspaces', 'Ubuntu']);
    expect(calls[0].args).toEqual(['--list', '--running', '--quiet']);
    expect(calls[0].options?.env?.WSL_UTF8).toBe('1');
    expect(await updater(() => result('')).updater.runningDistributions()).toEqual([]);
    expect(await updater(() => result('', { exitCode: null, timedOut: true })).updater.runningDistributions()).toBeUndefined();
  });

  it('updates from the Store or from GitHub within its time limit, and names the output of a failure', async () => {
    const { updater: ok, calls } = updater(() => result('Installing: Windows Subsystem for Linux\n'));
    await ok.update(false);
    await ok.update(true);
    expect(calls.map((call) => [call.args, call.options?.timeoutMs])).toEqual([
      [WSL_UPDATE_ARGS, WSL_UPDATE_TIMEOUT_MS],
      [WSL_WEB_UPDATE_ARGS, WSL_UPDATE_TIMEOUT_MS],
    ]);
    await expect(updater(() => result('', { exitCode: 1, stderr: utf16('The service cannot be started.') })).updater.update(false)).rejects.toThrow(
      'wsl.exe --update failed (exit code 1): The service cannot be started.',
    );
    await expect(updater(() => result('', { exitCode: null, timedOut: true })).updater.update(true)).rejects.toThrow('wsl.exe --update --web-download failed (no end within 30 minutes).');
    await expect(updater(() => result(''), null).updater.update(false)).rejects.toThrow('wsl.exe was not found.');
  });
});
