// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The message that WSL on this Windows computer is too old (docs/requirements.md R-VM-011, src/core/docker/wslUpdate.ts),
// while the WSL distribution of Devspaces is set up. Each window looks once an hour, the first time 10 minutes after its
// start, whether a window of this computer checked in the last day (the global state of VS Code); if none did, it
// compares the version of WSL with the releases of WSL on GitHub. When WSL is too old, it shows the message with
// Update WSL and Later (the message comes again after 7 days). Update WSL asks first while WSL distributions run, because
// the installer of WSL stops them, and names them. Devspaces never runs `wsl --shutdown`. When the update from the
// Microsoft Store fails or brings no newer version, the message offers Update from GitHub (`--web-download`).
import type * as vscode from 'vscode';
import { compareWslVersions, WslReleasesLimited, wslUpdateDue, wslVersionText, type WslRelease, type WslUpdater, type WslVersion } from '../core/docker/wslUpdate';
import { errorMessage } from '../core/errors';
import { Actions } from '../core/messages';
import type { Logger } from '../core/ports';
import { showErrorMessage, showInformationMessage, showWarningMessage } from './notifications';
import { withNotificationProgress } from './progress';

/** The first look of a window after its start. */
export const WSL_UPDATE_FIRST_TICK_MS = 10 * 60_000;
/** The time between two looks of a window. */
export const WSL_UPDATE_TICK_MS = 60 * 60_000;
/** The time between two checks, for all windows. */
export const WSL_UPDATE_CHECK_MS = 24 * 60 * 60_000;
/**
 * After the limit of GitHub for requests without a login (WslReleasesLimited), the next check comes after a random time
 * between these two instead of a day, so that the computers behind one address spread their requests over the day.
 */
export const WSL_UPDATE_LIMITED_MIN_MS = 60 * 60_000;
export const WSL_UPDATE_LIMITED_MAX_MS = 6 * 60 * 60_000;
/** Later: the time until the next check. */
export const WSL_UPDATE_LATER_MS = 7 * 24 * 60 * 60_000;
/** The keys in the global state: when a window checked last, and until when Later holds (Date.now()). */
export const WSL_UPDATE_CHECKED_KEY = 'wslUpdateCheckedAt';
export const WSL_UPDATE_LATER_KEY = 'wslUpdateLaterUntil';

/** User-visible texts (plain language). */
export const WslUpdateTexts = {
  due: (installed: string, newest: string) => `WSL on this computer has version ${installed}. Version ${newest} has security fixes for WSL and its Linux kernel.`,
  update: 'Update WSL',
  later: 'Later',
  question: 'Update WSL?',
  /** `running`: the WSL distributions that run now; undefined when WSL does not tell. */
  questionDetail: (running: readonly string[] | undefined) =>
    `${running === undefined ? 'The update stops every WSL distribution that runs now.' : `The update stops the WSL distributions that run now: ${running.join(', ')}.`} ` +
    'The devspaces in the WSL distribution of Devspaces stop too, and their windows lose their connection. Nothing is deleted. Windows may ask for administrator rights.',
  updating: 'Updating WSL…',
  updated: (version: string) => `WSL has version ${version} now.`,
  storeFailed: 'WSL could not be updated from the Microsoft Store.',
  storeNotNewer: (installed: string) => `The Microsoft Store brought no newer version of WSL: WSL still has version ${installed}.`,
  fromGitHub: 'Update from GitHub',
  failed: 'WSL could not be updated.',
} as const;

