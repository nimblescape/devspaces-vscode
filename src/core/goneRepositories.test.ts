// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// Devspaces whose repository is gone (R-DS-012): the rules without `vscode`.
import { describe, expect, it } from 'vitest';
import {
  GoneTexts,
  applyRepositoryAnswers,
  automaticRemovalRefusal,
  deletedRepositoriesOf,
  formatDay,
  goneSince,
  recordedWork,
  removalPlan,
  removalTime,
  workInWords,
  type RepositoryAnswer,
} from './goneRepositories';
import type { Devspace, GitSummary } from './types';

const DAY = 24 * 60 * 60 * 1000;

function devspace(overrides: Partial<Devspace> = {}): Devspace {
  return {
    id: 'd1',
    repository: 'acme/shop',
    configPath: '.devcontainer/devcontainer.json',
    volumeName: 'devspaces-acme-shop-config-brave-curie',
    containerName: 'devspaces-acme-shop-config-brave-curie',
    createdAt: '2026-12-01T08:00:00.000Z',
    lastUsedAt: '2026-12-10T08:00:00.000Z',
    owner: { id: '1', login: 'octocat' },
    ...overrides,
  } as Devspace;
}

function summary(overrides: Partial<GitSummary> = {}): GitSummary {
  return { branch: 'main', uncommittedFiles: 0, unpushedCommits: 0, stashes: 0, recordedAt: '2026-12-10T09:00:00.000Z', ...overrides };
}

describe('recordedWork', () => {
  it('is none for a clean record after the last use', () => {
    expect(recordedWork(devspace({ gitSummary: summary() }))).toBe('none');
  });

  it('is some for uncommitted files, unpushed commits or stashes', () => {
    expect(recordedWork(devspace({ gitSummary: summary({ uncommittedFiles: 1 }) }))).toBe('some');
    expect(recordedWork(devspace({ gitSummary: summary({ unpushedCommits: 2 }) }))).toBe('some');
    expect(recordedWork(devspace({ gitSummary: summary({ stashes: 1 }) }))).toBe('some');
  });

  it('is unknown without a record, with an invalid time, or without a count', () => {
    expect(recordedWork(devspace())).toBe('unknown');
    expect(recordedWork(devspace({ gitSummary: summary({ recordedAt: 'yesterday' }) }))).toBe('unknown');
    const withoutStashes = { ...summary() } as Partial<GitSummary>;
    delete withoutStashes.stashes;
    expect(recordedWork(devspace({ gitSummary: withoutStashes as GitSummary }))).toBe('unknown');
    expect(recordedWork(devspace({ gitSummary: { ...summary(), unpushedCommits: '0' as unknown as number } }))).toBe('unknown');
  });

  it('is unknown when the record is older than the last use (work may have been done after it)', () => {
    expect(recordedWork(devspace({ lastUsedAt: '2026-12-10T10:00:00.000Z', gitSummary: summary() }))).toBe('unknown');
    expect(recordedWork(devspace({ lastSeenInUseAt: '2026-12-10T09:30:00.000Z', gitSummary: summary() }))).toBe('unknown');
    // A record at the same time as the last use counts.
    expect(recordedWork(devspace({ lastSeenInUseAt: '2026-12-10T09:00:00.000Z', gitSummary: summary() }))).toBe('none');
  });
});

describe('goneSince and removalTime', () => {
  it('reads the time of the first answer "gone"', () => {
    expect(goneSince(devspace())).toBeUndefined();
    expect(goneSince(devspace({ repositoryGoneSince: 'not a time' }))).toBeUndefined();
    expect(goneSince(devspace({ repositoryGoneSince: '2026-12-16T08:00:00.000Z' }))).toBe(Date.parse('2026-12-16T08:00:00.000Z'));
  });

  it('adds whole days', () => {
    expect(removalTime(1000, 7)).toBe(1000 + 7 * DAY);
  });
});

describe('deletedRepositoriesOf', () => {
  it('has the defaults remove and 7 days', () => {
    expect(deletedRepositoriesOf({})).toEqual({ mode: 'remove', days: 7 });
  });

  it('keeps the days between 1 and 90, as whole days', () => {
    expect(deletedRepositoriesOf({ deletedRepositories: 'ask', deletedRepositoriesDays: 0 })).toEqual({ mode: 'ask', days: 1 });
    expect(deletedRepositoriesOf({ deletedRepositoriesDays: 365 }).days).toBe(90);
    expect(deletedRepositoriesOf({ deletedRepositoriesDays: 2.4 }).days).toBe(2);
    expect(deletedRepositoriesOf({ deletedRepositoriesDays: Number.NaN }).days).toBe(7);
  });
});

