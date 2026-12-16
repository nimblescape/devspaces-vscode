// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The window's part of R-DS-012, devspaces whose repository is gone: after each check of the repositories
// (Sidebar.onDidCheckRepositories) it writes the answers into the registry (applyRepositoryAnswers), names each devspace
// whose repository a check found gone for the first time in one notification, and removes the devspaces whose time has
// come (removalPlan) with the code of Delete (Controller.removeGoneDevspace), but only after a new read of their states
// shows them stopped. The rules and the texts are in src/core/goneRepositories.ts.
import {
  GoneActions,
  GoneTexts,
  applyRepositoryAnswers,
  deletedRepositoriesOf,
  formatDay,
  goneSince,
  recordedWork,
  removalPlan,
  removalTime,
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
    });
    if (entry !== undefined) this.deps.logger.info(`${kept ? 'Keep Devspace' : 'Allow Automatic Removal'}: the devspace of ${entry.repository}.`);
    await this.deps.render();
  }

  private async handle(answers: ReadonlyMap<string, RepositoryAnswer>): Promise<void> {
    if (answers.size === 0) return;
    const now = this.clock.now();
    const before = new Map((await this.deps.registry.list()).map((devspace) => [devspace.id, devspace]));
    // Not while the registry still needs its restore: the write would drop the entries that the volumes give back.
    const first = (await this.deps.registry.update((file) => applyRepositoryAnswers(file.devspaces, answers, isoTime(this.clock)), { onlyIfClean: true })) ?? [];
    const entries = await this.deps.registry.list();
    for (const entry of entries) {
      if (before.get(entry.id)?.repositoryGoneSince !== undefined && entry.repositoryGoneSince === undefined) {
        this.deps.logger.info(`GitHub lists the repository ${entry.repository} again: its devspace is no longer removed by itself.`);
      }
    }
    await this.deps.render();
    const settings = deletedRepositoriesOf(this.deps.settings());
    for (const id of first) {
      const entry = entries.find((devspace) => devspace.id === id);
      if (entry === undefined) continue;
      this.deps.logger.info(`GitHub returns the repository ${entry.repository} to no account of Devspaces: it was deleted, or the access was removed. The setting deletedRepositories is ${settings.mode}.`);
      if (settings.mode !== 'keep') this.showFirst(entry);
    }
    if (settings.mode !== 'remove') return;
    // Only after an answer "gone" of this check, and when the time has come; with the work as the row shows it.
    const due = entries.filter((entry) => answers.get(entry.id)?.kind === 'gone' && this.dueNow(entry, this.workOf(entry), now));
    if (due.length === 0) return;
    // The states of now: the removal never relies on an older read (the user may have started the devspace since).
    await this.deps.refreshStates();
    if (!this.deps.engineAnswered()) {
      this.deps.logger.info(`${due.length} devspaces whose repository is gone are not removed now: the Docker engine does not run, or its states could not be read. Devspaces does not start it for this.`);
      return;
    }
    for (const entry of due) await this.removeIfStill(entry);
  }

  /** The plan of `entry` with `work` is a removal whose time has come. */
  private dueNow(entry: Devspace, work: WorkState, now: number): boolean {
    const plan = removalPlan(entry, this.deps.settings(), work);
    return plan.kind === 'removal' && plan.at <= now;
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
    if (current === undefined || current.repositoryGoneSince !== entry.repositoryGoneSince || !this.dueNow(current, this.workOf(current, row), this.clock.now())) return;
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

  /** The notification of a devspace whose repository the check found gone for the first time. */
  private showFirst(entry: Devspace): void {
    const settings = this.deps.settings();
    const { mode, days } = deletedRepositoriesOf(settings);
    const login = this.deps.loginOf(entry);
    const gone = GoneTexts.gone(entry.repository, login);
    const row = this.rowOf(entry);
    const work = this.workOf(entry, row);
    const counts = row?.counts ?? entry.gitSummary;
    if (mode === 'ask') {
      this.show('info', `${gone} ${GoneTexts.goneAsk}`, [GoneActions.delete, GoneActions.showDetails], (choice) => this.onButton(entry, choice));
      return;
    }
    if (work === 'some' && counts !== undefined) {
      this.show('warning', `${gone} ${GoneTexts.goneLocalWork(workInWords(counts))}`, [GoneActions.openDevspace, GoneActions.delete, GoneActions.showDetails], (choice) => this.onButton(entry, choice));
      return;
    }
    if (work === 'unknown') {
      this.show('warning', `${gone} ${GoneTexts.goneUnknownWork}`, [GoneActions.openDevspace, GoneActions.delete, GoneActions.showDetails], (choice) => this.onButton(entry, choice));
      return;
    }
    const since = goneSince(entry) ?? this.clock.now();
    this.show('info', `${gone} ${GoneTexts.goneRemoval(this.date(removalTime(since, days)))}`, [GoneActions.keepDevspace, GoneActions.deleteNow, GoneActions.showDetails], (choice) =>
      this.onButton(entry, choice),
    );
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
