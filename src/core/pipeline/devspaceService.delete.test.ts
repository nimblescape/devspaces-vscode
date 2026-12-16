// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// Mutation tests: Delete's wait for the busy mark of another window (markBusyWaiting), its quiet clear, and
// deleteInWorker (a missing devspace, the Docker host and signal it sends, one Delete per repository at a time, a
// cancel answered by the worker).
import { describe, expect, it } from 'vitest';
import { UserFacingError } from '../errors';
import { HelperOperationError } from '../helperChannel/helperChannel';
import { OP_DELETE } from '../helperChannel/protocol';
import type { BusyMark, Devspace } from '../types';
import type { BusyMarkResult, DevspaceBusyMarks } from './busyMarks';
import { PipelineTexts } from './operationBase';
import { BASE_IMAGE, DIGEST_OLD, ENV_ID, REPO, createHarness, seedDevspace, type Harness, type HarnessOverrides } from './devspaceService.testkit';

const OTHER: BusyMark = { operation: 'update', since: '2026-09-24T15:39:00.000Z', pid: 999, windowId: 'window-2' };
const SOURCE = '0123456789abcdef0123456789abcdef';

/** A service whose busy marks answer from `script` (per call), then the real entry. */
function scripted(script: ('conflict' | 'missing')[], overrides: HarnessOverrides = {}) {
  const holder: { h?: Harness } = {};
  const calls: string[] = [];
  const busyMarks: DevspaceBusyMarks = {
    mark: async (id, op): Promise<BusyMarkResult> => {
      calls.push(`mark ${op}`);
      const next = script.shift();
      if (next === 'conflict') return { conflict: OTHER };
      if (next === 'missing') return undefined;
      const env = (await holder.h!.registry.get(id)) as Devspace;
      return { devspace: { ...env, busy: { operation: op, since: 'x', pid: 1, windowId: 'w' } } };
    },
    clear: async () => void calls.push('clear'),
  };
  const h = createHarness({ busyMarks, ...overrides });
  holder.h = h;
  return { h, calls };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then((v) => ({ resolved: v }), (e: unknown) => e);
}

describe('the wait of Delete for the busy mark of another window', () => {
  it('waits while another window keeps the mark, then deletes', async () => {
    const { h, calls } = scripted(['conflict', 'conflict']);
    await seedDevspace(h, { container: 'running' });
    await h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] });
    expect(calls.filter((c) => c.startsWith('mark'))).toEqual(['mark delete', 'mark delete', 'mark delete']);
    expect(h.sleeps).toEqual([500, 500]);
    expect(await h.registry.get(ENV_ID)).toBeUndefined();
    h.cleanup();
  });

  it('gives up after busyWaitMs / 500 waits', async () => {
    const { h, calls } = scripted(Array(20).fill('conflict'));
    await seedDevspace(h, { container: 'running' });
    const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] }));
    expect(error).toBeInstanceOf(UserFacingError);
    expect((error as Error).message).toBe(PipelineTexts.devspaceBusy(REPO));
    expect(calls.filter((c) => c.startsWith('mark')).length).toBe(5);
    expect(h.sleeps.length).toBe(4);
    expect(await h.registry.get(ENV_ID)).toBeDefined();
    h.cleanup();
  });

  it('an entry that disappears during the wait fails the Delete', async () => {
    const { h } = scripted(['conflict', 'missing']);
    await seedDevspace(h, { container: 'running' });
    const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] }));
    expect(error).toBeInstanceOf(UserFacingError);
    expect(h.docker.containers.size).toBe(1);
    h.cleanup();
  });

  it('a cancel during the wait ends it, even when the sleep itself does not notice', async () => {
    const controller = new AbortController();
    const { h } = scripted(['conflict', 'conflict'], { sleep: async () => void controller.abort() });
    await seedDevspace(h, { container: 'running' });
    const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, signal: controller.signal, additionalVolumesToRemove: [] }));
    expect(error).toMatchObject({ code: 'cancelled' });
    h.cleanup();
  });

  it('the wait gets the signal of the operation', async () => {
    const controller = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const { h } = scripted(['conflict'], { sleep: async (_ms, signal) => void signals.push(signal) });
    await seedDevspace(h, { container: 'running' });
    await h.service.delete(ENV_ID, { progress: h.progress, signal: controller.signal, additionalVolumesToRemove: [] });
    expect(signals).toEqual([controller.signal]);
    h.cleanup();
  });
});

