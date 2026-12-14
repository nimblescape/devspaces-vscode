// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { isDevContainersCloneVolumeName } from '../devContainers';
import { HELPER_CACHE_VOLUME, composeProjectName, devspaceIdLabel, isDevspaceResourceName } from '../names';
import {
  DEVCONTAINER_ID_PLACEHOLDER,
  HELPER_KNOWN_ENV,
  HELPER_PROCESS_ENV_NAMES,
  MAX_CLI_TEXT_LENGTH,
  SECOND_PASS_VARIABLE_NAMES,
  devcontainerIdOf,
  devspaceDevcontainerId,
  helperCliVariables,
  mayBeSetInHelper,
  resolveCliVariables,
  substituteCliVariables,
  textLengths,
  unresolvedCliVariables,
  variableMatches,
  withDevcontainerIdPlaceholder,
  type CliVariables,
} from './cliVariables';
import { batchRunSpec } from '../helperChannel/batch';
import { batchStepCommand } from './batchSteps';
import { composeMountVolumes } from '../pipeline/pipelineRules';

// Guard: the substitution functions of Dev Container CLI 0.92.0, copied verbatim from
// node_modules/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js (Is, No, ui, vA, k4, m6, g6, v4, C4, b4, w4,
// D6, S4). The first test fails when the installed CLI does not hold this text (another version, or another
// substitution): then substituteCliVariables must be checked against the new CLI, and this copy replaced.
const CLI_VERSION = '0.92.0';
const CLI_FOLDER = path.resolve(__dirname, '../../../node_modules/@devcontainers/cli');
const CLI_SUBSTITUTION_SOURCE =
  "function Is(t,e){let r,n=t.platform===\"win32\",i={...t,get env(){return r||(r=m6(n,t.env))}},s=C4.bin" +
  "d(void 0,n,i);return t.containerWorkspaceFolder&&(i.containerWorkspaceFolder=g6(s,t.containerWorkspa" +
  "ceFolder)),vA(s,e)}function No(t,e){let r;return vA(w4.bind(void 0,()=>r||t&&(r=S4(t))),e)}function " +
  "ui(t,e,r,n){let i=t===\"win32\";return vA(b4.bind(void 0,i,e,m6(i,r)),n)}function vA(t,e){if(typeof e=" +
  "=\"string\")return g6(t,e);if(Array.isArray(e))return e.map(r=>vA(t,r));if(e&&typeof e==\"object\"&&!tt." +
  "isUri(e)){let r=Object.create(null);return Object.keys(e).forEach(n=>{r[n]=vA(t,e[n])}),r}return e}v" +
  "ar k4=/\\$\\{(.*?)\\}/g;function m6(t,e){if(t){let r=Object.create(null);return Object.keys(e).forEach(" +
  "n=>{r[n.toLowerCase()]=e[n]}),r}return e}function g6(t,e){return e.replace(k4,v4.bind(void 0,t))}fun" +
  "ction v4(t,e,r){let n=[],i=r.split(\":\");return i.length>1&&(r=i[0],n=i.slice(1)),t(e,r,n)}function C" +
  "4(t,e,r,n,i){switch(n){case\"env\":case\"localEnv\":return D6(t,e.env,i,r,e.configFile);case\"localWorksp" +
  "aceFolder\":return e.localWorkspaceFolder!==void 0?e.localWorkspaceFolder:r;case\"localWorkspaceFolder" +
  "Basename\":return e.localWorkspaceFolder!==void 0?(t?Lo.win32:Lo.posix).basename(e.localWorkspaceFold" +
  "er):r;case\"containerWorkspaceFolder\":return e.containerWorkspaceFolder!==void 0?e.containerWorkspace" +
  "Folder:r;case\"containerWorkspaceFolderBasename\":return e.containerWorkspaceFolder!==void 0?Lo.posix." +
  "basename(e.containerWorkspaceFolder):r;default:return r}}function b4(t,e,r,n,i,s){return i===\"contai" +
  "nerEnv\"?D6(t,r,s,n,e):n}function w4(t,e,r){return r===\"devcontainerId\"&&t()||e}function D6(t,e,r,n,i" +
  "){if(r.length>0){let s=r[0];t&&(s=s.toLowerCase());let o=e[s];return typeof o==\"string\"?o:r.length>1" +
  "?r[1]:\"\"}throw new he({description:`'${n}'${i?` in ${Lo.posix.basename(i.path)}`:\"\"} can not be reso" +
  "lved because no environment variable name is given.`})}function S4(t){let e=JSON.stringify(t,Object." +
  "keys(t).sort()),r=Buffer.from(e,\"utf-8\"),n=h6.createHash(\"sha256\").update(r).digest();return BigInt(" +
  "`0x${n.toString(\"hex\")}`).toString(32).padStart(52,\"0\")}";

