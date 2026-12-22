// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The check whether WSL on this Windows computer is too old (docs/requirements.md R-VM-011): WSL and the Linux kernel
// of the WSL distribution of Devspaces come from Microsoft, and the Microsoft Store updates them, unless the Store or
// its updates are blocked. Once a day, Devspaces compares the version of `wsl.exe --version` with the releases of
// microsoft/WSL on GitHub: WSL is too old when a newer release that is not a pre-release is out for 14 days or longer,
// so that the Store had time to bring it. The update is `wsl.exe --update`, or `wsl.exe --update --web-download`, which
// downloads the package from GitHub and not from the Store. The installer of WSL stops the service of WSL for an
// update that the user started, and so every WSL distribution that runs (msipackage/package.wix.in and
// WslCheckForRunningInstances of src/windows/wslinstall in microsoft/WSL). No `vscode`.
import { errorMessage } from '../errors';
import type { HttpTransport } from '../http';
import { isRecord } from '../valueChecks';
import type { ProcessRunner, RunResult } from '../ports';
import { parseWslList, wslEnv, wslText } from './dockerHost';
import { WSL_RUNNING_ARGS, WSL_RUNNING_TIMEOUT_MS } from './wslLifetime';
import { parseWslVersion, WSL_VERSION_ARGS } from './wslSetup';

/** A version of WSL: major, minor, patch (`wsl.exe --version` adds a fourth number, which the releases do not have). */
export type WslVersion = readonly [number, number, number];

/** A release of WSL on GitHub. */
export interface WslRelease {
  version: WslVersion;
  /** The time of its publication, in milliseconds since 1970. */
  publishedAt: number;
}

/** The newest releases of WSL on GitHub, without a login (60 requests an hour for each address; Devspaces asks once a day). */
export const WSL_RELEASES_URL = 'https://api.github.com/repos/microsoft/WSL/releases?per_page=30';
/** How long a newer release is out before WSL counts as too old. */
export const WSL_RELEASE_AGE_MS = 14 * 24 * 60 * 60_000;
/** `wsl.exe --update`: the package of WSL from the Microsoft Store. */
export const WSL_UPDATE_ARGS: readonly string[] = ['--update'];
/** `wsl.exe --update --web-download`: the package of WSL from GitHub, also when the Store is blocked. */
export const WSL_WEB_UPDATE_ARGS: readonly string[] = ['--update', '--web-download'];
/** The time limit of an update: its download, and the installer, which can wait for the question of Windows for administrator rights. */
export const WSL_UPDATE_TIMEOUT_MS = 30 * 60_000;
/** The time limit of `wsl.exe --version`. */
const VERSION_TIMEOUT_MS = 15_000;

