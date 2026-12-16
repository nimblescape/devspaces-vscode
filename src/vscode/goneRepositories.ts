// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The window's part of R-DS-012, devspaces whose repository is gone: after each check of the repositories
// (Sidebar.onDidCheckRepositories) it writes the answers into the registry (applyRepositoryAnswers), names each devspace
// whose repository a check found gone for the first time, or whose day of removal a check announces, in one
// notification, and removes the devspaces whose time has come (removalPlan) with the code of Delete
// (Controller.removeGoneDevspace), but only after a new read of their states shows them stopped. The rules and the texts are in src/core/goneRepositories.ts.
import {
  GoneActions,
  GoneTexts,
  applyRepositoryAnswers,
  deletedRepositoriesOf,
  formatDay,
  goneSince,
  recordedWork,
  removalPlan,
  workInWords,
  type RepositoryAnswer,
  type WorkState,
} from '../core/goneRepositories';
import { errorMessage } from '../core/errors';
import { isoTime, systemClock, type Clock, type Logger } from '../core/ports';
import type { DevspaceRegistry } from '../core/storage/registry';
import type { Devspace, ExtensionSettings } from '../core/types';
import { showInformationMessage, showWarningMessage } from './notifications';
import { workOfRow, type RepositoryRow } from './treeModel';

/** The answer of a notification: the label of the chosen button, or undefined when it was closed. */
export type Notify = (kind: 'info' | 'warning', message: string, ...buttons: string[]) => Thenable<string | undefined>;

export interface GoneRepositoriesDeps {
  logger: Logger;
  registry: Pick<DevspaceRegistry, 'update' | 'list' | 'get' | 'updateDevspace'>;
  settings: () => ExtensionSettings;
  clock?: Clock;
  /** The language of VS Code, for the dates of the messages (vscode.env.language). Default: the one of the process. */
  locale?: () => string | undefined;
  /** The rows of the repository view of the last render (repositoryRows of Sidebar.model). */
  rows: () => readonly RepositoryRow[];
  /** Reads the states of the devspaces on the current Docker host again, then renders (Sidebar.refreshStates). */
  refreshStates: () => Promise<void>;
  /** The last read of the states reached the engine (Sidebar.statesReadFromEngine): it runs, and the states are its. */
  engineAnswered: () => boolean;
  /** Renders the view with the registry as it is now (Sidebar.render). */
  render: () => Promise<void>;
  /** The login of the account of `devspace`, when it is an account of Devspaces. */
  loginOf: (devspace: Devspace) => string | undefined;
  /**
   * The automatic removal of `devspace` with the code of Delete (Controller.removeGoneDevspace): true when the devspace
   * is gone from the registry afterwards. Never shows an error to the user.
   */
  remove: (devspace: Devspace) => Promise<boolean>;
  /** The buttons of the notifications: Delete… with its check and question, a Start of the devspace, and the log. */
  deleteDevspace: (devspaceId: string) => Promise<void>;
  openDevspace: (devspaceId: string) => Promise<void>;
  showLog: () => void;
  /** Shows a notification. Default: the notifications of VS Code (notifications.ts). */
  notify?: Notify;
}

const defaultNotify: Notify = (kind, message, ...buttons) =>
  kind === 'warning' ? showWarningMessage(message, ...buttons) : showInformationMessage(message, ...buttons);

/** The states in which the automatic removal may remove a devspace: nothing of it runs. */
const REMOVABLE_STATES = new Set(['stopped', 'noContainer', 'filesMissing']);

export class GoneRepositories {
  private readonly clock: Clock;
  private readonly notify: Notify;
  /** The check that runs, and the answers of the newest check that waits for it (one runs at a time). */
  private running: Promise<void> | undefined;
  private waiting: ReadonlyMap<string, RepositoryAnswer> | undefined;

  constructor(private readonly deps: GoneRepositoriesDeps) {
    this.clock = deps.clock ?? systemClock;
    this.notify = deps.notify ?? defaultNotify;
  }

