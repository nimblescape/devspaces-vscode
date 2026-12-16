// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The rows of the view "Docker Hosts" (R-ENG-008, R-VM-010): their order, their flags for the menus of package.json, and
// the actions of each object, also of the objects that are not of Devspaces, the networks and the build cache.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { LIMA_HOST, WSL_HOST } from '../core/docker/dockerHost';
import type { HostObject } from '../core/hosts/hostObjects';
import { Commands } from './commands';
import {
  buildCacheRowLook,
  devspaceRowLook,
  devspaceRows,
  DOCKER_HOSTS_VIEW_ID,
  DockerHostsTexts,
  groupRowLook,
  hostOfArgument,
  hostOfNode,
  hostRowLook,
  hostRows,
  isSimpleRow,
  messageRowLook,
  objectActions,
  objectColor,
  objectRowLook,
  objectRows,
  reportObject,
  rowLook,
  type DevspaceRow,
  type HostRow,
  type MessageRow,
  type ObjectRow,
} from './dockerHostsModel';

const container = (state: string, extra: Partial<HostObject> = {}): HostObject => ({ kind: 'container', id: 'c1', name: 'devspaces-monitor', purpose: 'monitor', state, ...extra });
const objectRow = (object: HostObject, devspaceId?: string): ObjectRow => ({ hostsNode: 'object', host: LIMA_HOST, object, ...(devspaceId !== undefined ? { devspaceId } : {}) });

describe('hostRows', () => {
  it('shows the VM of Devspaces first, also before its setup, then the remote hosts in the order of the list', () => {
    const rows = hostRows({ vmHost: LIMA_HOST, vmState: { kind: 'notSetUp' }, hosts: ['build-box', LIMA_HOST, 'lab'], selected: 'lab' });
    expect(rows.map((row) => [row.host, row.vm, row.selected])).toEqual([
      [LIMA_HOST, true, false],
      ['build-box', false, false],
      ['lab', false, true],
    ]);
  });

  it('has no VM row where there is no VM, and never shows the VM of another platform as a remote host', () => {
    expect(hostRows({ vmHost: undefined, vmState: undefined, hosts: [WSL_HOST, 'lab'], selected: undefined }).map((row) => row.host)).toEqual(['lab']);
  });
});

describe('hostRowLook', () => {
  const vm = (kind: 'notSetUp' | 'stopped' | 'running' | 'unknown', selected = false): HostRow => ({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected, vmState: { kind } });

  it('offers the setup for a VM that is not set up, and nothing that needs its engine', () => {
    const look = hostRowLook(vm('notSetUp'));
    expect(look.contextValue).toBe('hostsHost;vm;vmNotSetUp');
    expect(look.collapsible).toBe('none');
    expect(look.description).toBe('Local VM of Devspaces · Not set up');
    expect(look.tooltip).toContain(DockerHostsTexts.setUpInMenu);
  });

  it('offers Start for a stopped VM and Stop for a running one; the selected host has a check mark', () => {
    expect(hostRowLook(vm('stopped')).contextValue).toBe('hostsHost;vm;vmSetUp;engine;vmCanStart');
    expect(hostRowLook(vm('unknown')).contextValue).toContain(';vmCanStart');
    const running = hostRowLook(vm('running', true));
    expect(running.contextValue).toBe('hostsHost;vm;vmSetUp;engine;vmCanStop;selected');
    expect(running.icon).toBe('check');
    expect(running.tooltip).toContain(DockerHostsTexts.selected);
  });

  it('gives a host row no click command: the Docker host of Devspaces is chosen only in the repository view', () => {
    for (const row of [vm('notSetUp'), vm('stopped'), vm('running', true), { hostsNode: 'host', host: 'lab', vm: false, selected: false } satisfies HostRow]) {
      expect(hostRowLook(row).command).toBeUndefined();
    }
    const other = hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: false });
    expect(other.tooltip).toContain(DockerHostsTexts.chooseInRepositoryView);
    expect(other.tooltip).not.toContain(DockerHostsTexts.selected);
  });

  it('says the memory, the CPUs and the space of the disk of the VM in its tooltip', () => {
    const look = hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: false, vmState: { kind: 'stopped', memoryGiB: 4, cpus: 2, diskBytes: 3_200_000_000 } });
    expect(look.tooltip).toContain('4 GiB of memory, 2 CPUs, its disk takes 3.2 GB on this computer.');
    expect(look.tooltip).toContain('Devspaces does not start it to read it.');
  });

  it('gives a remote host the actions of its engine and Remove from the List', () => {
    const look = hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: false });
    expect(look.contextValue).toBe('hostsHost;remote;engine');
    expect(look.collapsible).toBe('collapsed');
  });
});