/** The version of a tag of a release (`2.6.1`, also `v2.6.1`), or undefined. */
function tagVersion(tag: unknown): WslVersion | undefined {
  if (typeof tag !== 'string') return undefined;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/**
 * The releases in the answer of WSL_RELEASES_URL that are no draft and no pre-release and have a version as their tag
 * and a time of publication; undefined when the answer is no list.
 */
export function parseWslReleases(body: string): WslRelease[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const releases: WslRelease[] = [];
  for (const item of value) {
    if (!isRecord(item) || item.draft !== false || item.prerelease !== false) continue;
    const version = tagVersion(item.tag_name);
    const publishedAt = typeof item.published_at === 'string' ? Date.parse(item.published_at) : NaN;
    if (version !== undefined && Number.isFinite(publishedAt)) releases.push({ version, publishedAt });
  }
  return releases;
}

/** Negative when `a` is older than `b`, 0 when both are the same, positive when `a` is newer. */
export function compareWslVersions(a: WslVersion, b: WslVersion): number {
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/** A version as text: `2.6.1`. */
export function wslVersionText(version: WslVersion): string {
  return version.join('.');
}

/**
 * The newest release when WSL `installed` is too old: a release newer than `installed` is out for WSL_RELEASE_AGE_MS
 * or longer at `now`. Undefined when WSL is not too old.
 */
export function wslUpdateDue(installed: WslVersion, releases: readonly WslRelease[], now: number): WslRelease | undefined {
  const newer = releases.filter((release) => compareWslVersions(release.version, installed) > 0);
  if (!newer.some((release) => release.publishedAt <= now && now - release.publishedAt >= WSL_RELEASE_AGE_MS)) return undefined;
  return newer.reduce((newest, release) => (compareWslVersions(release.version, newest.version) > 0 ? release : newest));
}

/**
 * The error of fetchWslReleases when GitHub refuses the request for its limit of requests without a login (HTTP 403 or
 * 429): 60 an hour for each address, which many computers behind one address share, for example in a school.
 */
export class WslReleasesLimited extends Error {}

/**
 * The releases of WSL on GitHub (WSL_RELEASES_URL). Throws WslReleasesLimited at the limit of GitHub, else an Error with
 * the reason when GitHub does not give them.
 */
export async function fetchWslReleases(transport: HttpTransport, signal?: AbortSignal): Promise<WslRelease[]> {
  const response = await transport.request({ method: 'GET', url: WSL_RELEASES_URL, headers: { Accept: 'application/vnd.github+json' }, maxBodyBytes: 4 * 1024 * 1024 }, signal);
  if (response.status === 403 || response.status === 429) {
    throw new WslReleasesLimited(`GitHub answered ${WSL_RELEASES_URL} with HTTP ${response.status}: the requests without a login from this network reached the limit of GitHub.`);
  }
  if (response.status !== 200) throw new Error(`GitHub answered ${WSL_RELEASES_URL} with HTTP ${response.status}.`);
  const releases = parseWslReleases(response.body);
  if (releases === undefined) throw new Error(`GitHub answered ${WSL_RELEASES_URL} with no list of releases.`);
  return releases;
}

export interface WslUpdaterDeps {
  runner: Pick<ProcessRunner, 'run'>;
  /** The path of `wsl.exe` (findExecutable), or undefined. */
  wslPath: () => string | undefined;
  env: NodeJS.ProcessEnv;
}

/** The calls of `wsl.exe` for the check and the update of WSL itself (WSL_UTF8=1). */
export class WslUpdater {
  constructor(private readonly deps: WslUpdaterDeps) {}

  /** The version of WSL (`wsl.exe --version`); undefined without `wsl.exe`, or when it gives none (an older WSL). Never rejects. */
  async installedVersion(signal?: AbortSignal): Promise<WslVersion | undefined> {
    try {
      const result = await this.run(WSL_VERSION_ARGS, VERSION_TIMEOUT_MS, signal);
      return result !== undefined && result.exitCode === 0 ? parseWslVersion(result.stdout) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The names of the WSL distributions that run now; undefined when WSL does not tell. Never rejects. */
  async runningDistributions(signal?: AbortSignal): Promise<string[] | undefined> {
    try {
      const result = await this.run(WSL_RUNNING_ARGS, WSL_RUNNING_TIMEOUT_MS, signal);
      return result !== undefined && result.exitCode === 0 && !result.timedOut ? parseWslList(result.stdout) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * `wsl.exe --update`, from GitHub with `web`. Throws an Error with the output of `wsl.exe` when it fails or does not
   * end within WSL_UPDATE_TIMEOUT_MS.
   */
  async update(web: boolean, signal?: AbortSignal): Promise<void> {
    const args = web ? WSL_WEB_UPDATE_ARGS : WSL_UPDATE_ARGS;
    const result = await this.run(args, WSL_UPDATE_TIMEOUT_MS, signal);
    if (result === undefined) throw new Error('wsl.exe was not found.');
    if (result.exitCode !== 0 || result.timedOut) {
      const output = wslText(`${result.stderr}\n${result.stdout}`).trim();
      const end = result.timedOut ? `no end within ${WSL_UPDATE_TIMEOUT_MS / 60_000} minutes` : `exit code ${result.exitCode}`;
      throw new Error(`wsl.exe ${args.join(' ')} failed (${end})${output === '' ? '.' : `: ${output}`}`);
    }
  }

  private async run(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<RunResult | undefined> {
    const wsl = this.deps.wslPath();
    if (wsl === undefined) return undefined;
    try {
      return await this.deps.runner.run(wsl, args, { env: wslEnv(this.deps.env), timeoutMs, signal });
    } catch (error) {
      throw new Error(`wsl.exe could not be started: ${errorMessage(error)}`, { cause: error });
    }
  }
}