describe('setBusyMark of a pipeline run and its quiet clear', () => {
  it('a mark of another window that appears after the wait refuses the run', async () => {
    const { h } = scripted(['conflict']);
    await seedDevspace(h, { container: 'running', record: { images: { [BASE_IMAGE]: DIGEST_OLD } } });
    const error = await caught(h.service.open({ repository: REPO, defaultBranch: 'main', configPaths: ['.devcontainer/devcontainer.json'], trusted: true }, { progress: h.progress }));
    expect(error).toBeInstanceOf(UserFacingError);
    expect((error as Error).message).toBe(PipelineTexts.devspaceBusy(REPO));
    h.cleanup();
  });

  it('a busy mark that cannot be cleared does not change the outcome of the Delete (logged)', async () => {
    const holder: { h?: Harness } = {};
    const busyMarks: DevspaceBusyMarks = {
      mark: async (id, op) => ({ devspace: { ...((await holder.h!.registry.get(id)) as Devspace), busy: { operation: op, since: 'x', pid: 1, windowId: 'w' } } }),
      clear: async () => {
        throw new Error('registry locked');
      },
    };
    const h = createHarness({ busyMarks });
    holder.h = h;
    await seedDevspace(h, { container: 'running' });
    h.docker.removeVolume = async () => {
      throw new Error('volume is in use');
    };
    const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] }));
    expect((error as Error).message).not.toContain('registry locked');
    expect(h.logger.warnings.some((l) => l.includes('Could not clear the busy mark: registry locked'))).toBe(true);
    h.cleanup();
  });
});

describe('deleteInWorker', () => {
  function harness(answer: (op: string, params: unknown) => Promise<unknown>, overrides: HarnessOverrides = {}) {
    const sent: { op: string; params: unknown; signal?: AbortSignal }[] = [];
    const h = createHarness({
      monitorSource: () => SOURCE,
      ...overrides,
      flow: async (op, params, options) => {
        sent.push({ op, params, signal: options.signal });
        return answer(op, params);
      },
    });
    return { h, sent };
  }

  it('removes the session files of a devspace that is not in the registry', async () => {
    const { h, sent } = harness(async () => ({ deleted: true }));
    const id = '6b1f0c2e-1d4a-4f5e-9a8b-7c6d5e4f3a2b';
    await h.sessionFiles.writePending(id, 'window-1');
    h.sessionFiles.writeReopenSync({ devspaceId: id, closedAt: new Date(0).toISOString() });
    await h.operations.deleteInWorker(id, { progress: h.progress, additionalVolumesToRemove: [] });
    expect(sent).toEqual([]);
    expect(await h.sessionFiles.readPendings()).toEqual([]);
    expect(await h.sessionFiles.readReopen()).toBeUndefined();
    h.cleanup();
  });

  it('sends the Docker host of the operation and the signal', async () => {
    const { h, sent } = harness(async () => ({ deleted: true }), { dockerTarget: async () => ({ kind: 'remote', host: 'build-box', endpoint: 'ssh://build-box' }) });
    await seedDevspace(h, { container: 'stopped', extra: { dockerHost: 'build-box' } as Partial<Devspace> });
    const controller = new AbortController();
    await h.operations.deleteInWorker(ENV_ID, { progress: h.progress, signal: controller.signal, additionalVolumesToRemove: [] });
    expect(sent.map((s) => [s.op, (s.params as { dockerHost: string }).dockerHost, s.signal])).toEqual([[OP_DELETE, 'build-box', controller.signal]]);
    h.cleanup();
  });

  it('runs one operation of a repository at a time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { h, sent } = harness(async () => (await gate, { deleted: true }));
    await seedDevspace(h, { container: 'stopped' });
    const first = h.operations.deleteInWorker(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] });
    const second = h.operations.deleteInWorker(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.length).toBe(1);
    release();
    await Promise.all([first, second]);
    h.cleanup();
  });

  it('a cancel answered by the worker is the cancelled UserFacingError', async () => {
    const controller = new AbortController();
    const { h } = harness(async () => {
      controller.abort();
      throw new HelperOperationError('cancelled', 'The operation ended.', false);
    });
    await seedDevspace(h, { container: 'stopped' });
    const error = await caught(h.operations.deleteInWorker(ENV_ID, { progress: h.progress, signal: controller.signal, additionalVolumesToRemove: [] }));
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).toMatchObject({ code: 'cancelled' });
    h.cleanup();
  });
});

