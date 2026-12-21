// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// CI only (.github/workflows/ci.yml): the Dev Containers extension for the VS Code jobs of a run, from the Marketplace
// once per run (scripts/devContainers.mjs says why). Both commands download the VS Code version of VSCODE_TEST_VERSION
// (empty: stable) with @vscode/test-electron to .vscode-test/.
// - `node scripts/dev-containers.mjs fetch <file>` (the job "dev containers"): the VS Code CLI installs the newest release
//   of Dev Containers that supports that VS Code version from the Marketplace, into an extensions folder and a user data
//   folder of its own, and the VSIX file that it downloaded and whose signature it checked is copied to <file>.
// - `node scripts/dev-containers.mjs install <file>` (the job "vscode", before its tests): installs that VSIX file into
//   the extensions folder of @vscode/test-cli (.vscode-test/extensions), which then does not install Dev Containers
//   again, also not as the dependency of the extension (extensionDependencies) or of its VSIX. The attach jobs install the
//   file in test/vscode/attach/prepare.ts (DEV_CONTAINERS_VSIX).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowSlowConnects } from './connectAttempts.mjs';
import { installDevContainers, runCli } from './devContainers.mjs';

const [command, fileArgument] = process.argv.slice(2);
if (!['fetch', 'install'].includes(command) || !fileArgument) {
  console.error('Usage: node scripts/dev-containers.mjs fetch|install <file>');
  process.exit(2);
}
// The file, from the current folder of the call.
const file = path.resolve(fileArgument);

// @vscode/test-electron asks update.code.visualstudio.com for the version: each connection attempt to one address gets
// more than 250 ms (connectAttempts.mjs).
allowSlowConnects();
const root = fileURLToPath(new URL('..', import.meta.url));
// @vscode/test-electron takes its folder .vscode-test from the current folder when it loads.
process.chdir(root);
const { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } = await import('@vscode/test-electron');

/** The tries of the download of VS Code, and the wait before the second try (twice as long before the third). */
const DOWNLOAD_TRIES = 3;
const DOWNLOAD_RETRY_WAIT_MS = 10_000;

const log = {
  info: (message) => console.log(`INFO  ${message}`),
  warn: (message) => console.log(`WARN  ${message}`),
};

async function main() {
  const requested = process.env.VSCODE_TEST_VERSION || 'stable';
  let executable;
  for (let attempt = 1; executable === undefined; attempt++) {
    try {
      executable = await downloadAndUnzipVSCode(requested);
    } catch (error) {
      if (attempt >= DOWNLOAD_TRIES) throw error;
      const waitMs = DOWNLOAD_RETRY_WAIT_MS * attempt;
      log.warn(`The download of VS Code ${requested} failed (try ${attempt} of ${DOWNLOAD_TRIES}), the next try in ${waitMs / 1000} s: ${String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  if (command === 'install') {
    const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(executable);
    await installDevContainers({ cli, cliArgs, vsix: file, log });
  } else {
    // Folders of their own: the CLI downloads Dev Containers also when .vscode-test/extensions has it, and the download
    // folder has no other file.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-containers-'));
    const [cli] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
    const cliArgs = [`--extensions-dir=${path.join(work, 'extensions')}`, `--user-data-dir=${path.join(work, 'user-data')}`];
    const downloadDir = path.join(work, 'downloads');
    fs.mkdirSync(downloadDir);
    const download = await installDevContainers({ cli, cliArgs, downloadDir, log });
    if (!download) throw new Error('The installation of Dev Containers names no downloaded VSIX file.');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(download.file, file);
    const vscodeVersion = runCli(cli, [...cliArgs, '--version']).output.split(/\r?\n/)[0];
    log.info(`Dev Containers ${download.version} for VS Code ${vscodeVersion} (${requested}): ${file}`);
  }
}

// The process ends also when a program that it started still runs: after a failed try of its download,
// @vscode/test-electron leaves the `tar` of that try running, which waits for the rest of the archive forever
// (test/vscode/attach/prepare.ts ends so too).
main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
