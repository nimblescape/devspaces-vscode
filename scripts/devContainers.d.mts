// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

export const DEV_CONTAINERS_ID: string;
/** The tries of the installation from the Marketplace. */
export const MARKETPLACE_TRIES: number;

/** Runs the VS Code CLI `cli` with `args` and returns its exit code and its output (stdout, then stderr). */
export function runCli(cli: string, args: string[]): { status: number | null; output: string };

/**
 * The output of the VS Code CLI with --log trace, without its log entries of level trace, debug and info, but with the
 * line of each answer of an HTTP request, and for a status of 400 or more with the headers of that answer.
 */
export function requestAnswers(output: string): string;

/**
 * Installs Dev Containers into the test VS Code whose CLI is `cli` with the arguments `cliArgs`: from the VSIX file
 * `vsix`, or else from the Marketplace, MARKETPLACE_TRIES times at most. With `downloadDir` (only without `vsix`), the
 * result names the VSIX file that the CLI downloaded into that empty folder, and its version.
 */
export function installDevContainers(options: {
  cli: string;
  cliArgs: string[];
  vsix?: string;
  downloadDir?: string;
  log: { info(message: string): void; warn(message: string): void };
}): Promise<{ file: string; version: string } | undefined>;