describe('objectActions', () => {
  it('gives the objects of a devspace of this computer its Stop and Delete…, its dev container also Rebuild, never Remove…', () => {
    expect(objectActions(objectRow(container('running', { purpose: 'devspace' }), 'id-1'))).toEqual({ stopDevspace: true, rebuildDevspace: false, deleteDevspace: true, stop: false, start: false, remove: false });
    expect(objectActions(objectRow(container('exited', { purpose: 'devspace', role: 'dev container' }), 'id-1'))).toEqual({
      stopDevspace: false,
      rebuildDevspace: true,
      deleteDevspace: true,
      stop: false,
      start: false,
      remove: false,
    });
    expect(objectActions(objectRow(container('running', { purpose: 'devspace', role: 'service db' }), 'id-1'))).toMatchObject({ stopDevspace: true, rebuildDevspace: false });
    expect(objectActions(objectRow({ kind: 'volume', id: 'v', name: 'v', purpose: 'devspace', role: 'workspace' }, 'id-1'))).toEqual({ stopDevspace: false, rebuildDevspace: false, deleteDevspace: true, stop: false, start: false, remove: false });
    // A dev container of a devspace that this computer does not know has no devspace actions.
    expect(objectActions(objectRow(container('running', { purpose: 'otherDevspace', role: 'dev container' })))).toMatchObject({ rebuildDevspace: false, deleteDevspace: false });
    expect(objectActions(objectRow({ kind: 'network', id: 'n', name: 'n', purpose: 'devspace' }, 'id-1'))).toMatchObject({ deleteDevspace: true, remove: false });
  });

  it('gives any other running container Stop first, and Remove… only after it stopped', () => {
    expect(objectActions(objectRow(container('running')))).toEqual({ stopDevspace: false, rebuildDevspace: false, deleteDevspace: false, stop: true, start: false, remove: false });
    expect(objectActions(objectRow(container('paused')))).toMatchObject({ stop: true, remove: false });
    expect(objectActions(objectRow(container('exited')))).toMatchObject({ stop: false, remove: true });
    expect(objectActions(objectRow({ kind: 'image', id: 'sha256:1', name: 'devspaces-worker:1', purpose: 'helperImage' }))).toMatchObject({ remove: true });
  });

  it('gives a stopped container that is not of Devspaces Start; Devspaces starts its own helpers itself', () => {
    const other = (state: string) => container(state, { name: 'shop-web-1', purpose: 'notDevspaces' });
    expect(objectActions(objectRow(other('exited')))).toEqual({ stopDevspace: false, rebuildDevspace: false, deleteDevspace: false, stop: false, start: true, remove: true });
    expect(objectActions(objectRow(other('created')))).toMatchObject({ start: true, remove: true });
    expect(objectActions(objectRow(other('running')))).toMatchObject({ start: false, stop: true, remove: false });
    expect(objectActions(objectRow(other('dead')))).toMatchObject({ start: false, remove: true });
    expect(objectActions(objectRow(container('exited')))).toMatchObject({ start: false });
  });

  it('gives a network Remove…, but never a network of Docker itself', () => {
    expect(objectActions(objectRow({ kind: 'network', id: 'n6', name: 'mynet', purpose: 'notDevspaces', usedBy: 0 }))).toMatchObject({ stop: false, start: false, remove: true });
    expect(objectActions(objectRow({ kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', builtIn: true }))).toEqual({ stopDevspace: false, rebuildDevspace: false, deleteDevspace: false, stop: false, start: false, remove: false });
  });

  it('names the actions in the context value, which the menus of package.json match', () => {
    expect(objectRowLook(objectRow(container('running'))).contextValue).toBe('hostsObject;container;monitor;canStop');
    expect(objectRowLook(objectRow(container('exited', { purpose: 'otherDevspace' }))).contextValue).toBe('hostsObject;container;otherDevspace;canRemove');
    expect(objectRowLook(objectRow(container('running', { purpose: 'devspace' }), 'id-1')).contextValue).toBe('hostsObject;container;devspace;canStopDevspace;canDeleteDevspace');
    expect(objectRowLook(objectRow(container('running', { purpose: 'devspace', role: 'dev container' }), 'id-1')).contextValue).toBe(
      'hostsObject;container;devspace;canStopDevspace;canRebuildDevspace;canDeleteDevspace',
    );
    expect(objectRowLook(objectRow(container('exited', { purpose: 'notDevspaces' }))).contextValue).toBe('hostsObject;container;notDevspaces;canStart;canRemove');
  });
});

describe('objectRowLook', () => {
  it('gives an object row no command of its own: the view opens its report with the address of the report (R-ENG-010)', () => {
    for (const object of [container('running'), container('exited', { purpose: 'notDevspaces' }), { kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', builtIn: true } as const]) {
      expect(objectRowLook(objectRow(object)).command).toBeUndefined();
    }
  });

  it('marks an object that is not of Devspaces, with the service of Docker Compose of a container', () => {
    const look = objectRowLook(objectRow(container('exited', { name: 'shop-web-1', purpose: 'notDevspaces', role: 'service web of shop' })));
    expect(look.description).toBe('not of Devspaces · service web of shop · Stopped');
    expect(look.tooltip).toContain('does not belong to Devspaces');
  });

  it('shows the driver of a network and the number of its containers; a network of Docker says that Docker keeps it', () => {
    const look = objectRowLook(objectRow({ kind: 'network', id: 'n5', name: 'shop_default', purpose: 'notDevspaces', role: 'network of shop', driver: 'bridge', usedBy: 2 }));
    expect(look).toMatchObject({ label: 'shop_default', description: 'not of Devspaces · network of shop · bridge · 2 containers', icon: 'plug', contextValue: 'hostsObject;network;notDevspaces;canRemove' });
    const bridge = objectRowLook(objectRow({ kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', role: 'network of Docker', builtIn: true, driver: 'bridge', usedBy: 0 }));
    expect(bridge.description).toBe('not of Devspaces · network of Docker · bridge');
    expect(bridge.tooltip).toContain('A network that Docker creates itself');
    expect(bridge.tooltip).toContain('Devspaces does not remove it.');
    const ingress = objectRowLook(objectRow({ kind: 'network', id: 'n9', name: 'ingress', purpose: 'notDevspaces', role: 'network of Docker', builtIn: true, driver: 'overlay' }));
    expect(ingress.tooltip).toContain('on a node of Docker Swarm');
    expect(ingress.contextValue).toBe('hostsObject;network;notDevspaces');
    expect(bridge.contextValue).toBe('hostsObject;network;notDevspaces');
  });

  it('says why a helper image has no tag, and names the base image of the helper image', () => {
    const earlier = objectRowLook(objectRow({ kind: 'image', id: 'sha256:547784e940da', name: 'devspaces-worker (earlier build, 547784e940da)', tags: [], purpose: 'helperImage', sizeBytes: 721_000_000, active: true }));
    expect(earlier).toMatchObject({ label: 'devspaces-worker (earlier build, 547784e940da)', description: 'helper image · 721 MB' });
    expect(earlier.tooltip).toContain('A helper image without its tag devspaces-worker:<hash>: usually an earlier build, whose tag a newer build took.');
    expect(earlier.tooltip).not.toContain('Tags:');
    // It can still have the tag of the Monitor, which the tooltip names.
    const monitorOnly = objectRowLook(objectRow({ kind: 'image', id: 'sha256:old', name: 'devspaces-worker (earlier build, old)', tags: ['devspaces-monitor:6ba87151934c'], purpose: 'helperImage' }));
    expect(monitorOnly.tooltip).toContain('A helper image without its tag devspaces-worker:<hash>');
    expect(monitorOnly.tooltip).toContain('Tags: devspaces-monitor:6ba87151934c');
    const current = objectRowLook(objectRow({ kind: 'image', id: 'sha256:w', name: 'devspaces-worker:6ba87151934c', tags: ['devspaces-worker:6ba87151934c', 'devspaces-monitor:6ba87151934c'], purpose: 'helperImage' }));
    expect(current.tooltip).not.toContain('without its tag');
    expect(current.tooltip).toContain('Tags: devspaces-worker:6ba87151934c, devspaces-monitor:6ba87151934c');
    const base = objectRowLook(objectRow({ kind: 'image', id: 'sha256:n', name: 'node:24-trixie-slim', tags: ['node:24-trixie-slim'], purpose: 'helperBaseImage', sizeBytes: 356_000_000 }));
    expect(base).toMatchObject({ description: 'base image of the helper image · 356 MB', color: 'inactive' });
    expect(base.tooltip).toContain('The image that the Dockerfile of the helper image starts from.');
  });
});

describe('the colors of the object rows', () => {
  it('shows an object that is not of Devspaces in violet, dimmed when inactive, and an inactive object of Devspaces in gray', () => {
    expect(objectColor(container('running', { purpose: 'notDevspaces', active: true }))).toBe('notDevspaces');
    expect(objectColor(container('exited', { purpose: 'notDevspaces' }))).toBe('notDevspacesInactive');
    expect(objectColor(container('running', { active: true }))).toBeUndefined();
    expect(objectColor(container('exited'))).toBe('inactive');
    // A devspace of another computer is of Devspaces too.
    expect(objectColor({ kind: 'volume', id: 'v', name: 'devspaces-x', purpose: 'otherDevspace' })).toBe('inactive');
    expect(objectColor({ kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', builtIn: true, active: true })).toBe('notDevspaces');
  });

  it('carries the color in the look of the row, and says in the tooltip why the row is active or not', () => {
    const running = objectRowLook(objectRow(container('running', { name: 'my-postgres', purpose: 'notDevspaces', active: true })));
    expect(running.color).toBe('notDevspaces');
    expect(running.tooltip).toContain('Active: it runs.');
    const own = objectRowLook(objectRow(container('running', { active: true })));
    expect(own.color).toBeUndefined();
    expect('color' in own).toBe(false);
    const image = objectRowLook(objectRow({ kind: 'image', id: 'sha256:w', name: 'node:22', purpose: 'notDevspaces', usedBy: 1 }));
    expect(image.color).toBe('notDevspacesInactive');
    expect(image.tooltip).toContain('Inactive: no running container uses it.');
    const volume = objectRowLook(objectRow({ kind: 'volume', id: 'devspaces-vscode', name: 'devspaces-vscode', purpose: 'sharedVolume', active: true }));
    expect(volume.tooltip).toContain('Active: a running container uses it.');
    expect(objectRowLook(objectRow(container('exited'))).tooltip).toContain('Inactive: it does not run.');
  });

  it('leaves the hosts, the groups and the row of the build cache in the colors of the theme', () => {
    expect(hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: false }).color).toBeUndefined();
    expect(groupRowLook({ hostsNode: 'group', host: 'lab', group: 'container', objects: [container('exited')] }).color).toBeUndefined();
    expect(buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache: { records: 1, bytes: 10, unusedBytes: 10 } }).color).toBeUndefined();
  });

  it('contributes the three colors with a value for every kind of theme (package.json)', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
      contributes: { colors: Array<{ id: string; description: string; defaults: Record<string, string> }> };
    };
    expect(manifest.contributes.colors.map((color) => color.id).sort()).toEqual(['devspaces.hosts.notDevspacesForeground', 'devspaces.hosts.notDevspacesInactiveForeground', 'devspaces.inactiveForeground']);
    for (const color of manifest.contributes.colors) expect(Object.keys(color.defaults).sort()).toEqual(['dark', 'highContrast', 'highContrastLight', 'light']);
  });
});

describe('objectRows', () => {
  it('carries the ID of the devspace only for an object of a devspace of this computer (the commands Stop and Delete… take it)', () => {
    const rows = objectRows(LIMA_HOST, [
      { kind: 'volume', id: 'a', name: 'a', purpose: 'devspace', devspaceId: 'id-1' },
      { kind: 'volume', id: 'b', name: 'b', purpose: 'otherDevspace', devspaceId: 'id-2' },
    ]);
    expect(rows.map((row) => row.devspaceId)).toEqual(['id-1', undefined]);
  });
});

describe('groupRowLook', () => {
  it('shows the number of objects and their size, and none for an empty group', () => {
    const look = groupRowLook({ hostsNode: 'group', host: 'lab', group: 'volume', objects: [{ kind: 'volume', id: 'v', name: 'v', purpose: 'sharedVolume', sizeBytes: 2_500 }] });
    expect(look.description).toBe('1 · 2.5 kB');
    expect(groupRowLook({ hostsNode: 'group', host: 'lab', group: 'image', objects: [] })).toMatchObject({ description: 'none', collapsible: 'none' });
  });

  it('has a group Networks with its own icon, and says in each tooltip that the objects of Devspaces come first', () => {
    const look = groupRowLook({ hostsNode: 'group', host: 'lab', group: 'network', objects: [{ kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', builtIn: true }] });
    expect(look).toMatchObject({ label: 'Networks', icon: 'type-hierarchy', id: 'group:lab:network' });
    expect(look.tooltip).toContain('those of Devspaces first, then the others');
  });
});

describe('buildCacheRowLook', () => {
  it('shows the records of the build cache, their size and what no build uses; Remove Unused Build Cache… only when there is some', () => {
    const look = buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache: { records: 3, bytes: 2_000_000_000, unusedBytes: 1_500_000_000 } });
    expect(look).toMatchObject({ id: 'buildCache:lab', label: 'Build cache', description: '3 · 2 GB · 1.5 GB can be freed', contextValue: 'hostsBuildCache;canPrune', collapsible: 'none' });
    expect(look.tooltip).toContain('3 records');
    expect(buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache: { records: 1, bytes: 500, unusedBytes: 0 } }).contextValue).toBe('hostsBuildCache');
    expect(buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache: { records: 0, bytes: 0, unusedBytes: 0 } }).description).toBe('none');
    expect(rowLook({ hostsNode: 'buildCache', host: 'lab', cache: { records: 0, bytes: 0, unusedBytes: 0 } }).label).toBe('Build cache');
  });
});

describe('messageRowLook', () => {
  it('starts a stopped VM from its row, and reads a VM that runs again', () => {
    const stopped: MessageRow = { hostsNode: 'message', host: LIMA_HOST, message: 'vmStopped' };
    expect(messageRowLook(stopped).command).toEqual({ command: Commands.startVm, title: 'Start the VM', arguments: [stopped] });
    // While the view is read only (the setting dockerHostsActions), the row of a VM that is not set up names the setup of
    // the repository view, and the row of a stopped VM only says that it is stopped.
    const notSetUp: HostRow = { hostsNode: 'host', host: LIMA_HOST, vm: true, selected: false, vmState: { kind: 'notSetUp' } };
    expect(rowLook(notSetUp).tooltip).toContain(DockerHostsTexts.setUpInMenu);
    expect(rowLook(notSetUp, false).tooltip).toContain(DockerHostsTexts.setUpInRepositoryView);
    expect(rowLook(notSetUp, false).tooltip).not.toContain(DockerHostsTexts.setUpInMenu);
    expect(messageRowLook(stopped, false)).toMatchObject({ label: DockerHostsTexts.vmStoppedReadOnly, tooltip: DockerHostsTexts.vmStoppedReadOnlyTooltip, icon: 'debug-pause' });
    expect(messageRowLook(stopped, false).command).toBeUndefined();
    expect(rowLook(stopped, false).command).toBeUndefined();
    expect(rowLook(stopped).command?.command).toBe(Commands.startVm);
    expect(messageRowLook({ hostsNode: 'message', host: LIMA_HOST, message: 'vmNotRead' }).command).toEqual({
      command: Commands.refreshDockerHosts,
      title: 'Refresh',
      arguments: [{ hostsNode: 'host', host: LIMA_HOST }],
    });
  });
});

describe('the host of a command argument', () => {
  it('takes only a host row as a host, and any row for its host', () => {
    expect(hostOfArgument({ hostsNode: 'host', host: 'lab' })).toBe('lab');
    expect(hostOfArgument({ hostsNode: 'object', host: 'lab' })).toBeUndefined();
    expect(hostOfArgument({ devspaceId: 'id-1' })).toBeUndefined();
    expect(hostOfNode({ hostsNode: 'object', host: 'lab' })).toBe('lab');
    expect(hostOfNode(undefined)).toBeUndefined();
  });
});

describe('the menus of the view (package.json)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
    contributes: {
      views: Record<string, Array<{ id: string }>>;
      menus: Record<string, Array<{ command?: string; when?: string; group?: string }>>;
    };
  };
  const items = manifest.contributes.menus['view/item/context'].filter((item) => item.when?.startsWith(`view == ${DOCKER_HOSTS_VIEW_ID} `));
  /** The settings of the view in a `when`: devspaces.dockerHostsActions, and the buttons of the title bar and of a host row. */
  interface ViewSettings {
    actions: string;
    /** devspaces.dockerHostsView; missing: `full` (the rows of these tests are those of the full view). */
    view?: string;
    settingsButton?: boolean;
    consoleButton?: boolean;
    logs?: boolean;
    /** devspaces.allowDestructiveActions. */
    removals?: boolean;
    /** devspaces.allowContentReads. */
    files?: boolean;
  }
  /** Whether the clauses `config.devspaces.…` of `when` hold with `settings` (the platform clauses are not checked). */
  const configHolds = (when: string, settings: ViewSettings): boolean => {
    const view = /config\.devspaces\.dockerHostsView == (\w+)/.exec(when);
    if (view !== null && view[1] !== (settings.view ?? 'full')) return false;
    const equal = /config\.devspaces\.dockerHostsActions == (\w+)/.exec(when);
    if (equal !== null && equal[1] !== settings.actions) return false;
    const match = /config\.devspaces\.dockerHostsActions =~ \/(.+?)\//.exec(when);
    if (match !== null && !new RegExp(match[1]).test(settings.actions)) return false;
    if (when.includes('config.devspaces.dockerHostsSettingsButton') && settings.settingsButton !== true) return false;
    if (when.includes('config.devspaces.dockerHostsConsoleButton') && settings.consoleButton !== true) return false;
    if (when.includes('config.devspaces.allowContainerLogs') && settings.logs !== true) return false;
    if (when.includes('config.devspaces.allowDestructiveActions') && settings.removals !== true) return false;
    if (when.includes('config.devspaces.allowContentReads') && settings.files !== true) return false;
    return true;
  };
  /** The commands of a row with `contextValue` (the clause viewItem and the settings of each `when`): its context menu, or its buttons. */
  const commandsOf = (contextValue: string, buttons = false, settings: ViewSettings = { actions: 'contextMenu' }): string[] =>
    items
      .filter((item) => {
        const regex = /viewItem =~ \/(.+?)\//.exec(item.when ?? '');
        return regex !== null && new RegExp(regex[1]).test(contextValue) && (item.group?.startsWith('inline') ?? false) === buttons && configHolds(item.when ?? '', settings);
      })
      .map((item) => item.command ?? '');
  /** The commands of the title bar of the view: its buttons, or its "…" menu. */
  const titleOf = (settings: ViewSettings, buttons: boolean): string[] =>
    manifest.contributes.menus['view/title']
      .filter((item) => item.when?.startsWith(`view == ${DOCKER_HOSTS_VIEW_ID}`) && (item.group?.startsWith('navigation') ?? false) === buttons && configHolds(item.when, settings))
      .map((item) => item.command ?? '');
  const rows = (): string[] => [
    hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: true, vmState: { kind: 'stopped' } }).contextValue,
    hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: false, vmState: { kind: 'running' } }).contextValue,
    hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: false, vmState: { kind: 'notSetUp' } }).contextValue,
    hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: false }).contextValue,
    objectRowLook(objectRow(container('running', { purpose: 'devspace' }), 'id-1')).contextValue,
    objectRowLook(objectRow(container('running'))).contextValue,
    objectRowLook(objectRow(container('exited'))).contextValue,
    objectRowLook(objectRow(container('exited', { purpose: 'notDevspaces' }))).contextValue,
    buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache: { records: 1, bytes: 10, unusedBytes: 10 } }).contextValue,
    objectRowLook(objectRow(container('running', { purpose: 'devspace', role: 'dev container' }), 'id-1')).contextValue,
  ];
  /** The commands that only read: they stay in every mode. */
  const READING = ['devspaces.showUtilization', 'devspaces.showResourceReport', 'devspaces.showContainerLog', 'devspaces.showFiles', 'devspaces.refreshDockerHosts'];
  /** The commands that remove or delete something: only in the context menu, and only with allowDestructiveActions. */
  const REMOVING = [
    'devspaces.rebuild',
    'devspaces.delete',
    'devspaces.removeDockerObjects',
    'devspaces.pruneBuildCache',
    'devspaces.removeDockerHostFromList',
    'devspaces.removeFromDockerEngine',
    'devspaces.removeVm',
    'devspaces.resetVm',
    'devspaces.removeFromComputer',
  ];

  it('shows the view "Docker Hosts" below the repositories', () => {
    expect(manifest.contributes.views.devspaces.map((view) => view.id)).toEqual(['devspaces.repositories', DOCKER_HOSTS_VIEW_ID]);
  });

  it('offers on each row exactly its actions', () => {
    const all: ViewSettings = { actions: 'contextMenu', removals: true };
    const stoppedVm = hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: true, vmState: { kind: 'stopped' } }).contextValue;
    expect(commandsOf(stoppedVm, false, all)).toEqual([
      'devspaces.startVm',
      'devspaces.vmSettings',
      'devspaces.showUtilization',
      'devspaces.updateImagesNow',
      'devspaces.removeFromDockerEngine',
      'devspaces.removeVm',
      'devspaces.resetVm',
      'devspaces.removeFromComputer',
    ]);
    const notSetUp = hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: false, vmState: { kind: 'notSetUp' } }).contextValue;
    expect(commandsOf(notSetUp, false, all)).toEqual(['devspaces.setUpLimaVm', 'devspaces.setUpWslDistribution', 'devspaces.vmSettings', 'devspaces.removeFromComputer']);
    const remote = hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: false }).contextValue;
    expect(commandsOf(remote, false, all)).toEqual(['devspaces.showUtilization', 'devspaces.updateImagesNow', 'devspaces.removeFromDockerEngine', 'devspaces.removeDockerHostFromList']);
    expect(commandsOf(objectRowLook(objectRow(container('running', { purpose: 'devspace' }), 'id-1')).contextValue, false, all)).toEqual(['devspaces.showResourceReport', 'devspaces.stop', 'devspaces.delete']);
    // The dev container of a devspace also has Rebuild (R-ENG-008: the management actions of a devspace are in this view).
    expect(commandsOf(objectRowLook(objectRow(container('running', { purpose: 'devspace', role: 'dev container' }), 'id-1')).contextValue, false, all)).toEqual([
      'devspaces.showResourceReport',
      'devspaces.stop',
      'devspaces.rebuild',
      'devspaces.delete',
    ]);
    expect(commandsOf(objectRowLook(objectRow(container('running'))).contextValue, false, all)).toEqual(['devspaces.showResourceReport', 'devspaces.stopDockerObject']);
    expect(commandsOf(objectRowLook(objectRow(container('exited'))).contextValue, false, all)).toEqual(['devspaces.showResourceReport', 'devspaces.removeDockerObjects']);
    expect(commandsOf(objectRowLook(objectRow(container('exited', { purpose: 'notDevspaces' }))).contextValue, false, all)).toEqual([
      'devspaces.showResourceReport',
      'devspaces.startDockerObject',
      'devspaces.removeDockerObjects',
    ]);
    expect(commandsOf(objectRowLook(objectRow({ kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', builtIn: true })).contextValue, false, all)).toEqual(['devspaces.showResourceReport']);
    const cache = { records: 1, bytes: 10, unusedBytes: 10 };
    expect(commandsOf(buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache }).contextValue, false, all)).toEqual(['devspaces.pruneBuildCache']);
    expect(commandsOf(buildCacheRowLook({ hostsNode: 'buildCache', host: 'lab', cache: { ...cache, unusedBytes: 0 } }).contextValue, false, all)).toEqual([]);
  });

  // The simple view (setting dockerHostsView `simple`, R-ENG-008): the management actions of its rows are always in the
  // context menu, whatever devspaces.dockerHostsActions says (Hannes's choice "Always in the simple view"); only the
  // removals of the engine, the VM and the computer need devspaces.allowDestructiveActions.
  it('offers the management actions on the rows of the simple view always, the removals of its host row only with allowDestructiveActions', () => {
    const simpleVm = (kind: 'notSetUp' | 'stopped' | 'running') => hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: true, vmState: { kind }, simple: true }).contextValue;
    const remote = hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: true, simple: true }).contextValue;
    for (const actions of ['disabled', 'contextMenu', 'icons', 'unknown']) {
      const off: ViewSettings = { actions, view: 'simple' };
      const on: ViewSettings = { actions, view: 'simple', removals: true };
      expect(commandsOf(simpleVm('running'), false, off)).toEqual(['devspaces.showUtilization', 'devspaces.updateImagesNow', 'devspaces.stopVm', 'devspaces.vmSettings']);
      expect(commandsOf(simpleVm('running'), false, on)).toEqual([
        'devspaces.showUtilization',
        'devspaces.updateImagesNow',
        'devspaces.stopVm',
        'devspaces.vmSettings',
        'devspaces.removeFromDockerEngine',
        'devspaces.removeVm',
        'devspaces.resetVm',
        'devspaces.removeFromComputer',
      ]);
      expect(commandsOf(simpleVm('stopped'), false, off)).toEqual(['devspaces.showUtilization', 'devspaces.updateImagesNow', 'devspaces.startVm', 'devspaces.vmSettings']);
      expect(commandsOf(simpleVm('notSetUp'), false, off)).toEqual(['devspaces.setUpLimaVm', 'devspaces.setUpWslDistribution', 'devspaces.vmSettings']);
      expect(commandsOf(simpleVm('notSetUp'), false, on)).toEqual(['devspaces.setUpLimaVm', 'devspaces.setUpWslDistribution', 'devspaces.vmSettings', 'devspaces.removeFromComputer']);
      // A remote host: no VM actions, and no Remove from the List (the simple view shows only the host in use).
      expect(commandsOf(remote, false, on)).toEqual(['devspaces.showUtilization', 'devspaces.updateImagesNow', 'devspaces.removeFromDockerEngine']);
      // The buttons read only, in every mode.
      expect(commandsOf(simpleVm('running'), true, { ...on, consoleButton: true })).toEqual(['devspaces.showUtilization', 'devspaces.openConsole', 'devspaces.refreshDockerHosts']);
      expect(commandsOf(simpleVm('notSetUp'), true, on)).toEqual([]);
      // A devspace: Show Report, Stop, Rebuild, Delete… and the switch of its host access checks, never a button.
      const devspace = (objects: HostObject[], checks?: 'on' | 'off') =>
        devspaceRowLook({ hostsNode: 'devspace', host: LIMA_HOST, devspaceId: 'id-1', repository: 'acme/shop', objects, ...(objects.length > 0 ? { report: objects[0] } : {}) }, checks).contextValue;
      const dev = container('running', { purpose: 'devspace', role: 'dev container', devspaceId: 'id-1', repository: 'acme/shop' });
      expect(commandsOf(devspace([dev], 'on'), false, off)).toEqual(['devspaces.showResourceReport', 'devspaces.stop', 'devspaces.rebuild', 'devspaces.delete', 'devspaces.turnOffHostAccessChecks']);
      expect(commandsOf(devspace([{ ...dev, state: 'exited' }], 'off'), false, off)).toEqual(['devspaces.showResourceReport', 'devspaces.rebuild', 'devspaces.delete', 'devspaces.turnOnHostAccessChecks']);
      // Files missing: only Delete… (it removes the record) and the switch.
      expect(commandsOf(devspace([], 'on'), false, off)).toEqual(['devspaces.delete', 'devspaces.turnOffHostAccessChecks']);
      for (const value of [devspace([dev], 'on'), devspace([], 'off')]) expect(commandsOf(value, true, on)).toEqual([]);
      // No title action of the full view: no +.
      expect(titleOf(on, true)).toEqual(['devspaces.refreshDockerHosts']);
      expect(titleOf(on, false)).toEqual([]);
    }
    // The rows of the simple view get no entry of the full view, and the rows of the full view none of the simple view.
    for (const item of items) {
      const when = item.when ?? '';
      if (when.includes('/^simpleHost;') || when.includes('/^simpleDevspace;')) expect(when, item.command).not.toContain('dockerHostsActions');
    }
  });

  it('offers the switch of the host access checks on the dev container of a devspace of this computer in the full view, with the actions of the view', () => {
    const dev = objectRow(container('running', { purpose: 'devspace', role: 'dev container', repository: 'acme/shop' }), 'id-1');
    const checked = objectRowLook(dev, () => 'on').contextValue;
    const unrestricted = objectRowLook(dev, () => 'off').contextValue;
    expect(checked).toContain(';hostAccessChecked');
    expect(unrestricted).toContain(';hostAccessUnrestricted');
    expect(commandsOf(checked, false, { actions: 'contextMenu' })).toEqual(['devspaces.showResourceReport', 'devspaces.stop', 'devspaces.turnOffHostAccessChecks']);
    expect(commandsOf(unrestricted, false, { actions: 'icons', removals: true })).toEqual(['devspaces.showResourceReport', 'devspaces.stop', 'devspaces.rebuild', 'devspaces.delete', 'devspaces.turnOnHostAccessChecks']);
    expect(commandsOf(checked, false, { actions: 'disabled' })).toEqual(['devspaces.showResourceReport']);
    expect(commandsOf(checked, true, { actions: 'icons', removals: true })).toEqual(['devspaces.stop']);
    // The other objects of the devspace, and the objects of a devspace of another computer, have no switch.
    expect(objectRowLook(objectRow(container('running', { purpose: 'devspace', repository: 'acme/shop' }), 'id-1'), () => 'on').contextValue).not.toContain('hostAccess');
    expect(objectRowLook(objectRow(container('running', { purpose: 'otherDevspace', role: 'dev container', repository: 'acme/shop' })), () => 'on').contextValue).not.toContain('hostAccess');
    // The repository view has the switch no longer.
    const repositoryEntries = manifest.contributes.menus['view/item/context'].filter((item) => (item.when ?? '').includes('devspaces.repositories'));
    expect(repositoryEntries.map((item) => item.command)).not.toContain('devspaces.turnOffHostAccessChecks');
    expect(repositoryEntries.map((item) => item.command)).not.toContain('devspaces.turnOnHostAccessChecks');
  });

  // The rules of Hannes for the actions that remove or delete something (R-ENG-008).
  it('offers an action that removes or deletes only in the context menu, never as a button, and only with allowDestructiveActions', () => {
    const menuEntries = new Set<string>();
    for (const contextValue of rows()) {
      for (const actions of ['disabled', 'contextMenu', 'icons']) {
        for (const removals of [false, true]) {
          // Never a button, in any mode.
          for (const command of commandsOf(contextValue, true, { actions, removals })) expect(REMOVING, `${contextValue}: ${command}`).not.toContain(command);
          const menu = commandsOf(contextValue, false, { actions, removals });
          // In the context menu only with Context Menu or Icons, and the setting on.
          const allowed = actions !== 'disabled' && removals;
          for (const command of menu.filter((entry) => REMOVING.includes(entry))) {
            expect(allowed, `${contextValue} ${actions} ${String(removals)}: ${command}`).toBe(true);
            menuEntries.add(command);
          }
        }
      }
    }
    // Each of them is in a context menu then.
    expect([...menuEntries].sort()).toEqual([...REMOVING].sort());
    // Every entry of package.json of such a command in the view is no button, and needs the setting; only Rebuild and
    // Delete… of a devspace of the simple view are there always (Hannes's choice "Always in the simple view").
    for (const item of items.filter((entry) => REMOVING.includes(entry.command ?? '') && (entry.when ?? '').includes('view == devspaces.hosts'))) {
      expect(item.group?.startsWith('inline'), item.command).toBe(false);
      const always = (item.when ?? '').includes('/^simpleDevspace;') && (item.command === 'devspaces.rebuild' || item.command === 'devspaces.delete');
      if (always) expect(item.when, item.command).not.toContain('config.devspaces.');
      else expect(item.when, item.command).toContain('config.devspaces.allowDestructiveActions');
    }
    // Stop and Start stay: they remove nothing.
    expect(commandsOf(rows()[4], false, { actions: 'contextMenu' })).toEqual(['devspaces.showResourceReport', 'devspaces.stop']);
    expect(commandsOf(rows()[7], false, { actions: 'contextMenu' })).toEqual(['devspaces.showResourceReport', 'devspaces.startDockerObject']);
  });

  // R-DS-012: a devspace whose repository is gone, in the simple view, as in the repository view.
  it('shows the plan of a devspace whose repository is gone, with Keep Devspace or Allow Automatic Removal in its menu', () => {
    const volume: HostObject = { kind: 'volume', id: 'devspaces-acme-shop', name: 'devspaces-acme-shop', purpose: 'devspace', role: 'workspace', sizeBytes: 2_000_000_000 } as HostObject;
    const row: DevspaceRow = { hostsNode: 'devspace', host: LIMA_HOST, devspaceId: 'id-1', repository: 'acme/shop', objects: [volume], report: volume };
    const removable = devspaceRowLook({ ...row, gone: { short: 'removal on 23 Dec', tooltip: ['Gone since 16 Dec 2026.'], flag: 'goneRemovable' } }, 'on');
    expect(removable.description).toBe('devspace · No container · 2 GB · not on GitHub · removal on 23 Dec');
    expect(removable.tooltip).toContain('Gone since 16 Dec 2026.');
    const simple = { actions: 'disabled', view: 'simple' } as ViewSettings;
    expect(commandsOf(removable.contextValue, false, simple)).toContain('devspaces.keepDevspace');
    expect(commandsOf(removable.contextValue, false, simple)).not.toContain('devspaces.allowAutomaticRemoval');
    const kept = devspaceRowLook({ ...row, gone: { short: 'stays: your choice', tooltip: [], flag: 'goneKept' } }, 'off');
    expect(kept.description).toBe('devspace · No container · 2 GB · not on GitHub · stays: your choice · host access unrestricted');
    expect(commandsOf(kept.contextValue, false, simple)).toContain('devspaces.allowAutomaticRemoval');
    expect(commandsOf(kept.contextValue, false, simple)).not.toContain('devspaces.keepDevspace');
    // The setting ask: only `not on GitHub`, and neither entry.
    const ask = devspaceRowLook({ ...row, gone: { tooltip: [] } });
    expect(ask.description).toBe('devspace · No container · 2 GB · not on GitHub');
    expect(commandsOf(ask.contextValue, false, simple).filter((command) => /keepDevspace|allowAutomaticRemoval/.test(command))).toEqual([]);
    // Neither entry is a button.
    expect(commandsOf(removable.contextValue, true, simple)).not.toContain('devspaces.keepDevspace');
  });

  // The setting devspaces.dockerHostsActions (R-ENG-008).
  it('offers no action while the view is read only (Disabled, the default): only the commands that read', () => {
    for (const contextValue of rows()) {
      for (const buttons of [false, true]) {
        for (const command of commandsOf(contextValue, buttons, { actions: 'disabled' })) expect(READING, `${contextValue}: ${command}`).toContain(command);
      }
    }
    expect(commandsOf(rows()[3], true, { actions: 'disabled' })).toEqual(['devspaces.showUtilization', 'devspaces.refreshDockerHosts']);
    expect(titleOf({ actions: 'disabled' }, true)).toEqual(['devspaces.refreshDockerHosts']);
    expect(titleOf({ actions: 'disabled' }, false)).toEqual([]);
    // A value that is not known counts as Disabled.
    expect(commandsOf(rows()[5], false, { actions: 'buttons' })).toEqual(['devspaces.showResourceReport']);
  });

  it('offers the actions only in the context menu with Context Menu: no button changes a host, and the + is in the "…" menu', () => {
    for (const contextValue of rows()) {
      for (const command of commandsOf(contextValue, true, { actions: 'contextMenu' })) expect(READING, `${contextValue}: ${command}`).toContain(command);
    }
    const devspace = rows()[4];
    expect(commandsOf(devspace, false, { actions: 'contextMenu' })).toContain('devspaces.stop');
    expect(commandsOf(rows()[5], false, { actions: 'contextMenu' })).toContain('devspaces.stopDockerObject');
    expect(titleOf({ actions: 'contextMenu' }, true)).toEqual(['devspaces.refreshDockerHosts']);
    expect(titleOf({ actions: 'contextMenu' }, false)).toEqual(['devspaces.useRemoteDockerHost']);
  });

  it('offers every action of the context menu that removes nothing also as a button with Icons, Stop included, and the + in the title bar', () => {
    for (const contextValue of rows()) {
      const menu = commandsOf(contextValue, false, { actions: 'icons', removals: true });
      expect(menu, contextValue).toEqual(commandsOf(contextValue, false, { actions: 'contextMenu', removals: true }));
      const buttons = commandsOf(contextValue, true, { actions: 'icons', removals: true });
      // A click on an object row opens its report: Show Report is no button; an action that removes is no button.
      for (const command of menu.filter((entry) => entry !== 'devspaces.showResourceReport' && !REMOVING.includes(entry))) expect(buttons, `${contextValue}: ${command}`).toContain(command);
      expect(commandsOf(contextValue, true, { actions: 'icons', logs: true }), contextValue).not.toContain('devspaces.showContainerLog');
    }
    expect(commandsOf(rows()[4], true, { actions: 'icons', removals: true })).toEqual(['devspaces.stop']);
    expect(commandsOf(rows()[5], true, { actions: 'icons', removals: true })).toEqual(['devspaces.stopDockerObject']);
    expect(commandsOf(rows()[7], true, { actions: 'icons', removals: true })).toEqual(['devspaces.startDockerObject']);
    expect(titleOf({ actions: 'icons' }, true)).toEqual(['devspaces.useRemoteDockerHost', 'devspaces.refreshDockerHosts']);
    expect(titleOf({ actions: 'icons' }, false)).toEqual([]);
  });

  it('offers Show Log in the context menu of every container row while the logs are on, in every mode, and never as a button', () => {
    const containers = rows().filter((contextValue) => contextValue.startsWith('hostsObject;container;'));
    expect(containers).toHaveLength(5);
    for (const actions of ['disabled', 'contextMenu', 'icons']) {
      for (const contextValue of rows()) {
        const menu = commandsOf(contextValue, false, { actions, logs: true });
        if (containers.includes(contextValue)) expect(menu.slice(0, 2), contextValue).toEqual(['devspaces.showResourceReport', 'devspaces.showContainerLog']);
        else expect(menu, contextValue).not.toContain('devspaces.showContainerLog');
        expect(commandsOf(contextValue, false, { actions, logs: false }), contextValue).not.toContain('devspaces.showContainerLog');
        expect(commandsOf(contextValue, true, { actions, logs: true }), contextValue).not.toContain('devspaces.showContainerLog');
      }
    }
    // The other objects have no log: an image, a volume, a network.
    expect(commandsOf(objectRowLook(objectRow({ kind: 'network', id: 'n1', name: 'bridge', purpose: 'notDevspaces', builtIn: true })).contextValue, false, { actions: 'icons', logs: true })).toEqual(['devspaces.showResourceReport']);
  });

  it('offers Show Files in the context menu of every volume and image row while the files are on, in every mode, and never as a button', () => {
    const volume = objectRowLook(objectRow({ kind: 'volume', id: 'shop_data', name: 'shop_data', purpose: 'notDevspaces' })).contextValue;
    const image = objectRowLook(objectRow({ kind: 'image', id: `sha256:${'ab'.repeat(32)}`, name: 'nginx:1.27', purpose: 'notDevspaces' })).contextValue;
    const store = objectRowLook(objectRow({ kind: 'volume', id: 'devspaces-vscode', name: 'devspaces-vscode', purpose: 'sharedVolume' })).contextValue;
    for (const actions of ['disabled', 'contextMenu', 'icons']) {
      for (const contextValue of [volume, image, store]) {
        expect(commandsOf(contextValue, false, { actions, files: true }), contextValue).toEqual(['devspaces.showResourceReport', 'devspaces.showFiles']);
        expect(commandsOf(contextValue, false, { actions, files: false }), contextValue).not.toContain('devspaces.showFiles');
        expect(commandsOf(contextValue, true, { actions, files: true }), contextValue).not.toContain('devspaces.showFiles');
      }
      for (const contextValue of rows()) expect(commandsOf(contextValue, false, { actions, files: true, logs: true, removals: true }), contextValue).not.toContain('devspaces.showFiles');
    }
  });

  it('shows the gear Docker Hosts Settings… with its setting, and Open Console on each host row with an engine with its setting', () => {
    expect(titleOf({ actions: 'disabled', settingsButton: true }, true)).toEqual(['devspaces.refreshDockerHosts', 'devspaces.dockerHostsSettings']);
    expect(titleOf({ actions: 'disabled', settingsButton: false }, true)).not.toContain('devspaces.dockerHostsSettings');
    const [stoppedVm, runningVm, notSetUp, remote] = rows();
    for (const host of [stoppedVm, runningVm, remote]) {
      expect(commandsOf(host, true, { actions: 'disabled', consoleButton: true })).toContain('devspaces.openConsole');
      expect(commandsOf(host, true, { actions: 'disabled', consoleButton: false })).not.toContain('devspaces.openConsole');
    }
    expect(commandsOf(notSetUp, true, { actions: 'icons', consoleButton: true })).not.toContain('devspaces.openConsole');
    expect(commandsOf(remote, true, { actions: 'disabled', consoleButton: true })).toEqual(['devspaces.showUtilization', 'devspaces.openConsole', 'devspaces.refreshDockerHosts']);
    // The two commands are not in the Command Palette: the settings are changed in the Settings editor.
    const palette = manifest.contributes.menus.commandPalette;
    expect(palette).toContainEqual({ command: 'devspaces.dockerHostsSettings', when: 'false' });
    expect(palette).toContainEqual({ command: 'devspaces.openConsole', when: 'false' });
  });
});

