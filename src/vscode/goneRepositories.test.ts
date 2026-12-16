// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The window's part of R-DS-012: the record of the answers, the notifications, and the automatic removal of the
// devspaces whose repository is gone, with a registry in a temporary folder.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('vscode', async () => (await import('./testing/fakeVscode')).fakeVscode);

import type { RepositoryAnswer } from '../core/goneRepositories';
import type { Clock, Logger } from '../core/ports';
import { StoragePaths } from '../core/storage/paths';
import { DevspaceRegistry } from '../core/storage/registry';
import type { Devspace, ExtensionSettings, GitSummary } from '../core/types';
import { GoneRepositories, type GoneRepositoriesDeps } from './goneRepositories';
import type { RepositoryRow } from './treeModel';

const ID_A = '3f2a9c1e-5b7d-4e8a-9c0f-2d1e6a7b8c9d';
const ID_B = '7c1d2e3f-0000-4000-8000-000000000002';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-16T08:00:00.000Z');

function summary(overrides: Partial<GitSummary> = {}): GitSummary {
  return { branch: 'main', uncommittedFiles: 0, unpushedCommits: 0, stashes: 0, recordedAt: '2026-12-15T09:00:00.000Z', ...overrides };
}

function devspace(id: string, repository: string, extra: Partial<Devspace> = {}): Devspace {
  const name = `devspaces-${repository.replace('/', '-')}-${id.slice(0, 8)}`;
  return {
    id,
    repository,
    configPath: '.devcontainer/devcontainer.json',
    volumeName: name,
    containerName: name,
    createdAt: '2026-12-01T08:00:00.000Z',
    lastUsedAt: '2026-12-15T08:00:00.000Z',
    owner: { id: '1001', login: 'octo' },
    gitSummary: summary(),
    ...extra,
  };
}

interface Shown {
  kind: 'info' | 'warning';
  message: string;
  buttons: string[];
}

let root: string;
let registry: DevspaceRegistry;
let now: number;
let shown: Shown[];
let answerOfNotification: string | undefined;
let rows: RepositoryRow[];
let engineAnswered: boolean;
let settings: ExtensionSettings;
let logs: string[];
let deps: GoneRepositoriesDeps;
let remove: Mock<(entry: Devspace) => Promise<boolean>>;
let deleteDevspace: Mock<(devspaceId: string) => Promise<void>>;
let openDevspace: Mock<(devspaceId: string) => Promise<void>>;
let refreshStates: Mock<() => Promise<void>>;
let showLog: Mock<() => void>;

const clock: Clock = { now: () => now };

function row(entry: Devspace, extra: Partial<RepositoryRow> = {}): RepositoryRow {
  return { devspace: entry, state: 'stopped', ...extra } as RepositoryRow;
}

async function seed(...entries: Devspace[]): Promise<void> {
  fs.writeFileSync(new StoragePaths(root).registry, JSON.stringify({ version: 1, devspaces: entries }));
}

function handler(): GoneRepositories {
  return new GoneRepositories(deps);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'devspaces-gone-'));
  now = T0;
  registry = new DevspaceRegistry(new StoragePaths(root), clock);
  shown = [];
  answerOfNotification = undefined;
  rows = [];
  engineAnswered = true;
  settings = {} as ExtensionSettings;
  logs = [];
  remove = vi.fn(async (entry: Devspace) => {
    await registry.remove(entry.id);
    return true;
  });
  deleteDevspace = vi.fn(async (_devspaceId: string) => undefined);
  openDevspace = vi.fn(async (_devspaceId: string) => undefined);
  refreshStates = vi.fn(async () => undefined);
  showLog = vi.fn(() => undefined);
  const logger: Logger = { info: (message) => logs.push(message), warn: (message) => logs.push(`WARN ${message}`), error: (message) => logs.push(`ERROR ${message}`), output() {} };
  deps = {
    logger,
    registry,
    settings: () => settings,
    clock,
    locale: () => 'en-GB',
    rows: () => rows,
    refreshStates,
    engineAnswered: () => engineAnswered,
    render: async () => undefined,
    loginOf: (entry) => entry.owner.login,
    remove,
    deleteDevspace,
    openDevspace,
    showLog,
    notify: (kind, message, ...buttons) => {
      shown.push({ kind, message, buttons });
      return Promise.resolve(answerOfNotification);
    },
  };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const gone = (): ReadonlyMap<string, RepositoryAnswer> => new Map([[ID_A, { kind: 'gone' }]]);

