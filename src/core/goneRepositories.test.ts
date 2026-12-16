// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// Devspaces whose repository is gone (R-DS-012): the rules without `vscode`.
import { describe, expect, it } from 'vitest';
import {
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
  const gone = devspace({ repositoryGoneSince: '2026-12-16T08:00:00.000Z' });

  it('is notGone without an answer "gone"', () => {
    expect(removalPlan(devspace(), {}, 'none')).toEqual({ kind: 'notGone' });
  });

  it('removes nothing with the settings ask and keep', () => {
    expect(removalPlan(gone, { deletedRepositories: 'ask' }, 'none')).toEqual({ kind: 'noRemoval', mode: 'ask' });
    expect(removalPlan(gone, { deletedRepositories: 'keep' }, 'none')).toEqual({ kind: 'noRemoval', mode: 'keep' });
  });

  it('keeps a devspace after Keep Devspace, with work, and with an unknown Git state', () => {
    expect(removalPlan({ ...gone, keepWhenRepositoryGone: true }, {}, 'none')).toEqual({ kind: 'kept' });
    expect(removalPlan(gone, {}, 'some')).toEqual({ kind: 'localWork' });
    expect(removalPlan(gone, {}, 'unknown')).toEqual({ kind: 'unknownWork' });
  });

  it('removes after the days of the setting, counted from the first answer "gone"', () => {
    expect(removalPlan(gone, {}, 'none')).toEqual({ kind: 'removal', at: Date.parse('2026-12-23T08:00:00.000Z') });
    expect(removalPlan(gone, { deletedRepositoriesDays: 1 }, 'none')).toEqual({ kind: 'removal', at: Date.parse('2026-12-17T08:00:00.000Z') });
  });
});

describe('applyRepositoryAnswers', () => {
  const NOW = '2026-12-16T08:00:00.000Z';

  it('records the first answer "gone" once and names it once', () => {
    const entries = [devspace({ id: 'a' }), devspace({ id: 'b', repositoryGoneSince: '2026-12-10T08:00:00.000Z' }), devspace({ id: 'c' })];
    const answers = new Map<string, RepositoryAnswer>([
      ['a', { kind: 'gone' }],
      ['b', { kind: 'gone' }],
      ['c', { kind: 'unknown' }],
    ]);
    expect(applyRepositoryAnswers(entries, answers, NOW)).toEqual(['a']);
    expect(entries[0].repositoryGoneSince).toBe(NOW);
    // The days count from the first answer.
    expect(entries[1].repositoryGoneSince).toBe('2026-12-10T08:00:00.000Z');
    // An unknown answer changes nothing.
    expect(entries[2].repositoryGoneSince).toBeUndefined();
    expect(applyRepositoryAnswers(entries, answers, '2026-12-17T08:00:00.000Z')).toEqual([]);
    expect(entries[0].repositoryGoneSince).toBe(NOW);
  });

  it('removes the record and Keep Devspace at an answer "found", and takes its ID', () => {
    const entries = [
      devspace({ id: 'a', repositoryGoneSince: NOW, keepWhenRepositoryGone: true, repositoryId: 'R_old' }),
      devspace({ id: 'b' }),
      devspace({ id: 'c', repositoryId: 'R_c' }),
    ];
    const answers = new Map<string, RepositoryAnswer>([
      ['a', { kind: 'found', id: 'R_new' }],
      ['b', { kind: 'found', id: 'R_b' }],
      ['c', { kind: 'found' }],
    ]);
    expect(applyRepositoryAnswers(entries, answers, NOW)).toEqual([]);
    expect(entries[0]).not.toHaveProperty('repositoryGoneSince');
    expect(entries[0]).not.toHaveProperty('keepWhenRepositoryGone');
    expect(entries[0].repositoryId).toBe('R_new');
    expect(entries[1].repositoryId).toBe('R_b');
    // An answer without an ID keeps the recorded one.
    expect(entries[2].repositoryId).toBe('R_c');
  });

  it('changes nothing for a devspace without an answer', () => {
    const entries = [devspace({ id: 'a', repositoryGoneSince: NOW, keepWhenRepositoryGone: true })];
    expect(applyRepositoryAnswers(entries, new Map(), '2026-12-20T08:00:00.000Z')).toEqual([]);
    expect(entries[0]).toMatchObject({ repositoryGoneSince: NOW, keepWhenRepositoryGone: true });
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
