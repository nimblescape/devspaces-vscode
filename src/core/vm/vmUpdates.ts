// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The updates of the VM of Devspaces that take effect only after a new start of the VM (docs/requirements.md R-VM-007).
// The package upgrade of the VM (vm/rootfs/usr/lib/devspaces/upgrade) installs new versions of Docker Engine, of
// containerd and, in the Lima VM, of the kernel, but no service starts again during it: the old Docker Engine and the old
// containerd go on until the next start of the VM, and so does the old kernel. So the setup of a new VM runs the upgrade
// at once and starts the VM again when the upgrade installed one of them (VM_SETUP_UPGRADE_SCRIPT, upgradeNewVm), and
// each window asks a VM that runs whether it still runs a version that the upgrade replaced (VM_UPDATE_CHECK_SCRIPT,
// src/vscode/vmRestartWindow.ts). Both scripts run as root in the VM, the same in WSL and in Lima, and come with each
// call: the files of the image reach only a new VM. No `vscode`.
import { errorMessage } from '../errors';
import { usageShellCommand } from '../hosts/usageScript';
import { abortError, isAbortError, type Logger, type RunResult } from '../ports';

/** A part of the VM whose new version runs only after a new start of the VM. */
export type VmRestartPart = 'docker' | 'containerd' | 'kernel';

const PARTS: readonly VmRestartPart[] = ['docker', 'containerd', 'kernel'];

/** What VM_UPDATE_CHECK_SCRIPT found in a VM that runs. */
export interface VmUpdateCheck {
  /** The clock of the VM, in seconds since 1970. */
  now: number;
  /** Whether the package upgrade runs now (the service devspaces-upgrade): a new start of the VM waits for its end. */
  upgrading: boolean;
  /**
   * Each part that runs a version that the package upgrade replaced, with the time when its new file came (the clock of
   * the VM, in seconds since 1970; 0 when it cannot be read).
   */
  stale: { part: VmRestartPart; changedAt: number }[];
}

/**
 * The check (as root in the VM): one line `now <seconds>`, one line `upgrade <ActiveState of devspaces-upgrade.service>`,
 * and one line `<part> <0|1> <seconds>` for Docker Engine, containerd and, where the VM has its own kernel (Lima; WSL
 * runs the kernel of Microsoft, and the .wsl file has no /boot), the kernel. 1 means the part runs an old version: the
 * program of the service is a file that was replaced since its start (`/proc/<pid>/exe` ends with " (deleted)"), or the
 * kernel that runs is not the one of /boot/vmlinuz, which GRUB starts. The seconds are the change time (ctime) of the
 * new file: dpkg gives the file the time of the package, but the change time is that of its installation.
 */
export const VM_UPDATE_CHECK_SCRIPT = [
  'stale() {',
  '  pid=$(systemctl show -p MainPID --value "$1" 2>/dev/null)',
  "  case \"$pid\" in ''|0|*[!0-9]*) echo 0; return ;; esac",
  "  case \"$(readlink \"/proc/$pid/exe\" 2>/dev/null)\" in *' (deleted)') echo 1 ;; *) echo 0 ;; esac",
  '}',
  'changed() { stat -c %Z "$1" 2>/dev/null || echo 0; }',
  'echo "now $(date +%s)"',
  'echo "upgrade $(systemctl show -p ActiveState --value devspaces-upgrade.service 2>/dev/null)"',
  'echo "docker $(stale docker.service) $(changed /usr/bin/dockerd)"',
  'echo "containerd $(stale containerd.service) $(changed /usr/bin/containerd)"',
  'if [ -L /boot/vmlinuz ]; then',
  '  target=$(readlink /boot/vmlinuz)',
  '  target=${target##*/}',
  '  if [ "${target#vmlinuz-}" = "$(uname -r)" ]; then old=0; else old=1; fi',
  '  echo "kernel $old $(changed "/boot/$target")"',
  'fi',
  '',
].join('\n');

/**
 * The step of the setup of a new VM: the package upgrade of the VM now, as root in the VM. `systemctl start` waits for
 * the run of the service that the timer may have started a minute after the start of the VM, or starts one; the script of
 * the upgrade decides whether it is due (an image whose build is 20 hours old). Lines `started <exit code of systemctl>`
 * and `journal <line>` (the last lines of the service in the journal) come before the lines of VM_UPDATE_CHECK_SCRIPT.
 */
