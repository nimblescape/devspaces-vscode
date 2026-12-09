// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The replacement of the VM of Devspaces in a window (docs/requirements.md R-VM-007): every window checks every 10
// minutes, the first time 5 minutes after its start, whether the image of this version of Devspaces has a newer release
// of Debian than the VM had at the last check. Then, at the first check after a time of devspaces.cacheUpdateSchedule,
// one window (the lock of the replacement) checks the VM and replaces it when no devspace runs there
// (src/core/vm/vmReplacement.ts). A replacement whose data is saved, but not in the new VM yet, goes on at the next
// check, at most MAX_AUTOMATIC_TRIES times; then only Try Again of its message goes on. The window shows a progress
// notification only while the replacement changes something, and a message at its end. No question: the schedule is
// the time that the user chose for the work of Devspaces in the background.
import { errorMessage } from '../core/errors';
import { Actions } from '../core/messages';
import { isAbortError, type Logger } from '../core/ports';
import { cacheRunDue, DEFAULT_CACHE_UPDATE_SCHEDULE, parseCacheSchedule, type CacheSchedule } from '../core/remoteMonitor/cacheSettings';
import {
  MAX_AUTOMATIC_TRIES,
  NotKeptError,
  VmReplacementError,
  type ReplacementProgress,
  type VmReplacement,
  type VmReplacementGuard,
  type VmReplacementOutcome,
  type VmReplacementStatus,
  type VmReplacementStep,
} from '../core/vm/vmReplacement';
import { showErrorMessage, showInformationMessage, showWarningMessage } from './notifications';
import { withNotificationProgress } from './progress';

/** The time between two checks of a window. */
export const VM_REPLACEMENT_TICK_MS = 10 * 60_000;
/** The first check of a window after its start. */
export const VM_REPLACEMENT_FIRST_TICK_MS = 5 * 60_000;
/** The first check of a window after its start while a replacement waits with saved data. */
export const VM_REPLACEMENT_PENDING_TICK_MS = 30_000;
/**
 * The time between two runs of a window for a file of the state that cannot be read or is damaged (each shows its error),
 * and between two messages that the replacement waits for Try Again.
 */
export const VM_REPLACEMENT_UNREADABLE_RETRY_MS = 60 * 60_000;
/** After an answer that the VM does not exist, the time until a window asks again (on Windows each answer runs wsl.exe). */
export const VM_REPLACEMENT_NO_VM_MS = 6 * 60 * 60_000;

/** A size in GB with one decimal. */
function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** A share in percent, at most 99 until the step ends (the size of the data before the save is only an estimate). */
function percent(part: number, total: number | undefined): string {
  if (total === undefined || total <= 0) return '';
  return `: ${Math.min(99, Math.floor((part / total) * 100))} %`;
}