describe('GoneRepositories: the first answer "gone"', () => {
  it('records its time and shows one notification with the day of the removal', async () => {
    await seed(devspace(ID_A, 'acme/shop'));
    rows = [row((await registry.get(ID_A))!)];
    const gr = handler();
    await gr.onChecked(gone());
    expect((await registry.get(ID_A))?.repositoryGoneSince).toBe('2026-12-16T08:00:00.000Z');
    expect(shown).toEqual([
      {
        kind: 'info',
        message:
          'GitHub no longer lists acme/shop for octo: the repository was deleted, or the access was removed. Devspaces removes its devspace on 23 Dec 2026, if GitHub still does not list the repository then.',
        buttons: ['Keep Devspace', 'Delete Now…', 'Show Details'],
      },
    ]);
    // A second answer "gone" shows nothing and keeps the time.
    now = T0 + DAY;
    await gr.onChecked(gone());
    expect(shown).toHaveLength(1);
    expect((await registry.get(ID_A))?.repositoryGoneSince).toBe('2026-12-16T08:00:00.000Z');
    // Nothing was removed before the days passed, and the states were not read for it.
    expect(remove).not.toHaveBeenCalled();
    expect(refreshStates).not.toHaveBeenCalled();
  });

  it('names the work of a devspace with work, and offers Open Devspace', async () => {
    await seed(devspace(ID_A, 'acme/shop', { gitSummary: summary({ uncommittedFiles: 1, unpushedCommits: 3 }) }));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(shown[0].kind).toBe('warning');
    expect(shown[0].message).toContain('(1 uncommitted file, 3 unpushed commits)');
    expect(shown[0].buttons).toEqual(['Open Devspace', 'Delete…', 'Show Details']);
  });

  it('takes the counts of a running devspace from its row', async () => {
    await seed(devspace(ID_A, 'acme/shop'));
    rows = [row((await registry.get(ID_A))!, { state: 'running', counts: { uncommittedFiles: 0, unpushedCommits: 2, stashes: 0 } } as Partial<RepositoryRow>)];
    await handler().onChecked(gone());
    expect(shown[0].message).toContain('(2 unpushed commits)');
  });

  it('says that the Git state is not known when no record is newer than the last use', async () => {
    await seed(devspace(ID_A, 'acme/shop', { lastSeenInUseAt: '2026-12-15T10:00:00.000Z' }));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(shown[0].kind).toBe('warning');
    expect(shown[0].message).toContain('does not know whether its devspace holds work');
  });

  it('with the setting ask, says that nothing is removed; with keep, shows nothing', async () => {
    await seed(devspace(ID_A, 'acme/shop'), devspace(ID_B, 'acme/web'));
    settings = { deletedRepositories: 'ask' } as ExtensionSettings;
    await handler().onChecked(gone());
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toContain('does not remove its devspace by itself (setting Deleted Repositories)');
    expect(shown[0].buttons).toEqual(['Delete…', 'Show Details']);
    settings = { deletedRepositories: 'keep' } as ExtensionSettings;
    await handler().onChecked(new Map([[ID_B, { kind: 'gone' }]]));
    expect(shown).toHaveLength(1);
    // The time is recorded in every mode.
    expect((await registry.get(ID_B))?.repositoryGoneSince).toBeDefined();
  });

  it('runs the buttons: Keep Devspace, Delete Now…, Open Devspace and Show Details', async () => {
    await seed(devspace(ID_A, 'acme/shop'));
    answerOfNotification = 'Keep Devspace';
    await handler().onChecked(gone());
    await vi.waitFor(async () => expect((await registry.get(ID_A))?.keepWhenRepositoryGone).toBe(true), { timeout: 2000 });

    await seed(devspace(ID_A, 'acme/shop'));
    answerOfNotification = 'Delete Now…';
    await handler().onChecked(gone());
    await vi.waitFor(() => expect(deleteDevspace).toHaveBeenCalledWith(ID_A), { timeout: 2000 });

    await seed(devspace(ID_A, 'acme/shop', { gitSummary: summary({ stashes: 1 }) }));
    answerOfNotification = 'Open Devspace';
    await handler().onChecked(gone());
    await vi.waitFor(() => expect(openDevspace).toHaveBeenCalledWith(ID_A), { timeout: 2000 });

    await seed(devspace(ID_A, 'acme/shop'));
    answerOfNotification = 'Show Details';
    await handler().onChecked(gone());
    await vi.waitFor(() => expect(showLog).toHaveBeenCalled(), { timeout: 2000 });
  });
});

