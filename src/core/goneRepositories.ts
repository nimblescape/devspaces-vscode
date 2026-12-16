// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// Devspaces whose repository is gone (R-DS-012): GitHub returns the repository of a devspace to no account of
// Devspaces, because the repository was deleted or the access to it was removed (GitHub gives the same answer, NOT_FOUND,
// for both). After each refresh of the list, the window asks GitHub (src/vscode/sidebar.ts), records the time of the
// first answer "gone" in the entry, announces the day of the removal in a notification, and removes the devspace when
// the days of the setting deletedRepositoriesDays since that notification have passed, a check at that time still
// answers "gone", the devspace is stopped, and its Git state, recorded after its last use, counts no work that is not on
// GitHub (src/vscode/goneRepositories.ts). This file holds the rules and the texts, without `vscode`.
import { hasChanges, lastSeenInUse } from './messages';
import type { DeletedRepositoriesMode, Devspace, ExtensionSettings, GitSummary } from './types';

/** The setting deletedRepositoriesDays: its default and its bounds, in whole days. */
export const DEFAULT_DELETED_REPOSITORIES_DAYS = 7;
export const MIN_DELETED_REPOSITORIES_DAYS = 1;
export const MAX_DELETED_REPOSITORIES_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What one check of GitHub found for the repository of one devspace: `found` (with the node ID of the repository, when
 * GitHub gave one), `gone` (GitHub returns it to no account of Devspaces), or `unknown` (a failed question, no network,
 * an account that could not ask, or an access that an organization refuses). Only `gone` can lead to a removal.
 */
export type RepositoryAnswer = { kind: 'found'; id?: string } | { kind: 'gone' } | { kind: 'unknown' };

/**
 * The work of a devspace that is not on GitHub: `none`, `some` (uncommitted files, unpushed commits or stashes), or
 * `unknown`.
 */
export type WorkState = 'none' | 'some' | 'unknown';

/**
 * The work that the recorded Git state of a stopped devspace counts. `unknown` without a record, with a record that is
 * older than the last use of the devspace (lastSeenInUse: work may have been done after it), and with a record without
 * the count of stashes (of an earlier version).
 */
export function recordedWork(devspace: Pick<Devspace, 'gitSummary' | 'lastUsedAt' | 'lastSeenInUseAt'>): WorkState {
  const summary: Partial<GitSummary> | undefined = devspace.gitSummary;
  const recorded = typeof summary?.recordedAt === 'string' ? Date.parse(summary.recordedAt) : Number.NaN;
  if (summary === undefined || !Number.isFinite(recorded)) return 'unknown';
  if (typeof summary.uncommittedFiles !== 'number' || typeof summary.unpushedCommits !== 'number' || typeof summary.stashes !== 'number') return 'unknown';
  const used = lastSeenInUse(devspace);
  if (used !== undefined && Date.parse(used) > recorded) return 'unknown';
  return hasChanges({ uncommittedFiles: summary.uncommittedFiles, unpushedCommits: summary.unpushedCommits, stashes: summary.stashes }) ? 'some' : 'none';
}

/** The time (ms since 1970) of the first answer "gone" of the entry; undefined when its repository is not gone. */
export function goneSince(devspace: Pick<Devspace, 'repositoryGoneSince'>): number | undefined {
  if (devspace.repositoryGoneSince === undefined) return undefined;
  const time = Date.parse(devspace.repositoryGoneSince);
  return Number.isFinite(time) ? time : undefined;
}

/** The time of the automatic removal of a devspace whose days count from `from`, after `days` days. */
export function removalTime(from: number, days: number): number {
  return from + days * DAY_MS;
}