/** User-visible texts of the replacement of the VM (plain language). */
export const VmReplacementTexts = {
  title: 'Replacing the VM of Devspaces with a new VM…',
  step: (step: VmReplacementStep): string => {
    switch (step.kind) {
      case 'download':
        return `Downloading the image of the new VM${percent(step.received, step.total)}.`;
      case 'save':
        return `Saving the data of the old VM${percent(step.bytes, step.total)}.`;
      case 'remove':
        return 'Removing the old VM.';
      case 'create':
        return 'Setting up the new VM.';
      case 'restore':
        return `Putting the data into the new VM${percent(step.bytes, step.total)}.`;
    }
  },
  replaced: (from: number, to: number) =>
    `The VM of Devspaces runs Debian ${to} now. Devspaces replaced the VM with Debian ${from} by a new VM and moved your devspaces, images and volumes into it.`,
  noSpace: (from: number, to: number, needed: number, free: number) =>
    `The VM of Devspaces stays on Debian ${from} for now. Its replacement by a new VM with Debian ${to} needs ${gigabytes(needed)} of free space on this computer, and ${gigabytes(free)} are free. Devspaces tries again at the next time of the update schedule.`,
  notReplaced: (to: number | undefined) =>
    `The VM of Devspaces could not be replaced by a new VM${to === undefined ? '' : ` with Debian ${to}`}. It stays as it is, with all your devspaces. Devspaces tries again at the next time of the update schedule.`,
  notFinished: (file: string, again: boolean) =>
    `The new VM of Devspaces could not get the data of the old VM. Your devspaces, images and volumes are saved in ${file}. ${again ? 'Devspaces tries again in 10 minutes.' : 'Devspaces does not try again by itself.'}`,
  /** `reason`: the message of the error (why the data cannot go into the VM, and why it could not be moved). */
  notKept: (file: string, reason: string) =>
    `Devspaces cannot put the saved data of the old VM into the VM of Devspaces. ${reason} The data stays in ${file}, and Try Again moves it to a file of its own.`,
  unreadable: (file: string) =>
    `Devspaces cannot read the state of the replacement of its VM now, so it changed nothing. The saved data of your devspaces stays in ${file}. Try Again goes on with it; the log shows why the state cannot be read.`,
  /** `reason`: the message of the error (for example a VM that was set up while the replacement waited). */
  notTarget: (file: string, reason: string) =>
    `Devspaces did not put the saved data of the old VM into the VM of Devspaces, and the replacement has ended. ${reason} The data stays in ${file}.`,
  devspacesRun: 'A devspace runs in the VM of Devspaces, so Devspaces replaces the VM at a later time of the update schedule.',
  monitorRuns: 'The Monitor of Devspaces works in the VM now, so Devspaces replaces the VM when the Monitor has ended.',
  current: 'The VM of Devspaces has the release of Debian of this version of Devspaces.',
  notSetUp: 'The VM of Devspaces is not set up on this computer, so Devspaces has no VM to replace.',
  noImage: 'This version of Devspaces has no image of a VM for this computer, so the VM of Devspaces stays as it is.',
  /** Another flow while the replacement runs, or waits with saved data. */
  blocked: (status: Exclude<VmReplacementStatus, 'none'>) =>
    status === 'running'
      ? 'Devspaces is replacing its VM with a new VM now. Try again when that has ended.'
      : `The replacement of the VM of Devspaces has not ended: the new VM does not have the data of your devspaces yet. Devspaces tries again by itself, at most ${MAX_AUTOMATIC_TRIES} times, and then with Try Again of its error message, which comes again every hour; the log shows the details.`,
} as const;

/**
 * The status of the replacement that stops a flow of the user, or undefined: `use` (a setup, a Start, a Rebuild, "Update
 * All Images Now", a start or a stop of the VM) waits while a replacement runs or waits with saved data; `removal` (a
 * removal of the VM, whose question says that every devspace there goes) waits only while one runs. Never throws.
 */
export async function replacementBlock(guard: Pick<VmReplacementGuard, 'status'> | undefined, flow: 'use' | 'removal'): Promise<Exclude<VmReplacementStatus, 'none'> | undefined> {
  if (guard === undefined) return undefined;
  const status = await guard.status().catch((): VmReplacementStatus => 'none');
  if (status === 'none' || (flow === 'removal' && status === 'pending')) return undefined;
  return status;
}

export interface VmReplacementWindowDeps {
  replacement: Pick<VmReplacement, 'run' | 'due' | 'lastCheck' | 'noteCheck' | 'pending' | 'status' | 'vmExists' | 'targetRelease' | 'paths'>;
  logger: Logger;
  showLog: () => void;
  /** devspaces.cacheUpdateSchedule and the time zone of this computer (monitorSettings.forOpen). */
  schedule: () => Promise<{ schedule: unknown; timeZone: string }>;
  /**
   * After a replacement: the new VM is the VM of Devspaces (the Docker context of the setting createDockerContext and
   * the scheduled task follow it). Never rejects.
   */
  afterReplaced: () => Promise<void>;
  /** The VM changed (the view "Docker Hosts" and the pages read it again). */
  onDidChange: () => void;
  /** For tests. Default: Date.now. */
  now?: () => number;
  /** For tests. Default: a progress notification of VS Code. */
  progress?: ReplacementProgress;
}

/** Why a replacement runs: a time of the schedule, a replacement with saved data, or Try Again of the user. */
type RunReason = 'schedule' | 'pending' | 'user';

export class VmReplacementWindow {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private disposed = false;
  /** Aborts the download of the image when the window ends. */
  private readonly abort = new AbortController();
  /** When the message that the replacement does not go on by itself was shown last in this window (then each hour). */
  private stopShownAt: number | undefined;
  /** The failed runs of this window with saved data that waits (shown with their message), until the data is gone. */
  private failedRuns = 0;
  /** The last run waited for the Monitor: the next check tries again, without a new time of the schedule. */
  private retrySoon = false;
  /** When the run for a file of the state that cannot be read or is damaged last ran in this window (then once an hour). */
  private unreadableRunAt: number | undefined;
  /** Until this time, the VM counts as missing (VM_REPLACEMENT_NO_VM_MS after the last answer that it does not exist). */
  private noVmUntil = 0;