  /**
   * The answers of a check (Sidebar.onDidCheckRepositories). One check runs at a time; while one runs, only the answers
   * of the newest check wait for it. Resolves when the answers are handled; never rejects.
   */
  onChecked(answers: ReadonlyMap<string, RepositoryAnswer>): Promise<void> {
    if (this.running !== undefined) {
      this.waiting = answers;
      return this.running;
    }
    const run = async (): Promise<void> => {
      let next: ReadonlyMap<string, RepositoryAnswer> | undefined = answers;
      while (next !== undefined) {
        const current = next;
        this.waiting = undefined;
        try {
          await this.handle(current);
        } catch (error) {
          this.deps.logger.warn(`The devspaces whose repository is gone could not be handled: ${errorMessage(error)}`);
        }
        next = this.waiting;
      }
    };
    this.running = run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Keep Devspace: `devspaceId` is never removed by itself while its repository stays gone. */
  async keep(devspaceId: string): Promise<void> {
    await this.setKept(devspaceId, true);
  }

  /** Allow Automatic Removal: undoes Keep Devspace of `devspaceId`. */
  async allowRemoval(devspaceId: string): Promise<void> {
    await this.setKept(devspaceId, false);
  }

  private async setKept(devspaceId: string, kept: boolean): Promise<void> {
    const entry = await this.deps.registry.updateDevspace(devspaceId, (devspace) => {
      if (kept) devspace.keepWhenRepositoryGone = true;
      else delete devspace.keepWhenRepositoryGone;
      // The days of a removal count again from the next check, which announces its day.
      delete devspace.repositoryRemovalFrom;
      delete devspace.repositoryRemovalDays;
    });
    if (entry !== undefined) this.deps.logger.info(`${kept ? 'Keep Devspace' : 'Allow Automatic Removal'}: the devspace of ${entry.repository}.`);
    await this.deps.render();
  }

  private async handle(answers: ReadonlyMap<string, RepositoryAnswer>): Promise<void> {
    if (answers.size === 0) return;
    const before = new Map((await this.deps.registry.list()).map((devspace) => [devspace.id, devspace]));
    // Not while the registry still needs its restore: the write would drop the entries that the volumes give back, and
    // so would the write of a removal, so this check removes nothing either.
    const applied = await this.deps.registry.update(
      (file) => applyRepositoryAnswers(file.devspaces, answers, isoTime(this.clock), this.deps.settings(), (entry) => this.workOf(entry)),
      { onlyIfClean: true },
    );
    if (applied === undefined) {
      this.deps.logger.info('The answers of GitHub about the repositories of the devspaces are not recorded now: the list of the devspaces waits for its restore.');
      return;
    }
    const entries = await this.deps.registry.list();
    for (const entry of entries) {
      if (before.get(entry.id)?.repositoryGoneSince !== undefined && entry.repositoryGoneSince === undefined) {
        this.deps.logger.info(`GitHub lists the repository ${entry.repository} again: its devspace is no longer removed by itself.`);
      }
    }
    await this.deps.render();
    const { mode } = deletedRepositoriesOf(this.deps.settings());
    for (const entry of entries) {
      const first = applied.first.includes(entry.id);
      const announced = applied.announced.includes(entry.id);
      if (!first && !announced) continue;
      if (first) {
        this.deps.logger.info(`GitHub returns the repository ${entry.repository} to no account of Devspaces: it was deleted, or the access was removed. The setting deletedRepositories is ${mode}.`);
      }
      if (mode !== 'keep') this.showNotice(entry, first, announced);
    }
    if (mode !== 'remove') return;
    // Only after an answer "gone" of this check, and when the day has come; with the work as the row shows it.
    const due = entries.filter((entry) => answers.get(entry.id)?.kind === 'gone' && this.dueNow(entry, this.workOf(entry)));
    if (due.length === 0) return;
    // The states of now: the removal never relies on an older read (the user may have started the devspace since).
    await this.deps.refreshStates();
    if (!this.deps.engineAnswered()) {
      this.deps.logger.info(`${due.length} devspaces whose repository is gone are not removed now: the Docker engine does not run, or its states could not be read. Devspaces does not start it for this.`);
      return;
    }
    for (const entry of due) await this.removeIfStill(entry);
  }

  /** The plan of `entry` with `work` is a removal whose day has come. */
  private dueNow(entry: Devspace, work: WorkState): boolean {
    const plan = removalPlan(entry, this.deps.settings(), work, this.clock.now());
    return plan.kind === 'removal' && plan.at <= this.clock.now();
  }

  /** The automatic removal of `entry`, when it is still due and its row shows it stopped. */
  private async removeIfStill(entry: Devspace): Promise<void> {
    const row = this.rowOf(entry);
    const why = row === undefined ? 'its state is not known on the current Docker host' : this.notRemovable(row);
    if (why !== undefined) {
      this.deps.logger.info(`The devspace of ${entry.repository} is not removed now, because ${why}. Its repository is still gone.`);
      return;
    }
    // The entry as it is now: Keep Devspace in another window, a new use, a new answer.
    const current = await this.deps.registry.get(entry.id);
    if (current === undefined || current.repositoryGoneSince !== entry.repositoryGoneSince || !this.dueNow(current, this.workOf(current, row))) return;
    const since = goneSince(current);
    this.deps.logger.info(`The devspace of ${current.repository} is removed: GitHub has not returned its repository since ${current.repositoryGoneSince ?? ''}.`);
    let removed = false;
    try {
      removed = await this.deps.remove(current);
    } catch (error) {
      this.deps.logger.warn(`The devspace of ${current.repository} could not be removed: ${errorMessage(error)}`);
    }
    if (!removed) return;
    const login = this.deps.loginOf(current);
    this.show('info', GoneTexts.removed(current.repository, since !== undefined ? this.date(since) : '', login), [GoneActions.showDetails], async (choice) => {
      if (choice === GoneActions.showDetails) this.deps.showLog();
    });
  }

  /** The row of `entry` in the repository view of the last render. */
  private rowOf(entry: Devspace): RepositoryRow | undefined {
    return this.deps.rows().find((each) => each.devspace?.id === entry.id);
  }

  /**
   * The work of `entry` as its row shows it (the same plan as the row and the notification): none with missing files;
   * while the devspace runs, the counts of the last read of its container; else, and without a row or a known state,
   * the recorded Git state.
   */
  private workOf(entry: Devspace, row = this.rowOf(entry)): WorkState {
    return row === undefined || row.stateUnknown === true ? recordedWork(entry) : workOfRow(entry, row.state, row.counts);
  }

  /** Why the row does not allow the removal now; undefined when it does. */
  private notRemovable(row: RepositoryRow): string | undefined {
    if (row.stateUnknown === true) return 'its state is not known';
    if (row.state === undefined || !REMOVABLE_STATES.has(row.state)) return 'it is not stopped';
    if (row.servicesRunning === true) return 'containers of it run';
    return undefined;
  }

  /**
   * The notification of a devspace whose repository the check found gone for the first time (`first`), or whose day of
   * removal it announces (`announced`): with the setting `ask` only the first time; with `remove` the day of the
   * removal when it is announced, else, the first time, why the devspace stays (work, an unknown Git state).
   */
  private showNotice(entry: Devspace, first: boolean, announced: boolean): void {
    const settings = this.deps.settings();
    const { mode } = deletedRepositoriesOf(settings);
    const login = this.deps.loginOf(entry);
    const gone = GoneTexts.gone(entry.repository, login);
    const buttons = (...labels: string[]) => [...labels, GoneActions.showDetails];
    const then = (choice: string | undefined) => this.onButton(entry, choice);
    if (mode === 'ask') {
      if (first) this.show('info', `${gone} ${GoneTexts.goneAsk}`, buttons(GoneActions.delete), then);
      return;
    }
    const row = this.rowOf(entry);
    const work = this.workOf(entry, row);
    const plan = removalPlan(entry, settings, work, this.clock.now());
    if (plan.kind === 'removal' && announced) {
      this.show('info', `${gone} ${GoneTexts.goneRemoval(this.date(plan.at))}`, buttons(GoneActions.keepDevspace, GoneActions.deleteNow), then);
      return;
    }
    if (!first) return;
    // As the row shows it: while the devspace runs, the counts of the last read of its container; else the recorded ones.
    const counts = row?.counts ?? entry.gitSummary;
    if (plan.kind === 'localWork' && counts !== undefined) {
      this.show('warning', `${gone} ${GoneTexts.goneLocalWork(workInWords(counts))}`, buttons(GoneActions.openDevspace, GoneActions.delete), then);
    } else if (plan.kind === 'localWork' || plan.kind === 'unknownWork') {
      this.show('warning', `${gone} ${GoneTexts.goneUnknownWork}`, buttons(GoneActions.openDevspace, GoneActions.delete), then);
    }
  }

  private async onButton(entry: Devspace, choice: string | undefined): Promise<void> {
    switch (choice) {
      case GoneActions.keepDevspace:
        await this.keep(entry.id);
        return;
      case GoneActions.deleteNow:
      case GoneActions.delete:
        await this.deps.deleteDevspace(entry.id);
        return;
      case GoneActions.openDevspace:
        await this.deps.openDevspace(entry.id);
        return;
      case GoneActions.showDetails:
        this.deps.showLog();
        return;
    }
  }

  /** Shows a notification without waiting for it; the chosen button goes to `then` (a failure is logged). */
  private show(kind: 'info' | 'warning', message: string, buttons: string[], then: (choice: string | undefined) => Promise<void>): void {
    Promise.resolve(this.notify(kind, message, ...buttons))
      .then(then)
      .catch((error: unknown) => this.deps.logger.error('The message about a devspace whose repository is gone failed.', error));
  }

  /** A date with the year, in the language of VS Code (`23 Dec 2026`). */
  private date(time: number): string {
    return formatDay(time, this.deps.locale?.(), true);
  }
}