describe('removalPlan', () => {
  const NOW = Date.parse('2026-12-16T08:00:00.000Z');
  const gone = devspace({ repositoryGoneSince: '2026-12-16T08:00:00.000Z' });
  // Announced at the first check, 2026-12-16 08:00, and checked again one hour ago.
  const counting = devspace({
    repositoryGoneSince: '2026-12-16T08:00:00.000Z',
    repositoryRemovalFrom: '2026-12-16T08:00:00.000Z',
    repositoryRemovalDays: 7,
    repositoryGoneCheckedAt: '2026-12-18T07:00:00.000Z',
  });

  it('is notGone without an answer "gone"', () => {
    expect(removalPlan(devspace(), {}, 'none', NOW)).toEqual({ kind: 'notGone' });
  });

  it('removes nothing with the settings ask and keep', () => {
    expect(removalPlan(gone, { deletedRepositories: 'ask' }, 'none', NOW)).toEqual({ kind: 'noRemoval', mode: 'ask' });
    expect(removalPlan(gone, { deletedRepositories: 'keep' }, 'none', NOW)).toEqual({ kind: 'noRemoval', mode: 'keep' });
  });

  it('keeps a devspace after Keep Devspace, with work, and with an unknown Git state', () => {
    expect(removalPlan({ ...counting, keepWhenRepositoryGone: true }, {}, 'none', NOW)).toEqual({ kind: 'kept' });
    expect(removalPlan(counting, {}, 'some', NOW)).toEqual({ kind: 'localWork' });
    expect(removalPlan(counting, {}, 'unknown', NOW)).toEqual({ kind: 'unknownWork' });
  });

  it('removes after the days of the setting, counted from the announced start', () => {
    const at = Date.parse('2026-12-18T08:00:00.000Z');
    expect(removalPlan(counting, {}, 'none', at)).toEqual({ kind: 'removal', at: Date.parse('2026-12-23T08:00:00.000Z') });
  });

  it('counts the days from now after a change of the setting of the days, never from the announced start', () => {
    const at = Date.parse('2026-12-21T08:00:00.000Z');
    // Fewer days would have passed already (16 Dec + 3 days): the next check announces a new day instead.
    expect(removalPlan(counting, { deletedRepositoriesDays: 3 }, 'none', at)).toEqual({ kind: 'removal', at: at + 3 * DAY });
    expect(removalPlan(counting, { deletedRepositoriesDays: 30 }, 'none', at)).toEqual({ kind: 'removal', at: at + 30 * DAY });
  });

  it('counts the days from now when they never counted (the next check announces them)', () => {
    // The first answer "gone" came with the setting ask: no start of the days is recorded.
    const since = devspace({ repositoryGoneSince: '2026-12-01T08:00:00.000Z', repositoryGoneCheckedAt: '2026-12-16T07:00:00.000Z' });
    expect(removalPlan(since, {}, 'none', NOW)).toEqual({ kind: 'removal', at: NOW + 7 * DAY });
  });

  it('counts the days from now after more than the days without a check', () => {
    // The last check was 8 days ago: VS Code was closed, or the devspace was on another Docker host.
    const late = Date.parse('2026-12-26T08:00:01.000Z');
    expect(removalPlan(counting, {}, 'none', late)).toEqual({ kind: 'removal', at: late + 7 * DAY });
    // Exactly the days since the last check still count from the announced start.
    const inTime = Date.parse('2026-12-25T07:00:00.000Z');
    expect(removalPlan(counting, {}, 'none', inTime)).toEqual({ kind: 'removal', at: Date.parse('2026-12-23T08:00:00.000Z') });
  });
});