  constructor(private readonly deps: VmReplacementWindowDeps) {}

  /** The first check: soon while a replacement waits with saved data, else after VM_REPLACEMENT_FIRST_TICK_MS. */
  start(): void {
    // `pending` also for a file of the state that cannot be read, next to the saved data (status).
    this.deps.replacement.status().then(
      (status) => this.schedule(status === 'pending' ? VM_REPLACEMENT_PENDING_TICK_MS : VM_REPLACEMENT_FIRST_TICK_MS),
      () => this.schedule(VM_REPLACEMENT_FIRST_TICK_MS),
    );
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.abort.abort();
  }

  /** One check (see the top of this file). Never throws. */
  async tick(): Promise<void> {
    if (this.running !== undefined || this.disposed) return;
    const { replacement, logger } = this.deps;
    try {
      const pending = await replacement.pending();
      if (pending !== undefined) {
        // Also the failed runs of this window: when the state cannot be written, its count of failures stays.
        if ((pending.failures ?? 0) < MAX_AUTOMATIC_TRIES && this.failedRuns < MAX_AUTOMATIC_TRIES) return await this.run('pending');
        // Again each hour: its Try Again is the way on for the flows that wait (blocked).
        const at = this.now();
        if (this.stopShownAt === undefined || at < this.stopShownAt || at - this.stopShownAt >= VM_REPLACEMENT_UNREADABLE_RETRY_MS) {
          this.stopShownAt = at;
          const error =
            (pending.keepFailures ?? 0) >= MAX_AUTOMATIC_TRIES
              ? new NotKeptError('A VM that Devspaces did not set up for the replacement has its name, and the saved data could not be moved to a file of its own.', replacement.paths.data)
              : new VmReplacementError(true, 'The replacement of the VM waits for Try Again.', replacement.paths.data);
          this.showNotFinished(error, false);
        }
        return;
      }
      this.stopShownAt = undefined;
      this.failedRuns = 0;
      // A file of the state that cannot be read or is damaged, next to the saved data: one run in this window each hour,
      // which keeps the data of a damaged state, or shows the error of an unreadable one with Try Again.
      if ((await replacement.status()) === 'pending') {
        const at = this.now();
        if (this.unreadableRunAt !== undefined && at >= this.unreadableRunAt && at - this.unreadableRunAt < VM_REPLACEMENT_UNREADABLE_RETRY_MS) return;
        // The state may be readable again now (a read of pending that failed once): the next check takes it as usual.
        if ((await replacement.pending()) !== undefined) return;
        this.unreadableRunAt = at;
        return await this.run('pending');
      }
      this.unreadableRunAt = undefined;
      if (!(await replacement.due())) return;
      const now = this.now();
      // A computer without the VM (for example with a remote host only) gets no files of the replacement. A VM that the
      // user sets up meanwhile has the image of the pin already, so a later answer misses nothing.
      if (now < this.noVmUntil) return;
      if (!(await replacement.vmExists())) {
        this.noVmUntil = now + VM_REPLACEMENT_NO_VM_MS;
        return;
      }
      const last = await replacement.lastCheck();
      // Before the first check, and after a clock that went back: the first time of the schedule from now on.
      if (last === undefined || last > now) {
        await replacement.noteCheck(now);
        return;
      }
      const { schedule, timeZone } = await this.deps.schedule();
      if (!cacheRunDue(scheduleOf(schedule), last, now, timeZone)) return;
      await replacement.noteCheck(now);
      this.retrySoon = false;
      await this.run('schedule');
      // The time of the schedule stays due while the Monitor works: its run ends within minutes.
      if (this.retrySoon) await replacement.noteCheck(last);
    } catch (error) {
      logger.warn(`The check for a replacement of the VM of Devspaces failed: ${errorMessage(error)}`);
    }
  }

  /** Try Again of the message of an unfinished replacement: after the run that showed it. Never throws. */
  async tryAgain(): Promise<void> {
    await this.running;
    return this.run('user');
  }