export const VM_SETUP_UPGRADE_SCRIPT = [
  'systemctl start devspaces-upgrade.service > /dev/null 2>&1',
  'echo "started $?"',
  "journalctl -u devspaces-upgrade.service -b -n 3 -o cat --no-pager 2>/dev/null | sed 's/^/journal /'",
  VM_UPDATE_CHECK_SCRIPT,
].join('\n');

/** The time limit of the package upgrade in the setup of a new VM. After it, the upgrade goes on in the VM. */
export const VM_SETUP_UPGRADE_TIMEOUT_MS = 15 * 60_000;
/** The time limit of VM_UPDATE_CHECK_SCRIPT in a VM that runs. */
export const VM_UPDATE_CHECK_TIMEOUT_MS = 60_000;

/** The ActiveState values of a service that runs. A oneshot service is `activating` while its script runs. */
const RUNNING_STATES = new Set(['active', 'activating', 'deactivating', 'reloading']);

/** A number of seconds (or an exit code) of the scripts: digits only. */
function wholeNumber(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** The answer of VM_SETUP_UPGRADE_SCRIPT: the check, the exit code of `systemctl start`, and the lines of the journal. */
export interface VmSetupUpgrade {
  check: VmUpdateCheck | undefined;
  started: number | undefined;
  journal: string[];
}

/** The answer of VM_SETUP_UPGRADE_SCRIPT (or of VM_UPDATE_CHECK_SCRIPT, without `started` and `journal`). */
export function parseVmSetupUpgrade(stdout: string): VmSetupUpgrade {
  const journal: string[] = [];
  const checkLines: string[] = [];
  let started: number | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('journal ')) journal.push(line.slice('journal '.length));
    else if (line.startsWith('started ')) started = wholeNumber(line.slice('started '.length).trim());
    else checkLines.push(line);
  }
  return { check: parseVmUpdateCheck(checkLines.join('\n')), started, journal };
}

/** The answer of VM_UPDATE_CHECK_SCRIPT; undefined when it is not one (for example a VM without systemd). */
export function parseVmUpdateCheck(stdout: string): VmUpdateCheck | undefined {
  let now: number | undefined;
  let upgrade: string | undefined;
  const stale: VmUpdateCheck['stale'] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const [key, ...values] = line.trim().split(/\s+/);
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (key === 'now') {
      now = wholeNumber(values[0]);
      if (now === undefined || values.length !== 1) return undefined;
    } else if (key === 'upgrade') {
      // Empty when systemctl does not answer.
      upgrade = values[0] ?? '';
      if (values.length > 1) return undefined;
    } else if ((PARTS as readonly string[]).includes(key)) {
      const changedAt = wholeNumber(values[1]);
      if (values.length !== 2 || (values[0] !== '0' && values[0] !== '1') || changedAt === undefined) return undefined;
      if (values[0] === '1') stale.push({ part: key as VmRestartPart, changedAt });
    } else {
      return undefined;
    }
  }
  if (now === undefined || upgrade === undefined || !seen.has('docker') || !seen.has('containerd')) return undefined;
  return { now, upgrading: RUNNING_STATES.has(upgrade), stale };
}

/** The parts that wait for a new start of the VM, and the time of the oldest of their new files (the clock of the VM). */
export interface VmRestartDue {
  parts: VmRestartPart[];
  since: number;
}

/**
 * The parts of `check` that wait for a new start of the VM, when the oldest of them waits for `minSeconds` or longer
 * and no package upgrade runs; else undefined. A time after the clock of the VM (a clock that went back) never counts.
 */
export function vmRestartDue(check: VmUpdateCheck, minSeconds: number): VmRestartDue | undefined {
  if (check.upgrading || check.stale.length === 0) return undefined;
  const since = Math.min(...check.stale.map((item) => item.changedAt));
  if (since > check.now || check.now - since < minSeconds) return undefined;
  return { parts: check.stale.map((item) => item.part), since };
}