interface CliSubstitution {
  Is: (context: Record<string, unknown>, value: unknown) => unknown;
  No: (idLabels: Record<string, string> | undefined, value: unknown) => unknown;
  S4: (idLabels: Record<string, string>) => string;
}

/** The copied functions, with the modules that the bundle gives them (path, crypto, the URI check, the error class). */
function loadCli(): CliSubstitution {
  class KA extends Error {
    constructor(options: { description: string }) {
      super(options.description);
    }
  }
  const factory = new Function('Lo', 'h6', 'tt', 'he', `${CLI_SUBSTITUTION_SOURCE}\nreturn { Is, No, S4 };`) as (
    ...args: unknown[]
  ) => CliSubstitution;
  return factory(path, crypto, { isUri: () => false }, KA);
}

const cli = loadCli();
const REPOSITORY_FOLDER = '/workspaces/api';
const ID_LABELS = { 'nimblescape.devspaces.id': '3f2a9c1e-0000-4000-8000-000000000001' };
const ENV = { HOME: '/root', FOO: 'bar', EMPTY: '' };

/** What `devcontainer up` does with an entry of the image metadata: Is (local variables), then No (${devcontainerId}). */
function cliUp(value: unknown, context: { localWorkspaceFolder?: string; containerWorkspaceFolder?: string; env: Record<string, string> }, idLabels?: Record<string, string>): unknown {
  return JSON.parse(JSON.stringify(cli.No(idLabels, cli.Is({ platform: 'linux', ...context }, value))));
}

const CASES: Array<[string, unknown]> = [
  ['a default for an unset variable (M1)', 'source=${localEnv:NOPE:devspaces-other-abcdef12},target=/x,type=volume'],
  ['env as an alias of localEnv (M1)', 'source=${env:NOPE:devspaces-worker-cache},target=/c,type=volume'],
  ['the object form (M1)', { source: '${localEnv:NOPE:devspaces-other-abcdef12}', target: '/x', type: 'volume' }],
  ['a foreign name built from the basename (M1)', 'source=devspaces-${localWorkspaceFolderBasename}-abcdef12,target=/x,type=volume'],
  ['node_modules of the repository', 'source=${localWorkspaceFolderBasename}-node_modules,target=${containerWorkspaceFolder}/node_modules,type=volume'],
  ['docker-in-docker', { source: 'dind-var-lib-docker-${devcontainerId}', target: '/var/lib/docker', type: 'volume' }],
  ['shell history', 'source=${devcontainerId}-bashhistory,target=/commandhistory,type=volume'],
  ['a set variable', '${localEnv:HOME}/.ssh'],
  ['a set variable with a default', '${env:FOO:other}'],
  ['an empty set variable with a default', '${localEnv:EMPTY:x}'],
  ['an unset variable without a default', 'a${localEnv:NOPE}b'],
  ['only the first argument after the name is the default', '${localEnv:NOPE:a:b}'],
  ['an empty variable name', '${localEnv:}'],
  ['the workspace folders', '${localWorkspaceFolder}|${localWorkspaceFolderBasename}|${containerWorkspaceFolder}|${containerWorkspaceFolderBasename}'],
  ['arguments after a workspace folder', '${localWorkspaceFolder:x}|${containerWorkspaceFolderBasename:y}'],
  ['an argument after devcontainerId', '${devcontainerId:x}'],
  ['containerEnv of a new container', '${containerEnv:PATH}'],
  ['unknown names', '${unknown}|${}|${UNKNOWN:x}'],
  ['no variable', 'type=tmpfs,target=/tmp'],
  ['a result is not substituted again in the same pass', '${localEnv:NOPE:$}{localEnv:NOPE:devspaces-other-abcdef12}'],
  ['the non-greedy pattern', '${localEnv:NOPE:${localEnv:HOME}}'],
  ['a result that names devcontainerId is resolved by the second pass', '${localEnv:NOPE:$}{devcontainerId}|${localEnv:NOPE:${devcontainerId}}'],
  ['keys stay, values of objects and arrays are substituted', { '${localEnv:FOO}': ['${localEnv:FOO}', 1, true, null, { a: '${localWorkspaceFolderBasename}' }] }],
  ['other values stay', [42, false, null]],
];