describe('applyRepositoryAnswers', () => {
  const NOW = '2026-12-16T08:00:00.000Z';
  const none = () => 'none' as const;

  it('records the first answer "gone" once, names it once, and announces the day of the removal once', () => {
    const entries = [devspace({ id: 'a' }), devspace({ id: 'b', repositoryGoneSince: '2026-12-10T08:00:00.000Z' }), devspace({ id: 'c' })];
    const answers = new Map<string, RepositoryAnswer>([
      ['a', { kind: 'gone' }],
      ['b', { kind: 'gone' }],
      ['c', { kind: 'unknown' }],
    ]);
    expect(applyRepositoryAnswers(entries, answers, NOW, {}, none)).toEqual({ first: ['a'], announced: ['a', 'b'] });
    expect(entries[0]).toMatchObject({ repositoryGoneSince: NOW, repositoryRemovalFrom: NOW, repositoryRemovalDays: 7, repositoryGoneCheckedAt: NOW });
    // The first answer stays; the days of b count from this check, which announces them.
    expect(entries[1]).toMatchObject({ repositoryGoneSince: '2026-12-10T08:00:00.000Z', repositoryRemovalFrom: NOW, repositoryGoneCheckedAt: NOW });
    // An unknown answer changes nothing.
    expect(entries[2]).not.toHaveProperty('repositoryGoneSince');
    expect(entries[2]).not.toHaveProperty('repositoryGoneCheckedAt');
    const next = '2026-12-17T08:00:00.000Z';
    expect(applyRepositoryAnswers(entries, answers, next, {}, none)).toEqual({ first: [], announced: [] });
    expect(entries[0]).toMatchObject({ repositoryGoneSince: NOW, repositoryRemovalFrom: NOW, repositoryGoneCheckedAt: next });
  });

  it('announces no day with the settings ask and keep, after Keep Devspace, and with work', () => {
    const answers = new Map<string, RepositoryAnswer>([['a', { kind: 'gone' }]]);
    for (const [settings, entry, work] of [
      [{ deletedRepositories: 'ask' }, devspace({ id: 'a' }), 'none'],
      [{ deletedRepositories: 'keep' }, devspace({ id: 'a' }), 'none'],
      [{}, devspace({ id: 'a', keepWhenRepositoryGone: true }), 'none'],
      [{}, devspace({ id: 'a' }), 'some'],
      [{}, devspace({ id: 'a' }), 'unknown'],
    ] as const) {
      const entries = [{ ...entry }];
      expect(applyRepositoryAnswers(entries, answers, NOW, settings, () => work)).toEqual({ first: ['a'], announced: [] });
      expect(entries[0]).toMatchObject({ repositoryGoneSince: NOW, repositoryGoneCheckedAt: NOW });
      expect(entries[0]).not.toHaveProperty('repositoryRemovalFrom');
    }
  });

  it('stops the days when the work changes, and announces them again when it is on GitHub again', () => {
    const entries = [devspace({ id: 'a' })];
    const answers = new Map<string, RepositoryAnswer>([['a', { kind: 'gone' }]]);
    applyRepositoryAnswers(entries, answers, NOW, {}, none);
    expect(entries[0].repositoryRemovalFrom).toBe(NOW);
    expect(applyRepositoryAnswers(entries, answers, '2026-12-17T08:00:00.000Z', {}, () => 'some')).toEqual({ first: [], announced: [] });
    expect(entries[0]).not.toHaveProperty('repositoryRemovalFrom');
    expect(applyRepositoryAnswers(entries, answers, '2026-12-18T08:00:00.000Z', {}, none)).toEqual({ first: [], announced: ['a'] });
    expect(entries[0].repositoryRemovalFrom).toBe('2026-12-18T08:00:00.000Z');
  });

  it('announces the days again after a change of the setting to remove', () => {
    const entries = [devspace({ id: 'a' })];
    const answers = new Map<string, RepositoryAnswer>([['a', { kind: 'gone' }]]);
    applyRepositoryAnswers(entries, answers, NOW, { deletedRepositories: 'keep' }, none);
    expect(entries[0]).not.toHaveProperty('repositoryRemovalFrom');
    const later = '2026-12-30T08:00:00.000Z';
    expect(applyRepositoryAnswers(entries, answers, later, {}, none)).toEqual({ first: [], announced: ['a'] });
    expect(entries[0]).toMatchObject({ repositoryGoneSince: NOW, repositoryRemovalFrom: later });
  });

  it('announces the days again after more than the days without a check', () => {
    const entries = [devspace({ id: 'a', repositoryGoneSince: NOW, repositoryRemovalFrom: NOW, repositoryRemovalDays: 7, repositoryGoneCheckedAt: NOW })];
    const answers = new Map<string, RepositoryAnswer>([['a', { kind: 'gone' }]]);
    // 7 days after the last check: the days still count.
    expect(applyRepositoryAnswers(entries, answers, '2026-12-23T08:00:00.000Z', {}, none)).toEqual({ first: [], announced: [] });
    expect(entries[0].repositoryRemovalFrom).toBe(NOW);
    // 8 days after that check: a new notice with a new day.
    const late = '2026-12-31T08:00:00.000Z';
    expect(applyRepositoryAnswers(entries, answers, late, {}, none)).toEqual({ first: [], announced: ['a'] });
    expect(entries[0].repositoryRemovalFrom).toBe(late);
  });

  it('announces the days again after a change of the setting of the days', () => {
    const entries = [devspace({ id: 'a', repositoryGoneSince: NOW, repositoryRemovalFrom: NOW, repositoryRemovalDays: 30, repositoryGoneCheckedAt: NOW })];
    const answers = new Map<string, RepositoryAnswer>([['a', { kind: 'gone' }]]);
    const next = '2026-12-21T08:00:00.000Z';
    expect(applyRepositoryAnswers(entries, answers, next, { deletedRepositoriesDays: 3 }, none)).toEqual({ first: [], announced: ['a'] });
    expect(entries[0]).toMatchObject({ repositoryRemovalFrom: next, repositoryRemovalDays: 3 });
    expect(applyRepositoryAnswers(entries, answers, '2026-12-22T08:00:00.000Z', { deletedRepositoriesDays: 3 }, none)).toEqual({ first: [], announced: [] });
  });

  it('keeps the days with a refresh interval of the list that is longer than the days', () => {
    // 1 day, and a check every 2 days (refreshIntervalMinutes 2880): the days still count, and the day has come.
    const settings = { deletedRepositoriesDays: 1, refreshIntervalMinutes: 2880 };
    const entries = [devspace({ id: 'a', repositoryGoneSince: NOW, repositoryRemovalFrom: NOW, repositoryRemovalDays: 1, repositoryGoneCheckedAt: NOW })];
    const answers = new Map<string, RepositoryAnswer>([['a', { kind: 'gone' }]]);
    const next = '2026-12-18T08:00:00.000Z';
    expect(applyRepositoryAnswers(entries, answers, next, settings, none)).toEqual({ first: [], announced: [] });
    expect(removalPlan(entries[0], settings, 'none', Date.parse(next))).toEqual({ kind: 'removal', at: Date.parse('2026-12-17T08:00:00.000Z') });
    // Longer than twice the interval: the days count again.
    expect(applyRepositoryAnswers(entries, answers, '2026-12-22T08:00:01.000Z', settings, none)).toEqual({ first: [], announced: ['a'] });
  });

  it('removes the record and Keep Devspace at an answer "found", and takes its ID', () => {
    const entries = [
      devspace({ id: 'a', repositoryGoneSince: NOW, repositoryGoneCheckedAt: NOW, repositoryRemovalFrom: NOW, repositoryRemovalDays: 7, keepWhenRepositoryGone: true, repositoryId: 'R_old' }),
      devspace({ id: 'b' }),
      devspace({ id: 'c', repositoryId: 'R_c' }),
    ];
    const answers = new Map<string, RepositoryAnswer>([
      ['a', { kind: 'found', id: 'R_new' }],
      ['b', { kind: 'found', id: 'R_b' }],
      ['c', { kind: 'found' }],
    ]);
    expect(applyRepositoryAnswers(entries, answers, NOW, {}, none)).toEqual({ first: [], announced: [] });
    for (const field of ['repositoryGoneSince', 'repositoryGoneCheckedAt', 'repositoryRemovalFrom', 'repositoryRemovalDays', 'keepWhenRepositoryGone']) {
      expect(entries[0]).not.toHaveProperty(field);
    }
    expect(entries[0].repositoryId).toBe('R_new');
    expect(entries[1].repositoryId).toBe('R_b');
    // An answer without an ID keeps the recorded one.
    expect(entries[2].repositoryId).toBe('R_c');
  });

  it('changes nothing for a devspace without an answer', () => {
    const entries = [devspace({ id: 'a', repositoryGoneSince: NOW, keepWhenRepositoryGone: true })];
    expect(applyRepositoryAnswers(entries, new Map(), '2026-12-20T08:00:00.000Z', {}, none)).toEqual({ first: [], announced: [] });
    expect(entries[0]).toMatchObject({ repositoryGoneSince: NOW, keepWhenRepositoryGone: true });
  });
});