// The automatic removal of a devspace whose repository is gone (R-DS-012): only a stopped devspace, checked under the
// lock of the devspace.
describe('Delete with onlyStopped', () => {
  // A devspace whose repository is gone, with a clean Git state recorded at its last use.
  const GONE: Partial<Devspace> = {
    repositoryGoneSince: '2026-09-01T08:00:00.000Z',
    // Announced on 1 Sep with 7 days: its day passed before the time of the harness.
    repositoryRemovalFrom: '2026-09-01T08:00:00.000Z',
    repositoryRemovalDays: 7,
    gitSummary: { branch: 'main', uncommittedFiles: 0, unpushedCommits: 0, stashes: 0, recordedAt: '2026-09-20T10:00:00.000Z' },
  };

  it('removes a stopped devspace with its volumes', async () => {
    const h = createHarness();
    await seedDevspace(h, { container: 'stopped', extra: GONE });
    await h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [], onlyStopped: true });
    expect(await h.registry.get(ENV_ID)).toBeUndefined();
    expect(h.docker.containers.size).toBe(0);
    h.cleanup();
  });

  it('removes nothing while the dev container or another container of the devspace runs', async () => {
    for (const running of ['dev', 'service'] as const) {
      const h = createHarness();
      const env = await seedDevspace(h, { container: running === 'dev' ? 'running' : 'stopped', extra: GONE });
      if (running === 'service') h.docker.addContainer({ devspaceId: ENV_ID, name: `${env.containerName}-db`, state: 'running', image: BASE_IMAGE });
      const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [], onlyStopped: true }));
      expect((error as Error).message, running).toBe(`A container of the devspace of ${REPO} runs; nothing was removed.`);
      expect(await h.registry.get(ENV_ID), running).toBeDefined();
      expect(h.docker.containers.size, running).toBe(running === 'dev' ? 1 : 2);
      expect(h.docker.volumes.has(env.volumeName), running).toBe(true);
      h.cleanup();
    }
  });

  it('removes nothing while a container of its Docker Compose project runs without the ID label, or a list fails', async () => {
    for (const fault of ['compose', 'composeList', 'devContainer'] as const) {
      const h = createHarness();
      const env = await seedDevspace(h, { container: 'stopped', extra: GONE });
      if (fault === 'compose') {
        h.docker.listProjectContainers = async () => [{ id: 'db-1', name: 'acme-db-1', state: 'running', rawState: 'running', labels: {}, image: BASE_IMAGE }];
      } else if (fault === 'composeList') {
        h.docker.listProjectContainers = async () => {
          throw new Error('Cannot connect to the Docker daemon');
        };
      } else {
        h.docker.findContainer = async () => {
          throw new Error('Cannot connect to the Docker daemon');
        };
      }
      const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [], onlyStopped: true }));
      expect((error as Error).message, fault).toBe(`A container of the devspace of ${REPO} runs; nothing was removed.`);
      expect(await h.registry.get(ENV_ID), fault).toBeDefined();
      expect(h.docker.volumes.has(env.volumeName), fault).toBe(true);
      h.cleanup();
    }
  });

  it('removes nothing after Keep Devspace, an answer "found", or with work that the entry records now (under the lock)', async () => {
    for (const [name, extra] of [
      ['kept', { ...GONE, keepWhenRepositoryGone: true }],
      ['found', { ...GONE, repositoryGoneSince: undefined }],
      ['work', { ...GONE, gitSummary: { ...GONE.gitSummary!, unpushedCommits: 1 } }],
      ['unknown', { ...GONE, lastSeenInUseAt: '2026-09-21T10:00:00.000Z' }],
      ['noDay', { ...GONE, repositoryRemovalFrom: undefined }],
      ['notYet', { ...GONE, repositoryRemovalDays: 90 }],
    ] as const) {
      const h = createHarness();
      const env = await seedDevspace(h, { container: 'stopped', extra });
      const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [], onlyStopped: true }));
      expect((error as Error).message, name).toMatch(/^The devspace of acme\/api is not removed by itself: .*; nothing was removed\.$/);
      expect(await h.registry.get(ENV_ID), name).toBeDefined();
      expect(h.docker.volumes.has(env.volumeName), name).toBe(true);
      expect(h.docker.containers.size, name).toBe(1);
      h.cleanup();
    }
  });

  it('removes a devspace whose files are missing also with a recorded work', async () => {
    const h = createHarness();
    await seedDevspace(h, { container: null, volume: false, extra: { ...GONE, gitSummary: { ...GONE.gitSummary!, uncommittedFiles: 2 } } });
    await h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [], onlyStopped: true });
    expect(await h.registry.get(ENV_ID)).toBeUndefined();
    h.cleanup();
  });

  it('never starts Docker: when it does not run, nothing is removed', async () => {
    const h = createHarness();
    const env = await seedDevspace(h, { container: 'stopped', extra: GONE });
    h.docker.running = false;
    const error = await caught(h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [], onlyStopped: true }));
    expect((error as Error).message).toBe(`Docker does not run; the devspace of ${REPO} was not removed, and Docker was not started for it.`);
    expect(h.docker.running).toBe(false);
    expect(await h.registry.get(ENV_ID)).toBeDefined();
    expect(h.docker.volumes.has(env.volumeName)).toBe(true);
    h.cleanup();
  });

  it('without onlyStopped, Delete removes a running devspace as before', async () => {
    const h = createHarness();
    await seedDevspace(h, { container: 'running' });
    await h.service.delete(ENV_ID, { progress: h.progress, additionalVolumesToRemove: [] });
    expect(await h.registry.get(ENV_ID)).toBeUndefined();
    h.cleanup();
  });
});