describe(`cliVariables: as Dev Container CLI ${CLI_VERSION} substitutes`, () => {
  it('the copy of the substitution is the code of the installed CLI', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(CLI_FOLDER, 'package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe(CLI_VERSION);
    const bundle = fs.readFileSync(path.join(CLI_FOLDER, 'dist', 'spec-node', 'devContainersSpecCLI.js'), 'utf8');
    expect(bundle.includes(CLI_SUBSTITUTION_SOURCE)).toBe(true);
  });

  const context = { localWorkspaceFolder: REPOSITORY_FOLDER, containerWorkspaceFolder: REPOSITORY_FOLDER, env: ENV };

  it.each(CASES)('%s: as the CLI with a devcontainerId', (_name, value) => {
    const devcontainerId = cli.S4(ID_LABELS);
    const ours = substituteCliVariables(value, { ...context, devcontainerId });
    expect(JSON.parse(JSON.stringify(ours))).toEqual(cliUp(value, context, ID_LABELS));
  });

  it.each(CASES)('%s: as the CLI without a devcontainerId (read-configuration before the container exists)', (_name, value) => {
    expect(JSON.parse(JSON.stringify(substituteCliVariables(value, context)))).toEqual(cliUp(value, context));
  });

  it.each(CASES)('%s: as the CLI without workspace folders', (_name, value) => {
    expect(JSON.parse(JSON.stringify(substituteCliVariables(value, { env: ENV })))).toEqual(cliUp(value, { env: ENV }));
  });

  it('substitutes the containerWorkspaceFolder itself first, as the CLI does', () => {
    const variables = { localWorkspaceFolder: REPOSITORY_FOLDER, containerWorkspaceFolder: '/w/${localWorkspaceFolderBasename}/${containerWorkspaceFolder}', env: ENV };
    const value = '${containerWorkspaceFolder}|${containerWorkspaceFolderBasename}';
    expect(substituteCliVariables(value, variables)).toBe(cliUp(value, variables));
    expect(substituteCliVariables(value, variables)).toBe('/w/api//w/${localWorkspaceFolderBasename}/${containerWorkspaceFolder}|${containerWorkspaceFolder}');
    // An empty workspaceFolder is used as it is.
    const empty = { containerWorkspaceFolder: '', env: ENV };
    expect(substituteCliVariables(value, empty)).toBe(cliUp(value, empty));
  });

  it('the concrete results of the M1 vectors and of the common patterns', () => {
    const variables = helperCliVariables('acme/api');
    expect(substituteCliVariables('source=${localEnv:NOPE:devspaces-other-abcdef12},target=/x', variables)).toBe('source=devspaces-other-abcdef12,target=/x');
    expect(substituteCliVariables('${env:NOPE:devspaces-worker-cache}', variables)).toBe('devspaces-worker-cache');
    expect(substituteCliVariables('devspaces-${localWorkspaceFolderBasename}-abcdef12', variables)).toBe('devspaces-api-abcdef12');
    expect(substituteCliVariables('source=${localWorkspaceFolderBasename}-node_modules,target=${containerWorkspaceFolder}/node_modules', variables)).toBe(
      'source=api-node_modules,target=/workspaces/api/node_modules',
    );
    expect(substituteCliVariables('dind-var-lib-docker-${devcontainerId}', variables)).toBe('dind-var-lib-docker-${devcontainerId}');
  });

  it('leaves ${env} and ${localEnv} without a variable name, where the CLI stops with an error', () => {
    for (const value of ['${env}', '${localEnv}']) {
      expect(() => cliUp(value, context)).toThrow('can not be resolved because no environment variable name is given');
      expect(substituteCliVariables(value, context)).toBe(value);
      expect(unresolvedCliVariables(value)).toEqual([value]);
    }
  });
});