describe('GoneRepositories: an answer "found"', () => {
  it('removes the record and Keep Devspace, and logs it', async () => {
    await seed(devspace(ID_A, 'acme/shop', { repositoryGoneSince: '2026-12-10T08:00:00.000Z', keepWhenRepositoryGone: true }));
    await handler().onChecked(new Map([[ID_A, { kind: 'found', id: 'R_kgDOabc' }]]));
    const entry = await registry.get(ID_A);
    expect(entry?.repositoryGoneSince).toBeUndefined();
    expect(entry?.keepWhenRepositoryGone).toBeUndefined();
    expect(entry?.repositoryId).toBe('R_kgDOabc');
    expect(logs.join('\n')).toContain('GitHub lists the repository acme/shop again');
    expect(shown).toEqual([]);
  });
});

describe('GoneRepositories: the automatic removal', () => {
  const since = '2026-12-09T08:00:00.000Z';
  // Gone since 9 Dec, its day announced then, and checked again one hour ago: its day (16 Dec 08:00) has come.
  const counting: Partial<Devspace> = { repositoryGoneSince: since, repositoryRemovalFrom: since, repositoryRemovalDays: 7, repositoryGoneCheckedAt: new Date(T0 - 60 * 60 * 1000).toISOString() };

  it('removes a stopped devspace without work after the days, when a new read of the states reached the engine', async () => {
    await seed(devspace(ID_A, 'acme/shop', counting));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(refreshStates).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await registry.get(ID_A)).toBeUndefined();
    expect(shown).toEqual([
      {
        kind: 'info',
        message: 'Devspaces removed the devspace of acme/shop, because GitHub has not listed the repository for octo since 9 Dec 2026.',
        buttons: ['Show Details'],
      },
    ]);
  });

  it('removes nothing before the days passed, with another answer, or with the settings ask and keep', async () => {
    const sixDaysAgo = new Date(T0 - 6 * DAY).toISOString();
    await seed(devspace(ID_A, 'acme/shop', { repositoryGoneSince: sixDaysAgo, repositoryRemovalFrom: sixDaysAgo, repositoryRemovalDays: 7, repositoryGoneCheckedAt: new Date(T0 - DAY).toISOString() }));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
    expect(shown).toEqual([]);

    await seed(devspace(ID_A, 'acme/shop', counting));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(new Map([[ID_A, { kind: 'unknown' }]]));
    // Only a check that answers "gone" now removes.
    expect(remove).not.toHaveBeenCalled();

    for (const mode of ['ask', 'keep'] as const) {
      settings = { deletedRepositories: mode } as ExtensionSettings;
      await handler().onChecked(gone());
      expect(remove).not.toHaveBeenCalled();
    }
  });

  it('keeps a devspace with work, with an unknown Git state, and after Keep Devspace', async () => {
    for (const extra of [
      { gitSummary: summary({ unpushedCommits: 1 }) },
      { gitSummary: undefined },
      { lastUsedAt: '2026-12-15T10:00:00.000Z' },
      { keepWhenRepositoryGone: true },
    ] as Array<Partial<Devspace>>) {
      await seed(devspace(ID_A, 'acme/shop', { ...counting, ...extra }));
      rows = [row((await registry.get(ID_A))!)];
      await handler().onChecked(gone());
    }
    expect(remove).not.toHaveBeenCalled();
  });

  it('removes nothing while the engine did not answer the new read of the states (a stopped VM is not started)', async () => {
    await seed(devspace(ID_A, 'acme/shop', counting));
    rows = [row((await registry.get(ID_A))!)];
    engineAnswered = false;
    await handler().onChecked(gone());
    expect(refreshStates).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('Devspaces does not start it for this');
  });

  it('removes nothing that runs, whose state is unknown, whose services run, or that has no row', async () => {
    const extras: Array<Partial<RepositoryRow> | undefined> = [{ state: 'running' }, { state: 'updating' }, { stateUnknown: true }, { servicesRunning: true }, undefined];
    for (const extra of extras) {
      await seed(devspace(ID_A, 'acme/shop', counting));
      rows = extra === undefined ? [] : [row((await registry.get(ID_A))!, extra)];
      await handler().onChecked(gone());
    }
    expect(remove).not.toHaveBeenCalled();
  });

  it('removes a devspace whose files are missing also without a record of its Git state, as its row says', async () => {
    await seed(devspace(ID_A, 'acme/shop', { ...counting, gitSummary: undefined }));
    rows = [row((await registry.get(ID_A))!, { state: 'filesMissing' })];
    await handler().onChecked(gone());
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('removes a devspace whose files are missing, and one without a container', async () => {
    await seed(devspace(ID_A, 'acme/shop', counting), devspace(ID_B, 'acme/web', counting));
    rows = [row((await registry.get(ID_A))!, { state: 'filesMissing' }), row((await registry.get(ID_B))!, { state: 'noContainer' })];
    await handler().onChecked(new Map([[ID_A, { kind: 'gone' }], [ID_B, { kind: 'gone' }]]));
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it('shows no message when the removal did not remove the devspace', async () => {
    await seed(devspace(ID_A, 'acme/shop', counting));
    rows = [row((await registry.get(ID_A))!)];
    remove.mockImplementation(async () => false);
    await handler().onChecked(gone());
    expect(remove).toHaveBeenCalledTimes(1);
    expect(shown).toEqual([]);
    remove.mockImplementation(async () => {
      throw new Error('boom');
    });
    await handler().onChecked(gone());
    expect(shown).toEqual([]);
    expect(logs.join('\n')).toContain('WARN The devspace of acme/shop could not be removed: boom');
  });

  it('does not remove an entry that changed meanwhile (Keep Devspace in another window)', async () => {
    await seed(devspace(ID_A, 'acme/shop', counting));
    rows = [row((await registry.get(ID_A))!)];
    refreshStates.mockImplementation(async () => {
      await registry.updateDevspace(ID_A, (entry) => {
        entry.keepWhenRepositoryGone = true;
      });
    });
    await handler().onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('GoneRepositories: the notice of the day before each removal', () => {
  const since = '2026-12-01T08:00:00.000Z';

  it('announces a new day, and removes nothing, after a change of the setting from keep to remove', async () => {
    // Gone since 1 Dec with the setting keep: the days never counted.
    await seed(devspace(ID_A, 'acme/shop', { repositoryGoneSince: since, repositoryGoneCheckedAt: new Date(T0 - DAY).toISOString() }));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
    expect(shown).toEqual([
      {
        kind: 'info',
        message:
          'GitHub no longer lists acme/shop for octo: the repository was deleted, or the access was removed. Devspaces removes its devspace on 23 Dec 2026, if GitHub still does not list the repository then.',
        buttons: ['Keep Devspace', 'Delete Now…', 'Show Details'],
      },
    ]);
    expect((await registry.get(ID_A))?.repositoryRemovalFrom).toBe('2026-12-16T08:00:00.000Z');
    // At the announced day, the next check removes it.
    now = T0 + 7 * DAY;
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('announces a new day, and removes nothing, after more than the days without a check', async () => {
    // Its day (8 Dec) passed while no check ran for 9 days (VS Code was closed, another Docker host was selected).
    await seed(devspace(ID_A, 'acme/shop', { repositoryGoneSince: since, repositoryRemovalFrom: since, repositoryRemovalDays: 7, repositoryGoneCheckedAt: new Date(T0 - 9 * DAY).toISOString() }));
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toContain('removes its devspace on 23 Dec 2026');
  });

  it('announces a new day, and removes nothing before it, after fewer days in the setting', async () => {
    // Announced on 1 Dec with 30 days (31 Dec); now the setting says 3 days, which would have passed on 4 Dec.
    await seed(devspace(ID_A, 'acme/shop', { repositoryGoneSince: since, repositoryRemovalFrom: since, repositoryRemovalDays: 30, repositoryGoneCheckedAt: new Date(T0 - DAY).toISOString() }));
    settings = { deletedRepositoriesDays: 3 } as ExtensionSettings;
    rows = [row((await registry.get(ID_A))!)];
    await handler().onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toContain('removes its devspace on 19 Dec 2026');
  });

  it('announces a new day after Allow Automatic Removal', async () => {
    await seed(devspace(ID_A, 'acme/shop', { repositoryGoneSince: since, repositoryRemovalFrom: since, repositoryRemovalDays: 7, repositoryGoneCheckedAt: new Date(T0 - DAY).toISOString(), keepWhenRepositoryGone: true }));
    rows = [row((await registry.get(ID_A))!)];
    const gr = handler();
    await gr.onChecked(gone());
    expect(shown).toEqual([]);
    expect((await registry.get(ID_A))?.repositoryRemovalFrom).toBeUndefined();
    await gr.allowRemoval(ID_A);
    rows = [row((await registry.get(ID_A))!)];
    await gr.onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toContain('removes its devspace on 23 Dec 2026');
  });

  it('records nothing and removes nothing while the list of the devspaces waits for its restore', async () => {
    const counting = devspace(ID_A, 'acme/shop', { repositoryGoneSince: since, repositoryRemovalFrom: since, repositoryRemovalDays: 7, repositoryGoneCheckedAt: new Date(T0 - DAY).toISOString() });
    // An invalid entry: the next write would drop it, so the registry is not clean.
    fs.writeFileSync(new StoragePaths(root).registry, JSON.stringify({ version: 1, devspaces: [counting, { id: 'broken' }] }));
    rows = [row(counting)];
    await handler().onChecked(gone());
    expect(remove).not.toHaveBeenCalled();
    expect(refreshStates).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    expect((await registry.get(ID_A))?.repositoryGoneCheckedAt).toBe(counting.repositoryGoneCheckedAt);
    expect(logs.join('\n')).toContain('waits for its restore');
  });
});

describe('GoneRepositories: one check at a time', () => {
  it('handles the answers of the newest check that waited, and never rejects', async () => {
    await seed(devspace(ID_A, 'acme/shop'), devspace(ID_B, 'acme/web'));
    const gr = handler();
    const first = gr.onChecked(gone());
    // Two checks while the first runs: only the newest one is handled after it.
    void gr.onChecked(new Map([[ID_B, { kind: 'unknown' }]]));
    const last = gr.onChecked(new Map([[ID_B, { kind: 'gone' }]]));
    await Promise.all([first, last]);
    expect(shown.map((each) => each.message.split(':')[0])).toEqual(['GitHub no longer lists acme/shop for octo', 'GitHub no longer lists acme/web for octo']);
    deps.render = async () => {
      throw new Error('render failed');
    };
    await expect(handler().onChecked(gone())).resolves.toBeUndefined();
    expect(logs.join('\n')).toContain('could not be handled: render failed');
  });
});