/** The names of `parts` for the log. */
export function vmPartNames(parts: readonly VmRestartPart[]): string {
  const names = parts.map((part) => (part === 'docker' ? 'Docker Engine' : part === 'containerd' ? 'containerd' : 'the kernel'));
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * The step of the setup of a new VM (LimaSetup.setUp, WslSetup.setUp), after Docker answered: runs the package upgrade
 * of the VM (VM_SETUP_UPGRADE_SCRIPT with `run`, as root in the VM, within VM_SETUP_UPGRADE_TIMEOUT_MS) and returns the
 * parts that the setup must start again (a new start of the VM); none while the upgrade still runs (it goes on in the VM,
 * and its new versions run after the next start). Never throws but an AbortError when `signal` aborts: a failure is
 * logged, and the setup goes on with the VM as it is.
 */
export async function upgradeNewVm(run: (script: string, timeoutMs: number) => Promise<RunResult>, logger: Logger, signal?: AbortSignal): Promise<VmRestartPart[]> {
  let result: RunResult;
  try {
    result = await run(VM_SETUP_UPGRADE_SCRIPT, VM_SETUP_UPGRADE_TIMEOUT_MS);
  } catch (error) {
    if (isAbortError(error) || signal?.aborted === true) throw abortError();
    logger.warn(`The package upgrade of the new VM of Devspaces could not run: ${errorMessage(error)}`);
    return [];
  }
  if (signal?.aborted === true) throw abortError();
  const { check, started, journal } = parseVmSetupUpgrade(result.stdout);
  const lines = journal.length > 0 ? ` The service devspaces-upgrade wrote: ${journal.join(' | ')}` : '';
  if (result.timedOut) {
    logger.warn(`The package upgrade of the new VM of Devspaces did not end within ${VM_SETUP_UPGRADE_TIMEOUT_MS / 60_000} minutes. It goes on in the VM, and its new versions run after the next start of the VM.`);
    return [];
  }
  if (result.exitCode !== 0 || check === undefined) {
    const detail = `${result.stderr}${result.stdout}`.trim() || `exit code ${result.exitCode}`;
    logger.warn(`The package upgrade of the new VM of Devspaces could not be checked: ${detail}`);
    return [];
  }
  if (started === 0) logger.info(`The package upgrade of the new VM of Devspaces ended.${lines}`);
  else logger.warn(`The package upgrade of the new VM of Devspaces failed (systemctl start: exit code ${started ?? 'unknown'}). It tries again in the VM after 6 hours.${lines}`);
  if (check.upgrading) {
    logger.info('The package upgrade still runs in the new VM of Devspaces. Its new versions run after the next start of the VM.');
    return [];
  }
  return check.stale.map((item) => item.part);
}

export interface VmUpdateCheckDeps {
  /** A line on the shared shell of the VM (RemoteShells.run of its host); undefined when it did not run. */
  run: (command: string, options: { timeoutMs: number; login?: boolean; relogin?: boolean }) => Promise<RunResult | undefined>;
  /** Whether the VM runs now, read without a start of it (the state of the VM). */
  running: () => Promise<boolean>;
  logger: Logger;
}

/**
 * VM_UPDATE_CHECK_SCRIPT on the shared shell of the VM, which never starts the VM (R-VM-004), as the utilization page
 * reads it: on the shell that is open without a login; else, only when the VM runs, with one login and no second one
 * after a shell that closed meanwhile (a stop of the VM). Undefined when the VM does not run, and when the answer is no
 * check (logged). Never throws.
 */
export async function readVmUpdateCheck(deps: VmUpdateCheckDeps): Promise<VmUpdateCheck | undefined> {
  try {
    const command = usageShellCommand(VM_UPDATE_CHECK_SCRIPT);
    let result = await deps.run(command, { timeoutMs: VM_UPDATE_CHECK_TIMEOUT_MS, login: false });
    if (result === undefined) {
      if (!(await deps.running())) return undefined;
      result = await deps.run(command, { timeoutMs: VM_UPDATE_CHECK_TIMEOUT_MS, relogin: false });
    }
    if (result === undefined) return undefined;
    const check = result.exitCode === 0 ? parseVmUpdateCheck(result.stdout) : undefined;
    if (check === undefined) {
      const detail = result.timedOut ? 'it did not answer in time' : `${result.stderr}${result.stdout}`.trim() || `exit code ${result.exitCode}`;
      deps.logger.warn(`The VM of Devspaces could not be checked for updates that wait for a new start: ${detail}`);
    }
    return check;
  } catch (error) {
    deps.logger.warn(`The VM of Devspaces could not be checked for updates that wait for a new start: ${errorMessage(error)}`);
    return undefined;
  }
}