function timeOf(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** The settings of the removal: the mode, the days, and the refresh interval of the list (a check follows each refresh). */
export type RemovalSettings = Pick<ExtensionSettings, 'deletedRepositories' | 'deletedRepositoriesDays'> & Partial<Pick<ExtensionSettings, 'refreshIntervalMinutes'>>;

/**
 * The longest time between two checks that found the repository gone after which the days still count: the days of
 * the setting, or twice the refresh interval of the list when that is longer (with a refresh interval longer than the
 * days, every check would otherwise announce a new day, and no removal would ever come).
 */
function longestGap(days: number, settings: RemovalSettings): number {
  const minutes = settings.refreshIntervalMinutes;
  const interval = typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
  return Math.max(days * DAY_MS, 2 * interval);
}

/**
 * The days of the removal count again from the next check (with a new notification): they never counted (the setting
 * was `ask` or `keep` until now), the setting deletedRepositoriesDays changed since the notification of the day, or no
 * check found the repository gone for longer than longestGap (VS Code was closed, the devspace was on another Docker
 * host, its owner was outside the setting owners, nobody was signed in), so that no removal comes without a notice of
 * its day, and none before it.
 */
function countsAgain(
  devspace: Pick<Devspace, 'repositoryGoneCheckedAt' | 'repositoryRemovalFrom' | 'repositoryRemovalDays'>,
  days: number,
  settings: RemovalSettings,
  now: number,
): boolean {
  const from = timeOf(devspace.repositoryRemovalFrom);
  const checked = timeOf(devspace.repositoryGoneCheckedAt);
  return from === undefined || devspace.repositoryRemovalDays !== days || checked === undefined || now - checked > longestGap(days, settings);
}

/**
 * What happens with a devspace whose repository is gone:
 * - `notGone`: its repository is not gone (no answer "gone" recorded);
 * - `noRemoval`: the setting deletedRepositories is `ask` or `keep`, so Devspaces removes nothing;
 * - `kept`: the user chose Keep Devspace;
 * - `localWork`: it holds work that is not on GitHub, so it stays;
 * - `unknownWork`: its work is not known, so it stays;
 * - `removal`: Devspaces removes it at `at` (ms since 1970), when a check then still answers "gone".
 */
export type RemovalPlan =
  | { kind: 'notGone' }
  | { kind: 'noRemoval'; mode: Exclude<DeletedRepositoriesMode, 'remove'> }
  | { kind: 'kept' }
  | { kind: 'localWork' }
  | { kind: 'unknownWork' }
  | { kind: 'removal'; at: number };

/** The settings of the removal, with their defaults. */
export function deletedRepositoriesOf(settings: Pick<ExtensionSettings, 'deletedRepositories' | 'deletedRepositoriesDays'>): { mode: DeletedRepositoriesMode; days: number } {
  const mode = settings.deletedRepositories ?? 'remove';
  const days = settings.deletedRepositoriesDays;
  return {
    mode,
    days:
      typeof days === 'number' && Number.isFinite(days)
        ? Math.min(MAX_DELETED_REPOSITORIES_DAYS, Math.max(MIN_DELETED_REPOSITORIES_DAYS, Math.round(days)))
        : DEFAULT_DELETED_REPOSITORIES_DAYS,
  };
}

/**
 * The plan of `devspace` (RemovalPlan) with the settings and its work (`work`, as the caller knows it now) at the time
 * `now`. The removal comes `days` days after repositoryRemovalFrom; when the days count again at the next check
 * (countsAgain), it comes `days` days after `now`, as the next check announces it.
 */
export function removalPlan(
  devspace: Pick<Devspace, 'repositoryGoneSince' | 'repositoryGoneCheckedAt' | 'repositoryRemovalFrom' | 'repositoryRemovalDays' | 'keepWhenRepositoryGone'>,
  settings: RemovalSettings,
  work: WorkState,
  now: number,
): RemovalPlan {
  const since = goneSince(devspace);
  if (since === undefined) return { kind: 'notGone' };
  const { mode, days } = deletedRepositoriesOf(settings);
  if (mode !== 'remove') return { kind: 'noRemoval', mode };
  if (devspace.keepWhenRepositoryGone === true) return { kind: 'kept' };
  if (work === 'some') return { kind: 'localWork' };
  if (work === 'unknown') return { kind: 'unknownWork' };
  const from = countsAgain(devspace, days, settings, now) ? now : (timeOf(devspace.repositoryRemovalFrom) ?? now);
  return { kind: 'removal', at: removalTime(from, days) };
}

/**
 * Why the automatic removal must not remove `devspace` at the time `now`, checked again in the worker under the lock of
 * the devspace (Delete with onlyStopped), with the entry as it is then: Keep Devspace (also chosen in another window
 * meanwhile), a repository that GitHub lists again, no announced day (a check removed it: the setting `ask` or `keep`,
 * Allow Automatic Removal, work) or an announced day that has not come, or a Git state that counts work that is not on
 * GitHub or is not known (a new use, a new record). `hasFiles`: the workspace volume of the devspace exists; a devspace
 * whose files are missing holds no work. Undefined when it may remove the devspace.
 */
export function automaticRemovalRefusal(devspace: Devspace, hasFiles: boolean, now: number): string | undefined {
  if (devspace.keepWhenRepositoryGone === true) return 'Keep Devspace was chosen for it';
  if (goneSince(devspace) === undefined) return 'GitHub lists its repository again';
  const from = timeOf(devspace.repositoryRemovalFrom);
  const days = devspace.repositoryRemovalDays;
  if (from === undefined || days === undefined) return 'no day of its removal is announced';
  if (removalTime(from, days) > now) return 'the announced day of its removal has not come';
  if (hasFiles && recordedWork(devspace) !== 'none') return 'its Git state counts work that is not on GitHub, or is not known';
  return undefined;
}

/**
 * Applies the answers of one check (devspace ID → RepositoryAnswer) at the time `now` (ISO) to the entries, in place
 * (in a registry update):
 * - `found`: the node ID of the answer becomes the ID of the entry (a devspace of an earlier version gets it; an ID of
 *   the older format is replaced by the one that GitHub gives now), and the record of a gone repository is removed,
 *   with Keep Devspace (a later answer "gone" starts again);
 * - `gone`: the first one records its time (repositoryGoneSince), and each one the time of the check
 *   (repositoryGoneCheckedAt). The days of the removal (repositoryRemovalFrom) start at the check that announces the day
 *   of the removal: with the setting `remove`, without Keep Devspace, without work that is not on GitHub (`workOf`,
 *   as the row shows it), and when they never counted or count again (countsAgain), with the days of the setting
 *   (repositoryRemovalDays). Otherwise no day is announced, and the days do not count: a later check announces them
 *   when all of this holds;
 * - `unknown`, and a devspace without an answer: nothing changes.
 * Returns the IDs of the devspaces whose repository this check found gone for the first time (`first`), and of those
 * whose day of removal it announces (`announced`).
 */
export function applyRepositoryAnswers(
  devspaces: Devspace[],
  answers: ReadonlyMap<string, RepositoryAnswer>,
  now: string,
  settings: RemovalSettings,
  workOf: (devspace: Devspace) => WorkState,
): { first: string[]; announced: string[] } {
  const first: string[] = [];
  const announced: string[] = [];
  const { mode, days } = deletedRepositoriesOf(settings);
  const nowTime = Date.parse(now);
  for (const devspace of devspaces) {
    const answer = answers.get(devspace.id);
    if (answer === undefined || answer.kind === 'unknown') continue;
    if (answer.kind === 'found') {
      if (answer.id !== undefined && devspace.repositoryId !== answer.id) devspace.repositoryId = answer.id;
      delete devspace.repositoryGoneSince;
      delete devspace.repositoryGoneCheckedAt;
      delete devspace.repositoryRemovalFrom;
      delete devspace.repositoryRemovalDays;
      delete devspace.keepWhenRepositoryGone;
      continue;
    }
    if (goneSince(devspace) === undefined) {
      devspace.repositoryGoneSince = now;
      delete devspace.repositoryGoneCheckedAt;
      delete devspace.repositoryRemovalFrom;
      delete devspace.repositoryRemovalDays;
      first.push(devspace.id);
    }
    if (mode !== 'remove' || devspace.keepWhenRepositoryGone === true || workOf(devspace) !== 'none') {
      delete devspace.repositoryRemovalFrom;
      delete devspace.repositoryRemovalDays;
    } else if (countsAgain(devspace, days, settings, nowTime)) {
      devspace.repositoryRemovalFrom = now;
      devspace.repositoryRemovalDays = days;
      announced.push(devspace.id);
    }
    devspace.repositoryGoneCheckedAt = now;
  }
  return { first, announced };
}

/** The counts of work that is not on GitHub, in words, for example `1 uncommitted file, 3 unpushed commits`. */
export function workInWords(counts: { uncommittedFiles: number; unpushedCommits: number; stashes?: number }): string {
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    counts.uncommittedFiles > 0 ? plural(counts.uncommittedFiles, 'uncommitted file', 'uncommitted files') : undefined,
    counts.unpushedCommits > 0 ? plural(counts.unpushedCommits, 'unpushed commit', 'unpushed commits') : undefined,
    (counts.stashes ?? 0) > 0 ? plural(counts.stashes ?? 0, 'stash', 'stashes') : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(', ');
}

/**
 * The day of `time` in the language `locale` (for example `23 Dec`), for the description of a row; the date with the
 * year (`23 Dec 2026`) with `withYear`. The format of the locale of the process when `locale` is not known.
 */
export function formatDay(time: number, locale?: string, withYear = false): string {
  const options: Intl.DateTimeFormatOptions = withYear ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' };
  try {
    return new Date(time).toLocaleDateString(locale, options);
  } catch {
    return new Date(time).toLocaleDateString(undefined, options);
  }
}

/** User-visible texts of devspaces whose repository is gone (plain language; docs/guide.md quotes them). */
export const GoneTexts = {
  /** The part of the description of a row after `not on GitHub`, for example `removal on 23 Dec`. */
  removalOn: (day: string) => `removal on ${day}`,
  staysLocalWork: 'stays: local work',
  staysUnknownWork: 'stays: Git state unknown',
  staysKept: 'stays: your choice',
  /** The tooltip line of a row whose repository is gone since `since` (a date and time); `login`: the owner account. */
  goneTooltip: (since: string, login?: string) =>
    login !== undefined && login !== ''
      ? `GitHub does not list this repository for ${login} since ${since}: it was deleted, or the access of ${login} was removed.`
      : `GitHub does not list this repository since ${since}: it was deleted, or the access was removed.`,
  removalTooltip: (date: string) =>
    `Devspaces removes this devspace on ${date}, if GitHub still does not list the repository then. Keep Devspace in the menu of the row keeps it.`,
  localWorkTooltip: 'Devspaces does not remove this devspace by itself, because it holds work that is not on GitHub. Copy your work, then delete the devspace.',
  unknownWorkTooltip: 'Devspaces does not remove this devspace by itself, because it does not know whether the devspace holds work that is not on GitHub.',
  keptTooltip: 'You chose Keep Devspace, so Devspaces does not remove this devspace by itself. Allow Automatic Removal in the menu of the row undoes it.',
  askTooltip: 'Devspaces does not remove this devspace by itself (setting Deleted Repositories). Delete it when you no longer need it.',
  /** The first sentence of the notification of a devspace whose repository a check found gone for the first time. */
  gone: (repository: string, login?: string) =>
    `GitHub no longer lists ${repository}${login !== undefined && login !== '' ? ` for ${login}` : ''}: the repository was deleted, or the access was removed.`,
  goneRemoval: (date: string) => `Devspaces removes its devspace on ${date}, if GitHub still does not list the repository then.`,
  goneLocalWork: (work: string) =>
    `Its devspace holds work that is not on GitHub (${work}), so Devspaces does not remove it by itself. Copy your work, then delete the devspace.`,
  goneUnknownWork: 'Devspaces does not know whether its devspace holds work that is not on GitHub, so it does not remove it by itself.',
  goneAsk: 'Devspaces does not remove its devspace by itself (setting Deleted Repositories). Delete it when you no longer need it.',
  /** The message after an automatic removal; `since`: the date of the first answer "gone". */
  removed: (repository: string, since: string, login?: string) =>
    `Devspaces removed the devspace of ${repository}, because GitHub has not listed the repository${login !== undefined && login !== '' ? ` for ${login}` : ''} since ${since}.`,
  /** The title of the progress notification of an automatic removal. */
  removing: (repository: string) => `Removing the devspace of ${repository}, whose repository is gone…`,
} as const;

/** The buttons of the notifications. */
export const GoneActions = {
  keepDevspace: 'Keep Devspace',
  deleteNow: 'Delete Now…',
  delete: 'Delete…',
  openDevspace: 'Open Devspace',
  showDetails: 'Show Details',
} as const;
