// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The installation of the Dev Containers extension into a test VS Code. CI asks the Marketplace once per run: the job
// "dev containers" (scripts/dev-containers.mjs fetch) lets the VS Code CLI install the newest release that supports the
// VS Code version of the run, keeps the VSIX file that the CLI downloaded and whose signature it checked, and the VS Code
// jobs install that file (scripts/dev-containers.mjs install, and test/vscode/attach/prepare.ts with
// DEV_CONTAINERS_VSIX). The Marketplace answered "Extension 'ms-vscode-remote.remote-containers' not found" to one
// runner for minutes while it answered the other runners of the same run (runs 49392806648 and 50795374893, the weekly
// run "VS Code versions", where 22 jobs asked at the same time): the VS Code CLI reports "not found" when the
// Marketplace answers with a status from 400 to 499 (VS Code, extensionGalleryService.ts, queryRawGalleryExtensions).
// The tries after a failed try log the HTTP answers of the CLI (--log trace), so that the log shows that status. The
// module uses no import.meta, because scripts/build-vscode-tests.mjs bundles prepare.ts as CommonJS.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const DEV_CONTAINERS_ID = 'ms-vscode-remote.remote-containers';
/** The tries of the installation from the Marketplace: they wait 10, 20, 30 and 40 s, about 2 minutes in all. */
export const MARKETPLACE_TRIES = 5;
const RETRY_WAIT_MS = 10_000;

/**
 * Runs the VS Code CLI `cli` with `args` and returns its exit code and its output. On Windows the CLI is a .cmd file,
 * which Node.js starts only through the shell; there the command line quotes each part, so that a path with a space stays
 * one argument.
 * @param {string} cli
 * @param {string[]} args
 * @returns {{ status: number | null; output: string }}
 */
export function runCli(cli, args) {
  const result =
    process.platform === 'win32'
      ? spawnSync([cli, ...args].map((part) => `"${part}"`).join(' '), { encoding: 'utf8', shell: true })
      : spawnSync(cli, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * The output of the VS Code CLI with --log trace, without its log entries of level trace, debug and info (and their
 * values of several lines), but with the line of each answer of an HTTP request (`#<n>: <url> - end <method>
 * <status>`, or `- error` without an answer), and for a status of 400 or more with the headers of that answer, where a
 * limit of the Marketplace shows (Retry-After). Every other line stays, also those of warnings and errors.
 * @param {string} output
 * @returns {string}
 */
export function requestAnswers(output) {
  const kept = [];
  /** Inside the value of several lines of a log entry, which ends with `}` or `]` at the start of a line: keep it or not. */
  let block;
  for (const line of output.split(/\r?\n/)) {
    if (block !== undefined) {
      if (block) kept.push(line);
      if (/^[}\]]/.test(line)) block = undefined;
      continue;
    }
    const entry = /^\s*(TRACE|DEBUG|INFO|WARN|ERR)\b/.test(line);
    const opensBlock = entry && /[{[]$/.test(line.trimEnd());
    const answer = /#\d+: \S+ - (?:end \S+ (\d+)|error)/.exec(line);
    if (answer) {
      const headers = answer[1] === undefined || Number(answer[1]) >= 400;
      // Without its headers, the line keeps no opening brace.
      kept.push(opensBlock && !headers ? line.replace(/\s*\{$/, '') : line);
      if (opensBlock) block = headers;
    } else if (/^\s*(TRACE|DEBUG|INFO)\b/.test(line)) {
      if (opensBlock) block = false;
    } else {
      kept.push(line);
      if (opensBlock) block = true;
    }
  }
  return kept.join('\n');
}

/**
 * Installs Dev Containers into the test VS Code whose CLI is `cli`, with the arguments `cliArgs` (its extensions folder
 * and user data folder, as resolveCliArgsFromVSCodeExecutablePath of @vscode/test-electron gives them). With `vsix`, from
 * that VSIX file, without the Marketplace. Without it, from the Marketplace, MARKETPLACE_TRIES times at most: the VS Code
 * CLI takes the newest release that supports its VS Code version. With `downloadDir` (only without `vsix`), the CLI keeps
 * the VSIX file that it downloaded and whose signature it checked in that empty folder (--extensions-download-dir), and
 * the result names that file and its version.
 * @param {{ cli: string; cliArgs: string[]; vsix?: string; downloadDir?: string; log: { info(message: string): void; warn(message: string): void } }} options
 * @returns {Promise<{ file: string; version: string } | undefined>}
 */
export async function installDevContainers({ cli, cliArgs, vsix, downloadDir, log }) {
  if (vsix) {
    if (downloadDir) throw new Error('A download folder of Dev Containers needs the Marketplace, not a VSIX file.');
    const { status, output } = runCli(cli, [...cliArgs, '--install-extension', vsix]);
    log.info(`Dev Containers from ${vsix}: exit code ${status}\n${output}`);
    if (status !== 0) throw new Error(`The installation of Dev Containers from ${vsix} failed with exit code ${status}.`);
    return undefined;
  }
  const args = [...cliArgs, ...(downloadDir ? [`--extensions-download-dir=${downloadDir}`] : []), '--install-extension', DEV_CONTAINERS_ID];
  for (let attempt = 1; ; attempt++) {
    const traced = attempt > 1;
    const { status, output } = runCli(cli, traced ? [...args, '--log', 'trace'] : args);
    log.info(`Dev Containers from the Marketplace (try ${attempt} of ${MARKETPLACE_TRIES}): exit code ${status}\n${traced ? requestAnswers(output) : output}`);
    if (status === 0) break;
    if (attempt >= MARKETPLACE_TRIES) throw new Error(`The installation of Dev Containers from the Marketplace failed ${MARKETPLACE_TRIES} times, the last time with exit code ${status}.`);
    const waitMs = RETRY_WAIT_MS * attempt;
    log.warn(`The installation of Dev Containers from the Marketplace failed (try ${attempt} of ${MARKETPLACE_TRIES}), the next try in ${waitMs / 1000} s; it logs the HTTP answers.`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  if (!downloadDir) return undefined;
  // VS Code names a download <publisher>.<name>-<version>, with -<target platform> for a release of one platform, and
  // deletes the signature archive (.sigzip) after the check.
  const prefix = `${DEV_CONTAINERS_ID}-`;
  const files = fs.readdirSync(downloadDir).filter((name) => name.startsWith(prefix) && !name.endsWith('.sigzip'));
  if (files.length !== 1) throw new Error(`${downloadDir} has ${files.length} downloads of Dev Containers (${files.join(', ') || 'none'}), not one.`);
  return { file: path.join(downloadDir, files[0]), version: files[0].slice(prefix.length) };
}