  private schedule(delayMs: number): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(VM_REPLACEMENT_TICK_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  private run(reason: RunReason): Promise<void> {
    this.running ??= this.runOnce(reason).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async runOnce(reason: RunReason): Promise<void> {
    const { replacement, logger } = this.deps;
    let visible = false;
    const progress: ReplacementProgress = (task) => {
      visible = true;
      return (this.deps.progress ?? this.notificationProgress)(task);
    };
    try {
      const outcome = await replacement.run(progress);
      await this.showOutcome(outcome, reason);
    } catch (error) {
      if (isAbortError(error)) {
        logger.info('The replacement of the VM of Devspaces stopped with the end of this window; the VM stays as it is.');
        return;
      }
      logger.error('The replacement of the VM of Devspaces failed.', error);
      // A failure before anything changed is only logged, unless the user asked; so is a try that the next check repeats.
      if (!visible && reason !== 'user' && !(error instanceof VmReplacementError && error.saved)) return;
      if (reason !== 'user' && error instanceof VmReplacementError && error.quiet) return;
      if (error instanceof VmReplacementError && error.saved) {
        this.failedRuns += 1;
        const pending = await replacement.pending().catch(() => undefined);
        this.showNotFinished(error, (pending?.failures ?? MAX_AUTOMATIC_TRIES) < MAX_AUTOMATIC_TRIES && this.failedRuns < MAX_AUTOMATIC_TRIES);
      } else {
        this.show('warning', VmReplacementTexts.notReplaced(replacement.targetRelease), [Actions.showDetails]);
      }
    } finally {
      if (visible) this.deps.onDidChange();
    }
  }

  private async showOutcome(outcome: VmReplacementOutcome, reason: RunReason): Promise<void> {
    switch (outcome.kind) {
      case 'replaced':
        this.stopShownAt = undefined;
        this.failedRuns = 0;
        await this.deps.afterReplaced();
        this.show('info', VmReplacementTexts.replaced(outcome.from, outcome.to), []);
        return;
      case 'noSpace':
        this.show('warning', VmReplacementTexts.noSpace(outcome.from, outcome.to, outcome.needed, outcome.free), [Actions.showDetails]);
        return;
      case 'busy':
        if (reason === 'user') this.show('info', VmReplacementTexts.blocked('running'), []);
        return;
      case 'devspacesRun':
        if (reason === 'user') this.show('info', VmReplacementTexts.devspacesRun, []);
        return;
      case 'monitorRuns':
        this.retrySoon = true;
        if (reason === 'user') this.show('info', VmReplacementTexts.monitorRuns, []);
        return;
      case 'current':
        if (reason === 'user') this.show('info', VmReplacementTexts.current, []);
        return;
      case 'notSetUp':
        if (reason === 'user') this.show('info', VmReplacementTexts.notSetUp, []);
        return;
      case 'noImage':
        if (reason === 'user') this.show('info', VmReplacementTexts.noImage, []);
        return;
    }
  }

  /** The error of a replacement whose data waits for the new VM, with Try Again. */
  private showNotFinished(error: VmReplacementError, again: boolean): void {
    const file = error.file ?? '';
    const text = error.notTarget
      ? VmReplacementTexts.notTarget(file, error.message)
      : error.unreadable
        ? VmReplacementTexts.unreadable(file)
        : error instanceof NotKeptError
          ? VmReplacementTexts.notKept(file, error.message)
          : VmReplacementTexts.notFinished(file, again);
    this.show('error', text, error.notTarget ? [Actions.showDetails] : [Actions.tryAgain, Actions.showDetails]);
  }

  private show(kind: 'info' | 'warning' | 'error', text: string, actions: string[]): void {
    const shown = kind === 'info' ? showInformationMessage(text, ...actions) : kind === 'warning' ? showWarningMessage(text, ...actions) : showErrorMessage(text, ...actions);
    shown.then(
      (choice) => {
        if (choice === Actions.showDetails) this.deps.showLog();
        else if (choice === Actions.tryAgain) void this.tryAgain();
      },
      (error: unknown) => this.deps.logger.error('Could not show the message.', error),
    );
  }

  /** The visible part of a replacement in a progress notification of VS Code, without Cancel: it ends by itself. */
  private readonly notificationProgress: ReplacementProgress = (task) =>
    Promise.resolve(
      withNotificationProgress({ title: VmReplacementTexts.title, cancellable: false }, (progress) => {
        let last: string | undefined;
        return task((step) => {
          const message = VmReplacementTexts.step(step);
          if (message === last) return;
          last = message;
          progress.report({ message });
        }, this.abort.signal);
      }),
    );

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** The schedule of the setting, or its default. */
function scheduleOf(value: unknown): CacheSchedule {
  const parsed = parseCacheSchedule(value) ?? parseCacheSchedule(DEFAULT_CACHE_UPDATE_SCHEDULE);
  if (parsed === undefined) throw new Error(`The default schedule ${DEFAULT_CACHE_UPDATE_SCHEDULE} cannot be read.`);
  return parsed;
}