// The simple view (setting devspaces.dockerHostsView `simple`, the default; R-ENG-008): only the Docker host of
// Devspaces, open from the start, with one row per devspace of this computer there.
describe('the simple view', () => {
  const object = (extra: Partial<HostObject> & Pick<HostObject, 'kind' | 'id'>): HostObject => ({ name: extra.id, purpose: 'devspace', ...extra });
  const empty = { containers: [], images: [], volumes: [], networks: [] };

  it('shows only the Docker host of Devspaces, else the VM, and nothing without either', () => {
    const input = { vmHost: LIMA_HOST, vmState: { kind: 'running' as const }, hosts: ['lab', 'build-box'], simple: true };
    expect(hostRows({ ...input, selected: 'build-box' })).toEqual([{ hostsNode: 'host', host: 'build-box', vm: false, selected: true, simple: true }]);
    expect(hostRows({ ...input, selected: LIMA_HOST })).toEqual([{ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: true, vmState: { kind: 'running' }, simple: true }]);
    // No Docker host of Devspaces yet, or one that left the list: the VM, whose row sets it up.
    expect(hostRows({ ...input, selected: undefined }).map((row) => [row.host, row.selected])).toEqual([[LIMA_HOST, false]]);
    expect(hostRows({ ...input, selected: 'gone' }).map((row) => row.host)).toEqual([LIMA_HOST]);
    expect(hostRows({ ...input, vmHost: undefined, selected: undefined })).toEqual([]);
    // The full view is unchanged.
    expect(hostRows({ ...input, simple: false, selected: 'lab' }).map((row) => row.host)).toEqual([LIMA_HOST, 'lab', 'build-box']);
  });

  it('opens its host row from the start, with its own prefix of the menus and its own ID', () => {
    const look = hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: true, vmState: { kind: 'running' }, simple: true });
    expect(look.contextValue).toBe('simpleHost;vm;vmSetUp;engine;vmCanStop;selected');
    expect(look.collapsible).toBe('expanded');
    expect(look.id).toBe(`simple:host:${LIMA_HOST}`);
    const notSetUp = hostRowLook({ hostsNode: 'host', host: LIMA_HOST, vm: true, selected: false, vmState: { kind: 'notSetUp' }, simple: true }, false);
    expect(notSetUp.collapsible).toBe('none');
    // Its menu sets the VM up also while the full view would be read only.
    expect(notSetUp.tooltip).toContain(DockerHostsTexts.setUpInMenu);
    expect(hostRowLook({ hostsNode: 'host', host: 'lab', vm: false, selected: true, simple: true }).contextValue).toBe('simpleHost;remote;engine;selected');
  });

  it('has one row per devspace of this computer: from the registry and from the objects that the read found, sorted by name', () => {
    const inventory = {
      containers: [
        object({ kind: 'container', id: 'c-shop', name: 'devspaces-acme-shop-config-1', devspaceId: 'shop', repository: 'acme/shop', role: 'dev container', state: 'running', sizeBytes: 1000 }),
        object({ kind: 'container', id: 'c-db', name: 'shop-db', devspaceId: 'shop', repository: 'acme/shop', role: 'service db', state: 'running', sizeBytes: 10 }),
        object({ kind: 'container', id: 'c-monitor', name: 'devspaces-monitor', purpose: 'monitor', state: 'running' }),
        object({ kind: 'container', id: 'c-other', name: 'other', devspaceId: 'x', purpose: 'otherDevspace', repository: 'acme/x' }),
      ],
      volumes: [object({ kind: 'volume', id: 'devspaces-acme-api', devspaceId: 'api', repository: 'acme/api', role: 'workspace', sizeBytes: 500 })],
      images: [object({ kind: 'image', id: 'sha256:1', name: 'devspaces-acme-shop', devspaceId: 'shop', repository: 'acme/shop', role: 'image', sizeBytes: 9000, uniqueBytes: 4000 })],
      networks: [],
    };
    const known = [
      { id: 'shop', repository: 'acme/shop', source: 'config' },
      { id: 'shop2', repository: 'acme/shop', source: 'default' },
      { id: 'api', repository: 'acme/api', source: 'config' },
    ];
    const rows = devspaceRows(LIMA_HOST, inventory, known);
    expect(rows.map((row) => [row.devspaceId, row.repository, row.source, row.objects.map((entry) => entry.id), row.report?.id])).toEqual([
      // One devspace of acme/api: no word of the source.
      ['api', 'acme/api', undefined, ['devspaces-acme-api'], 'devspaces-acme-api'],
      // Two devspaces of acme/shop: each with the word of its source; one has nothing on the host (its files are missing).
      ['shop', 'acme/shop', 'config', ['c-shop', 'c-db', 'sha256:1'], 'c-shop'],
      ['shop2', 'acme/shop', 'default', [], undefined],
    ]);
    // An object of a devspace of this computer that the registry does not list (yet): a row with the repository of its label.
    expect(devspaceRows(LIMA_HOST, { ...empty, volumes: inventory.volumes }, []).map((row) => [row.devspaceId, row.repository])).toEqual([['api', 'acme/api']]);
    // Without devspaces: none (the view shows a note).
    expect(devspaceRows(LIMA_HOST, empty, [])).toEqual([]);
  });

  it('opens the report of the dev container, else of a container, else of the workspace volume, else of the first object', () => {
    const dev = object({ kind: 'container', id: 'dev', role: 'dev container' });
    const service = object({ kind: 'container', id: 'service', role: 'service db' });
    const workspace = object({ kind: 'volume', id: 'workspace', role: 'workspace' });
    const image = object({ kind: 'image', id: 'image', role: 'image' });
    expect(reportObject([image, workspace, service, dev])?.id).toBe('dev');
    expect(reportObject([image, workspace, service])?.id).toBe('service');
    expect(reportObject([image, workspace])?.id).toBe('workspace');
    expect(reportObject([image])?.id).toBe('image');
    expect(reportObject([])).toBeUndefined();
  });

  it('shows a devspace with its state, its size and its actions, gray while it does not run', () => {
    const dev = object({ kind: 'container', id: 'dev', name: 'devspaces-acme-shop', role: 'dev container', state: 'running', sizeBytes: 1_000_000 });
    const volume = object({ kind: 'volume', id: 'devspaces-acme-shop', role: 'workspace', sizeBytes: 2_000_000_000 });
    const row: DevspaceRow = { hostsNode: 'devspace', host: LIMA_HOST, devspaceId: 'id-1', repository: 'acme/shop', objects: [dev, volume], report: dev };
    const look = devspaceRowLook(row, 'on');
    expect(look.label).toBe('acme/shop');
    expect(look.description).toBe('devspace · Running · 2 GB');
    expect(look.contextValue).toBe('simpleDevspace;canStopDevspace;canRebuildDevspace;canDeleteDevspace;hostAccessChecked;hasReport');
    expect(look.color).toBeUndefined();
    expect(look.icon).toBe('package');
    expect(look.id).toBe(`simple:devspace:${LIMA_HOST}:id-1`);
    expect(look.tooltip).toContain('container devspaces-acme-shop (dev container)');
    // Stopped, with the checks off, and the word of its source.
    const stopped = devspaceRowLook({ ...row, source: 'default', objects: [{ ...dev, state: 'exited' }, volume] }, 'off');
    expect(stopped.label).toBe('acme/shop · default');
    expect(stopped.description).toBe('devspace · Stopped · 2 GB · host access unrestricted');
    expect(stopped.contextValue).toBe('simpleDevspace;canRebuildDevspace;canDeleteDevspace;hostAccessUnrestricted;hasReport');
    expect(stopped.color).toBe('inactive');
    // Without a dev container, and with nothing on the host.
    expect(devspaceRowLook({ ...row, objects: [volume], report: volume }).description).toBe('devspace · No container · 2 GB');
    const missing = devspaceRowLook({ hostsNode: 'devspace', host: LIMA_HOST, devspaceId: 'id-1', repository: 'acme/shop', objects: [] });
    expect(missing.description).toBe('devspace · Files missing');
    expect(missing.contextValue).toBe('simpleDevspace;canDeleteDevspace');
    expect(missing.tooltip).toContain(DockerHostsTexts.devspaceFilesMissing(LIMA_HOST));
    // rowLook passes the switch of the repository.
    expect(rowLook(row, false, (repository) => (repository === 'acme/shop' ? 'off' : 'on')).contextValue).toContain('hostAccessUnrestricted');
  });

  it('starts a stopped VM with a click on its row in every mode, and has a note when the host has no devspace', () => {
    const stopped: MessageRow = { hostsNode: 'message', host: LIMA_HOST, message: 'vmStopped', simple: true };
    const look = messageRowLook(stopped, false);
    expect(look.label).toBe(DockerHostsTexts.simpleVmStopped);
    expect(look.command).toEqual({ command: Commands.startVm, title: 'Start the VM', arguments: [stopped] });
    expect(look.id).toBe(`simple:message:${LIMA_HOST}:vmStopped`);
    expect(messageRowLook({ hostsNode: 'message', host: LIMA_HOST, message: 'vmNotRead', simple: true }).label).toBe(DockerHostsTexts.simpleVmNotRead);
    const none = messageRowLook({ hostsNode: 'message', host: 'lab', message: 'noDevspaces', simple: true });
    expect(none.label).toBe(DockerHostsTexts.noDevspaces);
    expect(none.command).toBeUndefined();
  });

  it('tells the rows of the simple view from those of the full view', () => {
    expect(isSimpleRow({ hostsNode: 'devspace', host: LIMA_HOST, devspaceId: 'id-1' })).toBe(true);
    expect(isSimpleRow({ hostsNode: 'host', host: LIMA_HOST, simple: true })).toBe(true);
    expect(isSimpleRow({ hostsNode: 'message', host: LIMA_HOST, simple: true })).toBe(true);
    expect(isSimpleRow({ hostsNode: 'host', host: LIMA_HOST })).toBe(false);
    expect(isSimpleRow({ hostsNode: 'object', host: LIMA_HOST, simple: true })).toBe(false);
    expect(isSimpleRow(undefined)).toBe(false);
    expect(isSimpleRow({ kind: 'repository', repository: 'acme/shop' })).toBe(false);
    // A devspace row is a devspace for the commands of the devspace, and a row of its host.
    expect(hostOfNode({ hostsNode: 'devspace', host: LIMA_HOST, devspaceId: 'id-1' })).toBe(LIMA_HOST);
  });
});
