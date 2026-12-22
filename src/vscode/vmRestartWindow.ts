// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The message that the VM of Devspaces should start again for its updates (docs/requirements.md R-VM-007). The package
// upgrade of the VM installs new versions of Docker Engine, containerd and, in the Lima VM, the kernel, which run only
// after a new start of the VM (src/core/vm/vmUpdates.ts). Most VMs stop by themselves two minutes after their last
// devspace (R-VM-004), so they soon run the new versions. A VM that runs for days keeps the old ones: each window asks
// the VM once an hour, the first time 10 minutes after its start, only while it runs and never with a start of it. When
// a new version waits for a day or longer, the window shows a message with "Restart the VM…" (VmCommands.restart), at
// most once a day for all windows of this computer (the global state of VS Code).
import type * as vscode from 'vscode';
import { errorMessage } from '../core/errors';
import type { Logger } from '../core/ports';
import { vmPartNames, vmRestartDue, type VmRestartPart, type VmUpdateCheck } from '../core/vm/vmUpdates';
import { showInformationMessage } from './notifications';

/** The first check of a window after its start. */
export const VM_RESTART_FIRST_TICK_MS = 10 * 60_000;
/** The time between two checks of a window. */
export const VM_RESTART_TICK_MS = 60 * 60_000;
const DAY_SECONDS = 24 * 60 * 60;
/** How long a new version waits in the VM before the message (the clock of the VM). */
export const VM_RESTART_WAIT_SECONDS = DAY_SECONDS;
/** The time between two messages, for all windows. */
export const VM_RESTART_MESSAGE_MS = 24 * 60 * 60_000;
/** The key in the global state: when a window showed the message last (Date.now()). */
export const VM_RESTART_SHOWN_KEY = 'vmRestartMessageShownAt';

/** "Docker Engine" for Docker Engine and containerd, "the Linux kernel" for the kernel. */
function userNames(parts: readonly VmRestartPart[]): string[] {
  const names: string[] = [];
  if (parts.includes('docker') || parts.includes('containerd')) names.push('Docker Engine');
  if (parts.includes('kernel')) names.push('the Linux kernel');
  return names;
}

/** User-visible texts of the message (plain language). */
export const VmRestartTexts = {
  /** `days`: how long the oldest new version waits; undefined when its time is not known. */
  due: (parts: readonly VmRestartPart[], days: number | undefined): string => {
    const names = userNames(parts);
    const one = names.length === 1;
    const when = days === undefined ? '' : ` ${days === 1 ? '1 day' : `${days} days`} ago`;
    return (
      `${one ? 'An update' : 'Updates'} of ${names.join(' and ')} ${one ? 'was' : 'were'} installed in the VM of Devspaces${when}. ` +
      `The VM still runs the old ${one ? 'version' : 'versions'} until it starts again.`
    );
  },
  restart: 'Restart the VM…',
} as const;

export interface VmRestartWindowDeps {
  logger: Logger;
  /** The check in the VM while it runs, without a start of it; undefined when it does not run or does not answer. */
  check: () => Promise<VmUpdateCheck | undefined>;
  /** The global state of VS Code, which all windows share. */
  memory: Pick<vscode.Memento, 'get' | 'update'>;
  /** "Restart the VM…" (VmCommands.restart). Never rejects. */
  restart: () => Promise<void>;
  /** For tests. Default: Date.now. */
  now?: () => number;
}

export class VmRestartWindow {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checking = false;
  private disposed = false;

  constructor(private readonly deps: VmRestartWindowDeps) {}

  /** The first check after VM_RESTART_FIRST_TICK_MS, then one every VM_RESTART_TICK_MS. */
  start(): void {
    this.schedule(VM_RESTART_FIRST_TICK_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }

  /** One check (see the top of this file). Never throws. */
  async tick(): Promise<void> {
    if (this.checking || this.disposed || this.shownRecently()) return;
    this.checking = true;
    try {
      const check = await this.deps.check();
      if (check === undefined || this.disposed) return;
      const due = vmRestartDue(check, VM_RESTART_WAIT_SECONDS);
      // Another window may have shown the message meanwhile.
      if (due === undefined || this.shownRecently()) return;
      await this.deps.memory.update(VM_RESTART_SHOWN_KEY, this.now());
      const days = due.since === 0 ? undefined : Math.max(1, Math.floor((check.now - due.since) / DAY_SECONDS));
      this.deps.logger.info(`The VM of Devspaces still runs the old ${vmPartNames(due.parts)}: the package upgrade of the VM installed new versions, which run after a new start of the VM.`);
      // Not awaited: the message stays until the user closes it.
      showInformationMessage(VmRestartTexts.due(due.parts, days), VmRestartTexts.restart).then(
        (choice) => (choice === VmRestartTexts.restart ? this.deps.restart() : undefined),
        (error: unknown) => this.deps.logger.error('Could not show the message.', error),
      );
    } catch (error) {
      this.deps.logger.warn(`The VM of Devspaces could not be checked for updates that wait for a new start: ${errorMessage(error)}`);
    } finally {
      this.checking = false;
    }
  }

  /** Whether a window showed the message less than VM_RESTART_MESSAGE_MS ago; a time after now (a clock that went back) does not count. */
  private shownRecently(): boolean {
    const shown = this.deps.memory.get<unknown>(VM_RESTART_SHOWN_KEY);
    const now = this.now();
    return typeof shown === 'number' && shown <= now && now - shown < VM_RESTART_MESSAGE_MS;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private schedule(delayMs: number): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(VM_RESTART_TICK_MS));
    }, delayMs);
    this.timer.unref?.();
  }
}