describe('cliVariables: the process of the CLI in the workspace helper', () => {
  it('leaves the variables that may be set in the helper, whose values are not known', () => {
    const variables: CliVariables = helperCliVariables('acme/api');
    // HOME is known (/root, HELPER_KNOWN_ENV), the others may be set.
    for (const name of ['PATH', 'HOSTNAME', 'NODE_VERSION', 'YARN_VERSION', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM', 'HTTP_PROXY', 'no_proxy']) {
      expect(mayBeSetInHelper(name)).toBe(true);
      expect(substituteCliVariables(`\${localEnv:${name}:devspaces-other-abcdef12}`, variables)).toBe(`\${localEnv:${name}:devspaces-other-abcdef12}`);
      expect(substituteCliVariables(`\${env:${name}}`, variables)).toBe(`\${env:${name}}`);
    }
    expect(HELPER_PROCESS_ENV_NAMES).toContain('HOME');
    expect(mayBeSetInHelper('HOME')).toBe(true);
    expect(substituteCliVariables('${localEnv:HOME:devspaces-other-abcdef12}|${env:HOME}', variables)).toBe('/root|/root');
  });

  it('resolves the other variables to their default or to an empty text, as the CLI does for a variable that is not set', () => {
    const variables = helperCliVariables('acme/api');
    expect(mayBeSetInHelper('NOPE')).toBe(false);
    // Case-sensitive, as on Linux.
    expect(mayBeSetInHelper('home')).toBe(false);
    expect(substituteCliVariables('${localEnv:NOPE:x}|${localEnv:USERPROFILE}|${localEnv:home:y}', variables)).toBe('x||y');
    // The common bind mount of the .ssh folder: HOME is /root, USERPROFILE (Windows) is not set in the helper.
    expect(substituteCliVariables('source=${localEnv:HOME}${localEnv:USERPROFILE}/.ssh', variables)).toBe('source=/root/.ssh');
  });

  it('uses the repository folder for both workspace folders, as the pipeline runs up', () => {
    expect(helperCliVariables('acme/api')).toMatchObject({ localWorkspaceFolder: '/workspaces/api', containerWorkspaceFolder: '/workspaces/api' });
  });
});

describe('unresolvedCliVariables', () => {
  it.each<[string, string[]]>([
    ['source=${localEnv:HOME}/.ssh', ['${localEnv:HOME}']],
    ['${env:HOSTNAME}-${env:HOSTNAME}', ['${env:HOSTNAME}']],
    ['${localWorkspaceFolderBasename}-x', ['${localWorkspaceFolderBasename}']],
    ['${containerWorkspaceFolder:x}', ['${containerWorkspaceFolder:x}']],
    ['${containerEnv:PATH}', ['${containerEnv:PATH}']],
    ['${env}', ['${env}']],
    // Resolved by the CLI to an opaque ID, or left as written for Docker.
    ['dind-var-lib-docker-${devcontainerId}', []],
    ['${devcontainerId:x}', []],
    ['${unknown}-${}', []],
    ['plain', []],
  ])('%s', (text, expected) => {
    expect(unresolvedCliVariables(text)).toEqual(expected);
  });
});

describe('resolveCliVariables: the leftovers of the raw strings', () => {
  const variables = helperCliVariables('acme/api');
  it.each<[string, unknown, string, string[]]>([
    ['none', 'source=${localEnv:HOME}/.ssh,${localEnv:NOPE:x}', 'source=/root/.ssh,x', []],
    ['a variable of the helper process', '${localEnv:TERM:x}-${env:PWD}', '${localEnv:TERM:x}-${env:PWD}', ['${localEnv:TERM:x}', '${env:PWD}']],
    ['a leftover that the result hides', 'dst=/y${localEnv:NOPE:$}{,src=${localEnv:TERM:v}', 'dst=/y${,src=${localEnv:TERM:v}', ['${localEnv:TERM:v}']],
    ['a result that only looks like a leftover', '${localEnv:NOPE:$}{localEnv:TERM}', '${localEnv:TERM}', []],
    ['${containerEnv:…} and ${env} without a name', '${containerEnv:A}${env}', '${containerEnv:A}${env}', ['${containerEnv:A}', '${env}']],
    ['not ${devcontainerId} and unknown names', '${devcontainerId:x}${unknown}', '${devcontainerId:x}${unknown}', []],
    ['the strings of an object, once each', { a: ['${env:TERM}', '${env:TERM}'], b: '${localWorkspaceFolderBasename}' }, '', ['${env:TERM}']],
  ])('%s', (_name, value, expected, leftovers) => {
    const result = resolveCliVariables(value, variables);
    if (typeof value === 'string') expect(result.value).toBe(expected);
    expect(result.value).toEqual(substituteCliVariables(value, variables));
    expect(result.leftovers).toEqual(leftovers);
  });

  it('counts the leftovers of the workspace folders that are not known, and of a workspaceFolder with a leftover', () => {
    expect(resolveCliVariables('${localWorkspaceFolder}${containerWorkspaceFolderBasename}', {}).leftovers).toEqual(['${localWorkspaceFolder}', '${containerWorkspaceFolderBasename}']);
    const folder = { ...variables, containerWorkspaceFolder: '/workspaces/${localEnv:TERM}' };
    expect(resolveCliVariables('${containerWorkspaceFolder}/x', folder)).toEqual({ value: '/workspaces/${localEnv:TERM}/x', leftovers: ['${localEnv:TERM}'] });
    expect(resolveCliVariables('plain', folder).leftovers).toEqual([]);
  });
});

describe('the placeholder of ${devcontainerId}', () => {
  it('is shaped like the ID of the CLI, and named like no volume of Devspaces', () => {
    expect(DEVCONTAINER_ID_PLACEHOLDER).toMatch(/^[0-9a-v]{52}$/);
    expect(cli.S4(ID_LABELS)).toMatch(/^[0-9a-v]{52}$/);
    for (const name of [DEVCONTAINER_ID_PLACEHOLDER, `x-${DEVCONTAINER_ID_PLACEHOLDER}`, `devspaces-x-${DEVCONTAINER_ID_PLACEHOLDER}`]) {
      expect(isDevspaceResourceName(name)).toBe(false);
      expect(isDevContainersCloneVolumeName(name)).toBe(false);
      expect(name).not.toBe(HELPER_CACHE_VOLUME);
    }
  });

  it('replaces every expression named devcontainerId as the second pass of the CLI does', () => {
    const text = 'a${devcontainerId}b${devcontainerId:,type=bind}c${devcontainerId:x:y}${other}';
    expect(withDevcontainerIdPlaceholder(text)).toBe(`a${DEVCONTAINER_ID_PLACEHOLDER}b${DEVCONTAINER_ID_PLACEHOLDER}c${DEVCONTAINER_ID_PLACEHOLDER}\${other}`);
    const id = cli.S4(ID_LABELS);
    expect(withDevcontainerIdPlaceholder(text).split(DEVCONTAINER_ID_PLACEHOLDER).join(id)).toBe(cli.No(ID_LABELS, text));
  });

  it('leaves ${containerEnv:…} out of the names of the second pass', () => {
    expect(SECOND_PASS_VARIABLE_NAMES).not.toContain('containerEnv');
    expect(unresolvedCliVariables('X=${containerEnv:PATH}${env:TERM}', SECOND_PASS_VARIABLE_NAMES)).toEqual(['${env:TERM}']);
  });
});

// The pattern /\$\{(.*?)\}/g of the CLI takes quadratic time on `${${${…` without `}`. The module finds the same
// matches with a linear scan.
describe('variableMatches: the matches of the pattern of the CLI in linear time', () => {
  const PATTERN = /\$\{(.*?)\}/g;
  const regexMatches = (text: string) => [...text.matchAll(PATTERN)].map((match) => ({ start: match.index, end: match.index + match[0].length, inner: match[1] }));
  // A small random generator with a fixed seed, so a failure can be repeated.
  let seed = 20260927;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const PIECES = ['$', '{', '}', '${', ':', 'env', 'localEnv', 'NOPE', 'HOME', 'x', '\n', '\r', '\u2028', '\u2029', 'devcontainerId', '$$', '}}', ' '];
  const randomText = (): string => Array.from({ length: random(24) }, () => PIECES[random(PIECES.length)]).join('');

  it('finds the matches of the pattern, for 20000 random texts', () => {
    for (let i = 0; i < 20000; i++) {
      const text = randomText();
      expect(variableMatches(text), JSON.stringify(text)).toEqual(regexMatches(text));
    }
  });

  it('substitutes as the CLI, for 5000 random texts', () => {
    const context = { localWorkspaceFolder: REPOSITORY_FOLDER, containerWorkspaceFolder: REPOSITORY_FOLDER, env: ENV };
    for (let i = 0; i < 5000; i++) {
      const text = randomText();
      let expected: unknown;
      try {
        expected = cliUp(text, context, ID_LABELS);
      } catch {
        // ${env} without a name: the CLI stops with an error (see above).
        continue;
      }
      expect(substituteCliVariables(text, { ...context, devcontainerId: cli.S4(ID_LABELS) }), JSON.stringify(text)).toBe(expected);
    }
  });

  it.each<[string, string]>([
    ['${ without }', '${'.repeat(200_000)],
    ['${ with } after a line break', '${'.repeat(200_000) + '\n}'],
    ['$ and {', '${${$'.repeat(100_000)],
  ])('takes linear time: %s', (_name, text) => {
    const start = Date.now();
    variableMatches(text);
    unresolvedCliVariables(text);
    substituteCliVariables(text, helperCliVariables('acme/api'));
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('textLengths', () => {
  it('counts string values and keys, without recursion', () => {
    expect(textLengths({ ab: ['cde', 1, null, { f: 'ghij' }] })).toEqual({ longest: 4, total: 10 });
    let deep: unknown = 'x';
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(textLengths(deep)).toEqual({ longest: 1, total: 1 });
    expect(textLengths('y'.repeat(MAX_CLI_TEXT_LENGTH + 1)).longest).toBe(MAX_CLI_TEXT_LENGTH + 1);
  });
});

describe('the known variables of the helper process', () => {
  it('HOME is /root: the helper runs as root', () => {
    expect(HELPER_KNOWN_ENV).toEqual({ HOME: '/root' });
    const dockerfile = fs.readFileSync(path.resolve(__dirname, '../../../resources/helper/Dockerfile'), 'utf8');
    expect(dockerfile).not.toMatch(/^\s*USER\b/im);
    expect(dockerfile).not.toMatch(/^\s*ENV\s+HOME\b/im);
    // The batch helper container gets no user and no HOME, and its steps of the Dev Container CLI run as root with the
    // variables of the helper (no owner, not the Git user): the spec of its create over the Engine API (batchRunSpec)
    // has no user and no variable, and its command no `--user` or HOME either.
    const spec = batchRunSpec({ session: 'a'.repeat(24), volume: 'v', image: `sha256:${'1'.repeat(64)}`, socket: '/var/run/docker.sock', scriptHash: 'f'.repeat(64) });
    expect(Object.keys(spec).sort()).toEqual(['command', 'image', 'labels', 'mounts', 'name', 'securityOpt', 'tmpfs']);
    expect(spec.command.filter((arg) => arg === '--user' || arg === '-u' || arg.startsWith('--user=') || arg.startsWith('HOME='))).toEqual([]);
    for (const step of [
      batchStepCommand('readConfiguration', { repository: 'o/r', configPath: 'a.json', devspaceId: 'e', merged: true }),
      batchStepCommand('build', { repository: 'o/r', configPath: 'a.json', imageName: 'devspaces-x:1' }),
      batchStepCommand('up', { repository: 'o/r', override: {}, devspaceId: 'e', removeExistingContainer: false }),
      batchStepCommand('runUserCommands', { repository: 'o/r', override: {}, devspaceId: 'e', containerId: 'c'.repeat(64) }),
    ]) {
      expect(step.owner).toBeUndefined();
      expect(step.git).toBe(false);
      expect(step.env.HOME).toBeUndefined();
    }
  });
});

// Guard: the workspace folder of Dev Container CLI 0.92.0 at `up`. read-configuration and build call cn on the folder
// of `--workspace-folder` itself: a folder whose posix extension is `.code-workspace` (case-sensitive) is read as a
// workspace file, and they use its parent folder. `up` (rU) calls cn on `<folder>/<basename>` for such a folder, whose
// parent is the folder itself: at `up`, localWorkspaceFolder is the repository folder for every name. Both are sliced
// from the bundle and must still read as below.
const CLI_WORKSPACE_SOURCE =
  'function cn(t,e){if(C0(e)){let r=t.dirname(e);return{isWorkspaceFile:!0,workspaceOrFolderPath:e,rootFolderPath:r,configFolderPath:r}}' +
  'return{isWorkspaceFile:!1,workspaceOrFolderPath:e,rootFolderPath:e,configFolderPath:e}}function C0(t){return Hx.extname(t)===".code-workspace"}';
// rU (`up`): u = cliHost.cwd, the resolved `--workspace-folder`; e = { hostPath } of the same folder.
const CLI_UP_WORKSPACE_EXPRESSION = 'd=e&&cn(A.path,C0(e.hostPath)?A.path.join(u,Qx.basename(e.hostPath)):u)';

type WorkspaceOf = (folder: string) => { rootFolderPath: string };

describe('helperCliVariables: the workspace folder as `devcontainer up` uses it', () => {
  const bundle = fs.readFileSync(path.join(CLI_FOLDER, 'dist', 'spec-node', 'devContainersSpecCLI.js'), 'utf8');
  // cn and C0, sliced from the bundle.
  const riStart = bundle.indexOf('function cn(t,e)');
  const riEnd = bundle.indexOf('}', bundle.indexOf('function C0(t)', riStart)) + 1;
  const riSource = bundle.slice(riStart, riEnd);
  const { cn, C0 } = new Function('Hx', `${riSource}\nreturn { cn, C0 };`)(path.posix) as {
    cn: (pathModule: typeof path.posix, folder: string) => { rootFolderPath: string };
    C0: (folder: string) => boolean;
  };
  // The expression of rU, sliced from the bundle.
  const kwStart = bundle.indexOf('d=e&&cn(A.path,');
  const kwSource = bundle.slice(kwStart, bundle.indexOf(':u)', kwStart) + 3);
  const upWorkspace: WorkspaceOf = (folder) =>
    new Function('cn', 'C0', 'Qx', 'A', 'u', 'e', `let ${kwSource}; return d;`)(cn, C0, path.posix, { path: path.posix }, folder, { hostPath: folder });
  const readConfigurationWorkspace: WorkspaceOf = (folder) => cn(path.posix, folder);

  it('the slices are the code of the installed CLI', () => {
    expect(riSource).toBe(CLI_WORKSPACE_SOURCE);
    expect(kwSource).toBe(CLI_UP_WORKSPACE_EXPRESSION);
    expect(bundle.includes(`u=A.cwd,${CLI_UP_WORKSPACE_EXPRESSION},`)).toBe(true);
  });

  it.each(['x.code-workspace', 'a.b.code-workspace', '.code-workspace', 'plain', 'x.CODE-WORKSPACE', 'a.code-workspace.git'])(
    'acme/%s: the same workspace folders and results as `up`',
    (name) => {
      const folder = `/workspaces/${name}`;
      const variables = helperCliVariables(`acme/${name}`);
      const up = upWorkspace(folder).rootFolderPath;
      expect(up).toBe(folder);
      expect(variables.localWorkspaceFolder).toBe(up);
      expect(variables.containerWorkspaceFolder).toBe(folder);
      const value = 'source=${localWorkspaceFolderBasename}-node_modules,target=${containerWorkspaceFolder}/x|${localWorkspaceFolder}|${containerWorkspaceFolderBasename}';
      const context = { localWorkspaceFolder: up, containerWorkspaceFolder: folder, env: { HOME: '/root' } };
      expect(substituteCliVariables(value, variables)).toBe(cliUp(value, context));
    },
  );

  it('read-configuration and build use /workspaces for a folder named *.code-workspace, `up` does not', () => {
    expect(readConfigurationWorkspace('/workspaces/x.code-workspace').rootFolderPath).toBe('/workspaces');
    expect(readConfigurationWorkspace('/workspaces/a.b.code-workspace').rootFolderPath).toBe('/workspaces');
    expect(readConfigurationWorkspace('/workspaces/x.CODE-WORKSPACE').rootFolderPath).toBe('/workspaces/x.CODE-WORKSPACE');
    expect(upWorkspace('/workspaces/x.code-workspace').rootFolderPath).toBe('/workspaces/x.code-workspace');
  });

  it('a repository named *.code-workspace: localWorkspaceFolderBasename is the repository name', () => {
    // Not `workspaces-node_modules` (read-configuration's folder): `up` uses the repository folder.
    expect(substituteCliVariables('${localWorkspaceFolderBasename}-node_modules', helperCliVariables('acme/x.code-workspace'))).toBe('x.code-workspace-node_modules');
    expect(substituteCliVariables('${localWorkspaceFolderBasename}', helperCliVariables('acme/.code-workspace'))).toBe('.code-workspace');
    expect(substituteCliVariables('${localWorkspaceFolderBasename}', helperCliVariables('acme/x.CODE-WORKSPACE'))).toBe('x.CODE-WORKSPACE');
  });
});

describe('devcontainerIdOf: `${devcontainerId}` as Dev Container CLI 0.92.0 computes it', () => {
  // The CLI's function `Ar`, which makes the object of the `--id-label` values for S4, copied verbatim (checked below).
  const CLI_ID_LABELS_SOURCE = 'function Ar(t){return(t||[]).reduce((e,r)=>{let n=r.indexOf("=");return n!==-1&&(e[r.substring(0,n)]=r.substring(n+1)),e},{})}';
  const Ar = new Function(`${CLI_ID_LABELS_SOURCE}\nreturn Ar;`)() as (labels: readonly string[]) => Record<string, string>;
  const cliId = (labels: readonly string[]): string => cli.S4(Ar(labels));

  it('the copy of `Ar` is the code of the installed CLI', () => {
    const bundle = fs.readFileSync(path.join(CLI_FOLDER, 'dist', 'spec-node', 'devContainersSpecCLI.js'), 'utf8');
    expect(bundle.includes(CLI_ID_LABELS_SOURCE)).toBe(true);
  });

  it.each<[string, string[]]>([
    ['the id label of the pipeline', [devspaceIdLabel('3f2a9c1e-0000-4000-8000-000000000001')]],
    ['another devspace', [devspaceIdLabel('7c1d2e3f-1111-4222-8333-444444444444')]],
    ['two labels, not sorted', ['z.label=1', 'a.label=2']],
    ['a value with `=`, quotes, and non-ASCII text', ['k=a=b"c\\d', 'ü=ß']],
    ['a label without `=` is dropped, a later one of the same name wins', ['nolabel', 'k=1', 'k=2']],
    ['no labels', []],
    ['an empty value', ['k=']],
  ])('%s', (_name, labels) => {
    const ours = devcontainerIdOf(labels);
    expect(ours).toBe(cliId(labels));
    expect(ours).toMatch(/^[0-9a-v]{52}$/);
  });

  it('devspaceDevcontainerId: the ID for the single id label that the pipeline passes', () => {
    const id = '3f2a9c1e-0000-4000-8000-000000000001';
    expect(devspaceDevcontainerId(id)).toBe(cli.S4(ID_LABELS));
    expect(devspaceDevcontainerId(id)).toBe(cliId([`nimblescape.devspaces.id=${id}`]));
    expect(devspaceDevcontainerId(id)).not.toBe(DEVCONTAINER_ID_PLACEHOLDER);
    expect(devspaceDevcontainerId(id)).not.toBe(devspaceDevcontainerId('7c1d2e3f-1111-4222-8333-444444444444'));
  });
});

describe('helperCliVariables of a Docker Compose run', () => {
  it('knows COMPOSE_PROJECT_NAME, which the pipeline passes to the CLI runs of Docker Compose, with its value', () => {
    // The project is composeProjectName(repository, id).
    const project = composeProjectName('acme/api', '3f2a9c1e-0000-4000-8000-000000000000');
    const variables = helperCliVariables('acme/api', { COMPOSE_PROJECT_NAME: project });
    expect(variables.env).toEqual({ HOME: '/root', COMPOSE_PROJECT_NAME: project });
    expect(substituteCliVariables('source=cache${localEnv:COMPOSE_PROJECT_NAME},target=/c,type=volume', variables)).toBe(`source=cache${project},target=/c,type=volume`);
    const { names } = composeMountVolumes(project, [['source=cache${localEnv:COMPOSE_PROJECT_NAME},target=/c,type=volume']], variables);
    expect(names).toEqual([`${project}_cache${project}`]);
  });

  it('a single container: COMPOSE_PROJECT_NAME is not set, and no variable of the helper process', () => {
    expect(helperCliVariables('acme/api').env).toEqual({ HOME: '/root' });
    expect(substituteCliVariables('cache${localEnv:COMPOSE_PROJECT_NAME}', helperCliVariables('acme/api'))).toBe('cache');
    expect(HELPER_PROCESS_ENV_NAMES).not.toContain('COMPOSE_PROJECT_NAME');
  });
});