export interface WslUpdateWindowDeps {
  logger: Logger;
  showLog: () => void;
  /** Whether the check applies now: the WSL distribution of Devspaces is set up. */
  applies: () => Promise<boolean>;
  updater: Pick<WslUpdater, 'installedVersion' | 'runningDistributions' | 'update'>;
  /** The releases of WSL on GitHub (fetchWslReleases); rejects with the reason. */
  releases: () => Promise<WslRelease[]>;
  /** The global state of VS Code, which all windows share. */
  memory: Pick<vscode.Memento, 'get' | 'update'>;
  /** Before the update: the connections of this window to the VM end. */
  closeConnections: () => void;
  /** After the update: the VM of Devspaces stopped (the view "Docker Hosts" and the pages read it again). */
  onDidChange: () => void;
  /** For tests. Default: Date.now. */
  now?: () => number;
  /** For tests. Default: Math.random. */
  random?: () => number;
}

export class WslUpdateWindow {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private disposed = false;

  constructor(private readonly deps: WslUpdateWindowDeps) {}

  /** The first look after WSL_UPDATE_FIRST_TICK_MS, then one every WSL_UPDATE_TICK_MS. */
  start(): void {
    this.schedule(WSL_UPDATE_FIRST_TICK_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }

  /** One look (see the top of this file). Never throws. */
  async tick(): Promise<void> {
    if (this.busy || this.disposed) return;
    const now = this.now();
    if (this.within(WSL_UPDATE_CHECKED_KEY, WSL_UPDATE_CHECK_MS, now) || this.laterHolds(now)) return;
    this.busy = true;
    try {
      if (!(await this.deps.applies())) return;
      // Noted before the request, so that the other windows do not ask GitHub too; a failed request waits a day too.
      await this.deps.memory.update(WSL_UPDATE_CHECKED_KEY, now);
      const installed = await this.deps.updater.installedVersion();
      if (installed === undefined) {
        this.deps.logger.info('WSL tells no version (wsl.exe --version), so Devspaces does not compare it with the releases of WSL.');
        return;
      }
      let releases: WslRelease[];
      try {
        releases = await this.deps.releases();
      } catch (error) {
        if (error instanceof WslReleasesLimited) {
          const wait = WSL_UPDATE_LIMITED_MIN_MS + Math.floor((this.deps.random ?? Math.random)() * (WSL_UPDATE_LIMITED_MAX_MS - WSL_UPDATE_LIMITED_MIN_MS));
          // The time of the check moves back, so that the next one comes after `wait`.
          await this.deps.memory.update(WSL_UPDATE_CHECKED_KEY, now - WSL_UPDATE_CHECK_MS + wait);
          this.deps.logger.warn(`Devspaces could not read the releases of WSL on GitHub, so it checks WSL again in ${Math.ceil(wait / 60_000)} minutes: ${errorMessage(error)}`);
          return;
        }
        this.deps.logger.warn(`Devspaces could not read the releases of WSL on GitHub, so it checks WSL again in a day: ${errorMessage(error)}`);
        return;
      }
      const newest = wslUpdateDue(installed, releases, now);
      if (newest === undefined) {
        this.deps.logger.info(`WSL ${wslVersionText(installed)} on this computer is up to date: no newer release of WSL is out for 14 days or longer.`);
        return;
      }
      this.deps.logger.info(`WSL on this computer has version ${wslVersionText(installed)}; version ${wslVersionText(newest.version)} of WSL is out on GitHub.`);
      showInformationMessage(WslUpdateTexts.due(wslVersionText(installed), wslVersionText(newest.version)), WslUpdateTexts.update, WslUpdateTexts.later).then(
        (choice) => {
          if (choice === WslUpdateTexts.update) return this.update(installed, false);
          if (choice === WslUpdateTexts.later) return this.deps.memory.update(WSL_UPDATE_LATER_KEY, this.now() + WSL_UPDATE_LATER_MS);
          return undefined;
        },
        (error: unknown) => this.deps.logger.error('Could not show the message.', error),
      );
    } catch (error) {
      this.deps.logger.warn(`The check of the version of WSL failed: ${errorMessage(error)}`);
    } finally {
      this.busy = false;
    }
  }

  /**
   * Update WSL (from GitHub with `web`): asks first, because the installer of WSL stops the WSL distributions that
   * run, and names them; then `wsl.exe --update`, and the version afterwards. `installed`: the version before. Never
   * throws.
   */
  async update(installed: WslVersion, web: boolean): Promise<void> {
    const { updater, logger } = this.deps;
    try {
      const running = await updater.runningDistributions();
      if (running === undefined || running.length > 0) {
        const answer = await showWarningMessage(WslUpdateTexts.question, { modal: true, detail: WslUpdateTexts.questionDetail(running) }, WslUpdateTexts.update);
        if (answer !== WslUpdateTexts.update) return;
      }
      logger.info(`Devspaces updates WSL ${wslVersionText(installed)} ${web ? 'from GitHub (wsl.exe --update --web-download)' : 'from the Microsoft Store (wsl.exe --update)'}${running !== undefined && running.length > 0 ? `; the WSL distributions ${running.join(', ')} stop` : ''}.`);
      this.deps.closeConnections();
      try {
        await withNotificationProgress({ title: WslUpdateTexts.updating, cancellable: false }, () => updater.update(web));
      } finally {
        this.deps.onDidChange();
      }
      const now = await updater.installedVersion();
      if (now !== undefined && compareWslVersions(now, installed) > 0) {
        logger.info(`WSL has version ${wslVersionText(now)} now.`);
        this.inform(WslUpdateTexts.updated(wslVersionText(now)));
        return;
      }
      logger.warn(`WSL still has version ${wslVersionText(now ?? installed)} after wsl.exe --update${web ? ' --web-download' : ''}.`);
      if (web) this.showFailed(WslUpdateTexts.failed);
      else this.offerGitHub(WslUpdateTexts.storeNotNewer(wslVersionText(now ?? installed)), installed);
    } catch (error) {
      logger.error(web ? WslUpdateTexts.failed : WslUpdateTexts.storeFailed, error);
      if (web) this.showFailed(`${WslUpdateTexts.failed} ${errorMessage(error)}`);
      else this.offerGitHub(`${WslUpdateTexts.storeFailed} ${errorMessage(error)}`, installed);
    }
  }

  /** The message of an update from the Store that failed, with Update from GitHub; not awaited. */
  private offerGitHub(text: string, installed: WslVersion): void {
    showErrorMessage(text, WslUpdateTexts.fromGitHub, Actions.showDetails).then(
      (choice) => {
        if (choice === WslUpdateTexts.fromGitHub) return this.update(installed, true);
        if (choice === Actions.showDetails) this.deps.showLog();
        return undefined;
      },
      (error: unknown) => this.deps.logger.error('Could not show the message.', error),
    );
  }

  private showFailed(text: string): void {
    showErrorMessage(text, Actions.showDetails).then(
      (choice) => {
        if (choice === Actions.showDetails) this.deps.showLog();
      },
      (error: unknown) => this.deps.logger.error('Could not show the message.', error),
    );
  }

  private inform(text: string): void {
    showInformationMessage(text).then(undefined, (error: unknown) => this.deps.logger.error('Could not show the message.', error));
  }

  /** Whether the time under `key` is less than `ms` before `now`; a time after now (a clock that went back) does not count. */
  private within(key: string, ms: number, now: number): boolean {
    const at = this.deps.memory.get<unknown>(key);
    return typeof at === 'number' && at <= now && now - at < ms;
  }

  /** Whether Later of the message holds at `now`; a time more than WSL_UPDATE_LATER_MS ahead (a clock that went back) does not count. */
  private laterHolds(now: number): boolean {
    const until = this.deps.memory.get<unknown>(WSL_UPDATE_LATER_KEY);
    return typeof until === 'number' && until > now && until - now <= WSL_UPDATE_LATER_MS;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private schedule(delayMs: number): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule(WSL_UPDATE_TICK_MS));
    }, delayMs);
    this.timer.unref?.();
  }
}