describe('automaticRemovalRefusal', () => {
  // Announced on 16 Dec with 7 days: due on 23 Dec 08:00.
  const gone = devspace({
    repositoryGoneSince: '2026-12-16T08:00:00.000Z',
    repositoryRemovalFrom: '2026-12-16T08:00:00.000Z',
    repositoryRemovalDays: 7,
    gitSummary: summary(),
  });
  const DUE = Date.parse('2026-12-23T08:00:00.000Z');

  it('allows the removal of a gone devspace without work on its day, and of one whose files are missing', () => {
    expect(automaticRemovalRefusal(gone, true, DUE)).toBeUndefined();
    expect(automaticRemovalRefusal({ ...gone, gitSummary: summary({ uncommittedFiles: 1 }) }, false, DUE + DAY)).toBeUndefined();
  });

  it('refuses after Keep Devspace, an answer "found", and with work or an unknown Git state', () => {
    expect(automaticRemovalRefusal({ ...gone, keepWhenRepositoryGone: true }, true, DUE)).toBe('Keep Devspace was chosen for it');
    expect(automaticRemovalRefusal({ ...gone, repositoryGoneSince: undefined }, true, DUE)).toBe('GitHub lists its repository again');
    expect(automaticRemovalRefusal({ ...gone, gitSummary: summary({ stashes: 1 }) }, true, DUE)).toContain('work that is not on GitHub');
    expect(automaticRemovalRefusal({ ...gone, lastSeenInUseAt: '2026-12-11T08:00:00.000Z' }, true, DUE)).toContain('is not known');
  });

  it('refuses without an announced day, and before it', () => {
    expect(automaticRemovalRefusal({ ...gone, repositoryRemovalFrom: undefined }, true, DUE)).toBe('no day of its removal is announced');
    expect(automaticRemovalRefusal({ ...gone, repositoryRemovalDays: undefined }, true, DUE)).toBe('no day of its removal is announced');
    expect(automaticRemovalRefusal(gone, true, DUE - 1)).toBe('the announced day of its removal has not come');
  });
});

describe('the texts', () => {
  it('names the work in words', () => {
    expect(workInWords({ uncommittedFiles: 1, unpushedCommits: 3, stashes: 0 })).toBe('1 uncommitted file, 3 unpushed commits');
    expect(workInWords({ uncommittedFiles: 2, unpushedCommits: 1, stashes: 2 })).toBe('2 uncommitted files, 1 unpushed commit, 2 stashes');
    expect(workInWords({ uncommittedFiles: 0, unpushedCommits: 0, stashes: 1 })).toBe('1 stash');
    expect(workInWords({ uncommittedFiles: 0, unpushedCommits: 0 })).toBe('');
  });

  it('formats a day with and without the year, also with an unknown locale', () => {
    const time = Date.parse('2026-12-23T12:00:00.000Z');
    expect(formatDay(time, 'en-GB')).toBe('23 Dec');
    expect(formatDay(time, 'en-GB', true)).toBe('23 Dec 2026');
    expect(formatDay(time, 'not a locale!', true)).toContain('2026');
  });

  it('names the account in the texts only when it is known', () => {
    expect(GoneTexts.gone('acme/shop', 'octocat')).toBe('GitHub no longer lists acme/shop for octocat: the repository was deleted, or the access was removed.');
    expect(GoneTexts.gone('acme/shop')).toBe('GitHub no longer lists acme/shop: the repository was deleted, or the access was removed.');
    expect(GoneTexts.removed('acme/shop', '16 Dec 2026', 'octocat')).toBe(
      'Devspaces removed the devspace of acme/shop, because GitHub has not listed the repository for octocat since 16 Dec 2026.',
    );
    expect(GoneTexts.goneTooltip('16 Dec 2026, 08:00', '')).not.toContain(' for ');
    expect(GoneTexts.removalOn('23 Dec')).toBe('removal on 23 Dec');
  });
});
