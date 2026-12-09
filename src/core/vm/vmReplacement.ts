// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The replacement of the VM of Devspaces by a new VM from a new Debian release (docs/requirements.md R-VM-007,
// docs/architecture.md "The replacement of the VM"): a new release of Debian comes as a new image of the VM that
// Devspaces pins (vmImagePin.json, whose version starts with the release of Debian). The VM is never upgraded to it in
// place. At a time of devspaces.cacheUpdateSchedule, when no devspace runs in the VM, Devspaces saves the Docker data of
// the VM (/var/lib/docker and /var/lib/containerd: the images, the containers, the volumes with the workspaces, the
// networks and the build cache) into one file on this computer, checked with its SHA-256, removes the old VM, sets up a
// new VM from the image of the pin, puts the data into it, and checks that Docker there lists the same volumes and
// devspace containers. The steps are the same on every platform; only the management of the VM differs (VmPlatform:
// the WSL distribution on Windows, the Lima VM on macOS and Linux, src/core/vm/vmPlatforms.ts). The file stays until
// the new VM has the data: a replacement that broke after the removal of the old VM goes on at the next try. No
// `vscode`.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { errorMessage } from '../errors';
import { abortError, isAbortError, type Logger, type RunResult, type StartedByteProcess } from '../ports';
import { readJson, writeJsonAtomic } from '../storage/atomicJson';
import { LockTimeoutError, withLockFolder } from '../storage/lockFolder';
import { errorCode, retryTransient } from '../storage/paths';
import { freeSpace as statfsFreeSpace } from './vmState';

/** The folder of the replacement in the folder of Devspaces outside of VS Code: `<root>/replacement`. */
export const VM_REPLACEMENT_FOLDER = 'replacement';
/** The file in the VM that the script of the move is written to (a tmpfs, gone after the next start of the VM). */
export const VM_MOVE_SCRIPT_PATH = '/run/devspaces-move';
/** The exit code of the script when a devspace runs in the VM: nothing changed. */
export const MOVE_BUSY_EXIT_CODE = 3;
/** The exit code of the script when the VM is not the new VM of the replacement (`restore`): nothing changed. */
export const MOVE_NOT_TARGET_EXIT_CODE = 4;
/** The space on this computer that the replacement keeps free beyond the data and the image: 1 GiB. */
export const REPLACEMENT_RESERVE_BYTES = 2 ** 30;
/** After this many failed tries after the removal of the old VM, only a try of the user goes on (Try Again). */
export const MAX_AUTOMATIC_TRIES = 3;
/** The time limit of the check in the VM: the size of the Docker data (`du`) can take minutes on a large disk. */
const CHECK_TIMEOUT_MS = 30 * 60_000;
/** The time limit of a short call in the VM (the script, the release, the mark, the start of Docker). */
const SHORT_TIMEOUT_MS = 5 * 60_000;
/** A save or a restore that moves no byte and writes no line ("still working") for this long stops. */
const STALLED_AFTER_MS = 10 * 60_000;
/** The last characters of the error output of the script that the log keeps. */
const MAX_STDERR = 16 * 1024;
/**
 * The lock of the replacement for all windows: its holder refreshes it every 15 seconds, so a lock older than a minute
 * is of a window that ended; another window waits for it one second.
 */
const LOCK_TIMINGS = { staleMs: 60_000, timeoutMs: 1_000 };

/**
 * The script of the move in the VM, as root (VM_MOVE_SCRIPT_PATH), the same in every VM and in every image of the VM, also
 * in an image of an earlier version of Devspaces: Devspaces writes it into the VM before each use. Modes:
 *
 *   check <release>  standard output `release=<N> target=<0|1> source=<token|-> restored=<sha256|-> empty=<0|1>`, and
 *                    when <N> is lower than <release> also `devspaces=<running devspaces> monitor=<0|1>` (the Monitor
 *                    runs its work in the VM), and when neither runs `bytes=<size of the Docker data>` (Docker must
 *                    answer).
 *   release          the same first part, without Docker: `target` is the mark of `mark`, `source` the token of the last
 *                    `save` in this VM, `restored` the SHA-256 of the last `restore` that ended well in this VM, and
 *                    `empty=1` says that the Docker data holds no container of a devspace (read from the files of Docker).
 *   save <token>     standard output: a tar archive of /var/lib/docker and /var/lib/containerd, with the owners, the
 *                    modes, the ACLs and every extended attribute (overlayfs marks its whiteouts with them). Before it,
 *                    under the lock of the package upgrade (which waits for an upgrade that runs), it ends with exit
 *                    code 3 while a devspace or the Monitor runs, writes <token> as the source of the save into the VM,
 *                    and stops Docker. Docker stays stopped after a save that ended well, and the idle check stays
 *                    paused until the removal of the VM or `start`; after a failure, both go on again.
 *   restore <sha256> <fingerprint>
 *                    standard input: the archive of `save`. Only in the new VM of the replacement (the mark of `mark`,
 *                    else exit code 4): it stops Docker, removes its data, unpacks the archive, checks its SHA-256,
 *                    starts Docker, checks the fingerprint, notes the SHA-256 as `restored`, and removes the mark.
 *   mark             marks the VM as the new VM of the replacement.
 *   start            starts Docker again, resumes the idle check, and removes the token of the save (after a save, when
 *                    the old VM stays).
 *
 * The last line of standard error of `save` and `restore` is the result: `devspaces-move saved <sha256> <fingerprint>
 * <volumes> <containers>`, `devspaces-move restored <sha256> <fingerprint> <volumes> <containers>`, `devspaces-move
 * busy` (a devspace runs), `devspaces-move busy monitor`, `devspaces-move notTarget` or `devspaces-move failed`. The fingerprint is the SHA-256 of the sorted names of the
 * named volumes and of the IDs of the containers of devspaces (all states): the volumes hold the workspaces, and an
 * anonymous volume or a helper container that `--rm` removes may go with the stop of Docker. While Docker is stopped,
 * the idle check of the VM (R-VM-004) is paused (SIGSTOP), because it would stop the VM; a service of systemd resumes it
 * when the script ends in any way, also when it is killed. While `save` and `restore` wait without moving data (for the
 * lock, for Docker, for the removal of the old data), they write `still working` on standard error every minute, so
 * that this computer does not take the wait for a stalled transport. dash has no pipefail, so the exit code of tar goes
 * through a file.
 */
export const VM_MOVE_SCRIPT = `#!/bin/sh
# The move of the Docker data of the VM of Devspaces into a new VM (R-VM-007).
# Written by Devspaces (src/core/vm/vmReplacement.ts) before each use.
set -u
# A signal ends the script through its trap of EXIT (Docker starts again after a save that did not end).
trap 'exit 1' HUP INT TERM
trap 'calm' EXIT
mode=\${1:-}
lock=/run/devspaces-setup.lock
fifo=/run/devspaces-move.fifo
sum=/run/devspaces-move.sum
code=/run/devspaces-move.code
lists=/run/devspaces-move.list
target=/var/lib/devspaces/move-target
origin=/var/lib/devspaces/move-source
restored=/var/lib/devspaces/move-restored
label=nimblescape.devspaces.id
monitor_name=devspaces-monitor
beater=

# A line on standard error every minute while the script waits without moving data (see calm). The loop holds neither
# the lock (9) nor standard output (the archive), so that it keeps neither of them open after its end.
beat() {
  calm
  ( exec 9>&- > /dev/null < /dev/null; while sleep 60 > /dev/null 2>&1; do echo "still working" >&2; done ) &
  beater=$!
}

calm() {
  [ -n "$beater" ] && kill "$beater" 2> /dev/null
  beater=
}

result() { echo "devspaces-move $*" >&2; }
fail() { calm; echo "$*" >&2; result failed; exit 1; }

docker_answers() {
  end=$(($(date +%s) + 180))
  until timeout 30 docker info > /dev/null 2>&1; do
    [ "$(date +%s)" -lt "$end" ] || return 1
    sleep 2
  done
}

release() {
  VERSION_ID=
  . /etc/os-release
  number=\${VERSION_ID%%.*}
  case "$number" in ''|*[!0-9]*) fail "/etc/os-release names no release of Debian (VERSION_ID=$VERSION_ID)." ;; esac
  mark=0
  [ -f "$target" ] && mark=1
  token=$(head -c 64 "$origin" 2> /dev/null | tr -cd '0-9a-f')
  moved=$(head -c 64 "$restored" 2> /dev/null | tr -cd '0-9a-f')
  empty=1
  for file in /var/lib/docker/containers/*/config.v2.json; do
    [ -f "$file" ] && grep -q "\\"$label\\"" "$file" && empty=0
  done
  echo "release=$number target=$mark source=\${token:--} restored=\${moved:--} empty=$empty"
}

folders() {
  list=
  for name in docker containerd; do
    [ -d "/var/lib/$name" ] && list="$list $name"
  done
  echo "$list"
}

fingerprint() {
  docker volume ls --quiet > "$lists.volumes" || return 1
  docker ps --all --quiet --no-trunc --filter "label=$label" > "$lists.containers" || return 1
  volumes=$(grep -cvE '^[0-9a-f]{64}$' "$lists.volumes")
  containers=$(grep -c . "$lists.containers")
  digest=$( { grep -vE '^[0-9a-f]{64}$' "$lists.volumes" | LC_ALL=C sort; echo ---; LC_ALL=C sort "$lists.containers"; } | sha256sum | cut -d' ' -f1)
  rm -f "$lists.volumes" "$lists.containers"
  echo "$digest $volumes $containers"
}

pause_idle() {
  pkill -STOP -x idle 2> /dev/null
  systemd-run --quiet --collect --unit="devspaces-move-guard-$$" sh -c "while kill -0 $$ 2> /dev/null; do sleep 2; done; pkill -CONT -x idle" > /dev/null 2>&1 || true
}

stop_docker() {
  systemctl stop docker.socket docker.service containerd.service || fail "Docker Engine in the VM did not stop."
}

start_docker() {
  systemctl start docker.socket docker.service
}

take_lock() {
  exec 9> "$lock"
  flock -w 1800 9 || fail "The package upgrade of the VM did not end within 30 minutes."
}

check() {
  wanted=\${1:-0}
  line=$(release) || exit 1
  number=\${line#release=}
  number=\${number%% *}
  if [ "$number" -ge "$wanted" ]; then
    echo "$line"
    exit 0
  fi
  docker_answers || fail "Docker Engine in the VM does not answer."
  running=$(timeout 60 docker ps --quiet --filter "label=$label" --filter status=running) || fail "Docker Engine in the VM did not list its containers."
  count=$(printf '%s' "$running" | grep -c .)
  monitor=0
  [ -n "$(timeout 60 docker ps --quiet --filter "name=^$monitor_name\\$" --filter status=running)" ] && monitor=1
  if [ "$count" -gt 0 ] || [ "$monitor" = 1 ]; then
    echo "$line devspaces=$count monitor=$monitor"
    exit 0
  fi
  bytes=0
  for name in $(folders); do
    size=$(du -sxb "/var/lib/$name" 2> /dev/null | cut -f1)
    case "$size" in ''|*[!0-9]*) size=0 ;; esac
    bytes=$((bytes + size))
  done
  echo "$line devspaces=0 monitor=0 bytes=$bytes"
}

save() {
  token=\${1:-}
  case "$token" in ''|*[!0-9a-f]*) fail "No token of the save." ;; esac
  beat
  take_lock
  docker_answers || fail "Docker Engine in the VM does not answer."
  running=$(timeout 60 docker ps --quiet --filter "label=$label" --filter status=running) || fail "Docker Engine in the VM did not list its containers."
  if [ -n "$running" ]; then
    calm
    result busy
    exit 3
  fi
  if [ -n "$(timeout 60 docker ps --quiet --filter "name=^$monitor_name\\$" --filter status=running)" ]; then
    calm
    result busy monitor
    exit 3
  fi
  before=$(fingerprint) || fail "Docker Engine in the VM did not list its volumes and containers."
  list=$(folders)
  [ -n "$list" ] || fail "The VM has no Docker data in /var/lib."
  mkdir -p "\${origin%/*}" && echo "$token" > "$origin" || fail "The token of the save could not be written."
  pause_idle
  trap 'calm; rm -f "$origin"; start_docker > /dev/null 2>&1; pkill -CONT -x idle 2> /dev/null' EXIT
  stop_docker
  calm
  rm -f "$fifo" "$sum" "$code"
  mkfifo "$fifo" || fail "The pipe of the SHA-256 could not be made."
  sha256sum < "$fifo" > "$sum" &
  # shellcheck disable=SC2086
  { tar --create --file=- --numeric-owner --xattrs --xattrs-include='*' --acls --one-file-system --directory=/var/lib $list; echo $? > "$code"; } | tee "$fifo"
  wait
  status=$(cat "$code" 2> /dev/null || echo none)
  digest=$(cut -d' ' -f1 "$sum" 2> /dev/null)
  rm -f "$fifo" "$sum" "$code"
  [ "$status" = 0 ] || fail "tar ended with exit code $status."
  [ -n "$digest" ] || fail "The SHA-256 of the data could not be made."
  # The idle check stays paused until the removal of the VM or \`start\`: it would power off the VM with Docker stopped.
  systemctl stop "devspaces-move-guard-$$" > /dev/null 2>&1
  trap 'calm' EXIT
  result "saved $digest $before"
}

restore() {
  expected=\${1:-}
  wanted=\${2:-}
  case "$expected" in ''|*[!0-9a-f]*) fail "No SHA-256 of the data." ;; esac
  case "$wanted" in ''|*[!0-9a-f]*) fail "No fingerprint of the data." ;; esac
  beat
  take_lock
  if [ ! -f "$target" ]; then
    calm
    result notTarget
    exit 4
  fi
  pause_idle
  trap 'calm; pkill -CONT -x idle 2> /dev/null' EXIT
  stop_docker
  rm -rf /var/lib/docker /var/lib/containerd || fail "The Docker data of the new VM could not be removed."
  calm
  rm -f "$fifo" "$sum"
  mkfifo "$fifo" || fail "The pipe of the SHA-256 could not be made."
  sha256sum < "$fifo" > "$sum" &
  tee "$fifo" | tar --extract --file=- --numeric-owner --xattrs --xattrs-include='*' --acls --preserve-permissions --directory=/var/lib
  status=$?
  wait
  digest=$(cut -d' ' -f1 "$sum" 2> /dev/null)
  rm -f "$fifo" "$sum"
  [ "$status" = 0 ] || fail "tar ended with exit code $status."
  [ "$digest" = "$expected" ] || fail "The data that arrived has the SHA-256 $digest, not $expected."
  beat
  start_docker || fail "Docker Engine in the VM did not start."
  docker_answers || fail "Docker Engine in the VM does not answer."
  after=$(fingerprint) || fail "Docker Engine in the VM did not list its volumes and containers."
  [ "\${after%% *}" = "$wanted" ] || fail "Docker Engine in the new VM lists other volumes or devspace containers ($after) than the old VM ($wanted)."
  echo "$digest" > "$restored" || fail "The SHA-256 of the restore could not be noted."
  rm -f "$target"
  calm
  result "restored $digest $after"
}

case "$mode" in
  check) check "\${2:-0}" ;;
  release) release ;;
  save) save "\${2:-}" ;;
  restore) restore "\${2:-}" "\${3:-}" ;;
  mark) mkdir -p "\${target%/*}" && : > "$target" ;;
  start) rm -f "$origin"; start_docker; status=$?; pkill -CONT -x idle 2> /dev/null; exit $status ;;
  *) echo "Usage: devspaces-move check|release|save <token>|restore <sha256> <fingerprint>|mark|start" >&2; exit 2 ;;
esac
`;

/** The release of Debian of an image version of the pin (`13.20261204.0549` gives 13), or undefined. */
export function imageRelease(version: string | null | undefined): number | undefined {
  const match = /^(\d+)\./.exec(version ?? '');
  return match ? Number(match[1]) : undefined;
}

/** What `check` and `release` of the script tell about the VM. */
export interface VmCheck {
  /** The release of Debian in the VM (VERSION_ID of /etc/os-release). */
  release: number;
  /** Whether the VM has the mark of the new VM of the replacement. */
  target: boolean;
  /** The token of the last save in this VM (ReplacementState.token), when it has one. */
  source?: string;
  /** The SHA-256 of the last restore that ended well in this VM, when it had one. */
  restored?: string;
  /** Whether the Docker data of the VM holds no container of a devspace, when the script said it. */
  empty?: boolean;
  /** The devspaces that run in the VM, when the check looked. */
  devspaces?: number;
  /** 1 while the Monitor runs its work in the VM, when the check looked. */
  monitor?: number;
  /** The size of the Docker data in the VM in bytes, when the check looked. */
  bytes?: number;
}

/** The answer of `check` or `release` of the script (one line of `name=value`), or undefined. */
export function parseVmCheck(stdout: string): VmCheck | undefined {
  const line = stdout
    .split('\n')
    .map((text) => text.trim())
    .reverse()
    .find((text) => text.startsWith('release='));
  if (line === undefined) return undefined;
  const values = new Map(line.split(/\s+/).map((pair) => pair.split('=') as [string, string]));
  const number = (name: string): number | undefined => {
    const value = values.get(name);
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const release = number('release');
  if (release === undefined) return undefined;
  const check: VmCheck = { release, target: values.get('target') === '1' };
  const source = values.get('source');
  if (source !== undefined && /^[0-9a-f]{32,64}$/.test(source)) check.source = source;
  const restored = values.get('restored');
  if (restored !== undefined && /^[0-9a-f]{64}$/.test(restored)) check.restored = restored;
  const empty = values.get('empty');
  if (empty === '0' || empty === '1') check.empty = empty === '1';
  const devspaces = number('devspaces');
  const monitor = number('monitor');
  const bytes = number('bytes');
  if (devspaces !== undefined) check.devspaces = devspaces;
  if (monitor !== undefined) check.monitor = monitor;
  if (bytes !== undefined) check.bytes = bytes;
  return check;
}

/** The result line of `save` or `restore` of the script. */
export type MoveResult =
  | { kind: 'saved' | 'restored'; digest: string; fingerprint: string; volumes: number; containers: number }
  | { kind: 'busy'; monitor: boolean }
  | { kind: 'notTarget' | 'failed' };

/** The last result line (`devspaces-move …`) in the error output of the script, or undefined. */
export function parseMoveResult(stderr: string): MoveResult | undefined {
  const line = stderr
    .split('\n')
    .map((text) => text.trim())
    .reverse()
    .find((text) => text.startsWith('devspaces-move '));
  if (line === undefined) return undefined;
  const words = line.split(/\s+/).slice(1);
  const [kind] = words;
  if (kind === 'busy') return { kind, monitor: words[1] === 'monitor' };
  if (kind === 'notTarget' || kind === 'failed') return { kind };
  if (kind !== 'saved' && kind !== 'restored') return undefined;
  const [, digest, fingerprint, volumes, containers] = words;
  const hex = /^[0-9a-f]{64}$/;
  if (!hex.test(digest ?? '') || !hex.test(fingerprint ?? '') || !/^\d+$/.test(volumes ?? '') || !/^\d+$/.test(containers ?? '')) return undefined;
  return { kind, digest, fingerprint, volumes: Number(volumes), containers: Number(containers) };
}

/** The files of the replacement in the folder of Devspaces outside of VS Code (`root`). */
export interface VmReplacementPaths {
  /** `<root>/replacement`. */
  folder: string;
  /** The record of an unfinished replacement (ReplacementState). */
  state: string;
  /** The release of the VM that the last check found, and the time of the last check (ReplacementRecord). */
  record: string;
  /** The Docker data of the old VM: a tar archive. */
  data: string;
  /** The lock folder of the replacement for all windows: `<root>/replacement.lock`. */
  lock: string;
  /** Written while a window replaces the VM (run), so that a removal of the user under the same lock is no replacement. */
  active: string;
}

/**
 * The saved data of a replacement that cannot go into the VM, because a VM of the new release was set up meanwhile: the
 * file `kept-<time>.tar` in the folder of the replacement stays for the user, and the replacement ends.
 */
const KEPT_FILE = /^kept-[0-9TZ-]+\.tar$/;

function keptFile(folder: string, now: number): string {
  return path.join(folder, `kept-${new Date(now).toISOString().replace(/[:.]/g, '-')}.tar`);
}

/** The kept files of the saved data in the folder of the replacement (KEPT_FILE). Never throws. */
async function keptFiles(folder: string): Promise<string[]> {
  const names = await fs.promises.readdir(folder).catch((): string[] => []);
  return names.filter((name) => KEPT_FILE.test(name)).map((name) => path.join(folder, name));
}

export function vmReplacementPaths(root: string): VmReplacementPaths {
  const folder = path.join(root, VM_REPLACEMENT_FOLDER);
  return {
    folder,
    state: path.join(folder, 'state.json'),
    record: path.join(folder, 'record.json'),
    data: path.join(folder, 'data.tar'),
    lock: `${folder}.lock`,
    active: path.join(folder, 'active'),
  };
}

/**
 * The file of the state of the replacement: `none` without the file; `unreadable` when it cannot be read (also after the
 * retries for a virus scanner that holds it); `damaged` when it is no state (broken JSON, a wrong shape). Never throws.
 */
type StateFile = { kind: 'none' } | { kind: 'ok'; state: ReplacementState } | { kind: 'unreadable'; error: unknown } | { kind: 'damaged' };

async function readStateFile(file: string): Promise<StateFile> {
  let text: string;
  try {
    text = await retryTransient(() => fs.promises.readFile(file, 'utf8'));
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable', error };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'damaged' };
  }
  if (typeof value !== 'object' || value === null) return { kind: 'damaged' };
  const state = value as Partial<ReplacementState>;
  if ((state.phase !== 'save' && state.phase !== 'saved') || typeof state.from !== 'number' || typeof state.to !== 'number') return { kind: 'damaged' };
  return { kind: 'ok', state: state as ReplacementState };
}

/**
 * Whether saved data waits (the only copy of the devspaces until the new VM has them): a state `saved` with its file, or
 * a file of the state that cannot be read or is damaged, next to the file of the data. Never throws.
 */
async function savedDataWaits(paths: VmReplacementPaths): Promise<boolean> {
  const file = await readStateFile(paths.state);
  if (file.kind === 'none' || (file.kind === 'ok' && file.state.phase !== 'saved')) return false;
  return exists(paths.data);
}

/**
 * Why the folder of Devspaces outside of VS Code (`root`) must stay for the replacement of the VM, for the uninstall hook
 * (src/core/devspacesFiles.ts): a window replaces the VM now, or the saved Docker data of an unfinished replacement waits
 * for the new VM, and it is the only copy of the devspaces of the VM until then, or the saved data of a replacement that
 * could not go into the VM is kept (KEPT_FILE). Undefined otherwise. Never throws.
 */
export async function replacementKeepsFolder(root: string, now: number = Date.now()): Promise<string | undefined> {
  const paths = vmReplacementPaths(root);
  try {
    const stat = await fs.promises.stat(paths.lock);
    if (now - stat.mtimeMs < LOCK_TIMINGS.staleMs) return 'A window replaces the VM of Devspaces now';
  } catch {
    // No lock: no replacement runs.
  }
  if (await savedDataWaits(paths)) return `The saved data of the VM of Devspaces waits for its new VM in ${paths.folder}`;
  const [kept] = await keptFiles(paths.folder);
  return kept !== undefined ? `The saved data of an earlier VM of Devspaces is kept in ${kept}` : undefined;
}

/**
 * An unfinished replacement. `save`: the save of the Docker data of the old VM runs or broke, and the old VM is still the
 * VM. `saved`: the data is in the file (`sha256`, `bytes`), checked, and from now on the file is the copy of the
 * devspaces until the new VM has them.
 */
export interface ReplacementState {
  phase: 'save' | 'saved';
  /** The release of Debian of the old VM. */
  from: number;
  /** The release of Debian of the image of the pin. */
  to: number;
  /** The version of the image of the pin. */
  version: string;
  startedAt: number;
  /**
   * A random token that the save wrote into the old VM (`source` of `release`): only the VM with this token is the old
   * VM, which the replacement removes.
   */
  token?: string;
  /** The setup of the new VM started: a VM of the new release without the mark and without a devspace is that new VM. */
  creating?: boolean;
  /** The tries that found something unclear with the name of the VM (VmPlatform.occupied). */
  unclear?: number;
  /** The removal of the old VM (with the token of the save) started: a VM that does not answer then is that old VM. */
  removing?: boolean;
  /** The tries that could not move the saved data to its kept name (keep). */
  keepFailures?: number;
  bytes?: number;
  sha256?: string;
  /** The fingerprint of the volumes and the devspace containers of the old VM, and their numbers (VM_MOVE_SCRIPT). */
  fingerprint?: string;
  volumes?: number;
  containers?: number;
  /** The failed tries after the removal of the old VM. */
  failures?: number;
}

/** The last check of the replacement. */
interface ReplacementRecord {
  /** The release of Debian that the VM had at the last check. */
  release?: number;
  /** The time of the last check at a time of the schedule (VmReplacementWindow). */
  checkedAt?: number;
}

/** Whether a replacement runs now (`running`), waits with saved data for its next try (`pending`), or neither. */
export type VmReplacementStatus = 'none' | 'running' | 'pending';

/** What the other flows of Devspaces need of the replacement: its status, and the end of its files after a removal of the VM. */
export interface VmReplacementGuard {
  status(): Promise<VmReplacementStatus>;
  discard(): Promise<void>;
  /**
   * Runs `task` (a removal of the VM) under the lock of the replacement, so that no replacement starts meanwhile;
   * undefined, without running it, while a replacement runs.
   */
  whileNoReplacement<T>(task: () => Promise<T>): Promise<{ value: T } | undefined>;
}

/** A step of the replacement, for the progress. */
export type VmReplacementStep =
  | { kind: 'download'; received: number; total: number | undefined }
  | { kind: 'save'; bytes: number; total: number | undefined }
  | { kind: 'remove' }
  | { kind: 'create' }
  | { kind: 'restore'; bytes: number; total: number };

/** How a replacement ended. */
export type VmReplacementOutcome =
  /** There is no VM of Devspaces. */
  | { kind: 'notSetUp' }
  /** The pin has no image of the VM for this computer. */
  | { kind: 'noImage' }
  /** The VM has the release of the image of the pin, or a newer one. */
  | { kind: 'current'; release: number }
  /** A devspace runs in the VM: the replacement waits for the next time of the schedule. */
  | { kind: 'devspacesRun'; from: number; to: number }
  /** The Monitor runs its work in the VM: the replacement tries again at the next check of a window. */
  | { kind: 'monitorRuns'; from: number; to: number }
  /** This computer has too little free space for the data of the VM and the image. */
  | { kind: 'noSpace'; from: number; to: number; needed: number; free: number }
  /** Another window replaces the VM now. */
  | { kind: 'busy' }
  /** The new VM runs with the data of the old one. */
  | { kind: 'replaced'; from: number; to: number };

/** The lock of the replacement went to another window (for example after a sleep of the computer): it goes on there. */
class LockLostError extends Error {
  constructor() {
    super('Another window took over the replacement of the VM.');
    this.name = 'LockLostError';
  }
}

/**
 * A replacement that failed. `saved` false: the old VM stays the VM, with its data, and the file of the data is gone.
 * `saved` true: the old VM is gone, and its data waits in the file (`file`) for the next try.
 */
export class VmReplacementError extends Error {
  constructor(
    readonly saved: boolean,
    message: string,
    readonly file?: string,
    /** The VM of the new release has no mark of the replacement: a setup of the user made it, so its data stays. */
    readonly notTarget = false,
    /** The file of the state cannot be read now: nothing changed. */
    readonly unreadable = false,
    /** A try that the next check repeats by itself: only logged, unless the user asked. */
    readonly quiet = false,
  ) {
    super(message);
    this.name = 'VmReplacementError';
  }
}

/**
 * The data could not go into the VM (notTarget), and it could not be moved to its kept name either (a virus scanner
 * holds it): the replacement stays pending, and the next try keeps it.
 */
export class NotKeptError extends VmReplacementError {
  constructor(message: string, file: string, quiet = false) {
    super(true, message, file, false, false, quiet);
  }
}

/** Something unclear has the name of the VM (VmPlatform.occupied): a try that is no failure of the replacement. */
class UnclearNameError extends VmReplacementError {
  constructor(message: string, file: string) {
    super(true, message, file);
  }
}

/** The management of the VM of one platform (src/core/vm/vmPlatforms.ts). */
export interface VmPlatform {
  /** For the log: `the Lima VM of Devspaces`, `the WSL distribution of Devspaces`. */
  readonly name: string;
  /** Whether the VM of Devspaces exists (on Windows: the distribution that Devspaces set up). */
  exists(): Promise<boolean>;
  /**
   * Whether something that Devspaces did not set up has the name of the VM: `user` (on Windows: a distribution
   * `devspaces` of the user), `unclear` (on Windows: a distribution that WSL lists without its entry in the registry, a
   * registration or a removal that did not end), or `no`.
   */
  occupied(): Promise<'no' | 'user' | 'unclear'>;
  /** The size of the file of the image of the pin for this computer, or undefined when the pin has none. */
  imageSize(): Promise<number | undefined>;
  /**
   * Runs `command` (words of letters, digits and `/._-`) as root in the VM, which starts when it does not run. Rejects
   * when the transport cannot start.
   */
  run(command: readonly string[], options: { input?: string; timeoutMs: number; signal?: AbortSignal }): Promise<RunResult>;
  /** Starts `command` as root in the VM with standard input and output as bytes. */
  startBytes(command: readonly string[]): Promise<StartedByteProcess>;
  /** The file in the folder of the replacement that download writes, or undefined when the pin has no image. */
  downloadFile(): Promise<string | undefined>;
  /** Downloads the file of the image of the pin to the place where setUp takes it, checked with its SHA-256. */
  download(onProgress: (received: number, total: number | undefined) => void, signal?: AbortSignal): Promise<void>;
  /** Removes the VM with everything in it. */
  remove(): Promise<void>;
  /** Sets up a new VM from the image of the pin, starts it, and returns when Docker there answers. */
  setUp(): Promise<void>;
}

/** Runs the visible part of the replacement with a progress: `report` shows a step; `signal` aborts the download. */
export type ReplacementProgress = <T>(task: (report: (step: VmReplacementStep) => void, signal: AbortSignal) => Promise<T>) => Promise<T>;

export interface VmReplacementDeps {
  platform: VmPlatform;
  /** The folder of Devspaces outside of VS Code (`~/.nimblescape/devspaces`, `%LOCALAPPDATA%\nimblescape\devspaces`). */
  root: string;
  logger: Logger;
  /** The version of the image of the pin (VM_IMAGE_PIN.version). */
  pinVersion: string | null;
  /** Before the old VM is removed: the connections of this window to it end. */
  beforeRemove?: () => void;
  /** For tests. Default: the space of the file system (vmState.ts). */
  freeSpace?: (folder: string) => Promise<number | undefined>;
  /** For tests. Default: Date.now. */
  now?: () => number;
  /** For tests. Default: STALLED_AFTER_MS. */
  stalledAfterMs?: number;
}

/** The replacement of the VM of Devspaces on this computer. */
export class VmReplacement implements VmReplacementGuard {
  readonly paths: VmReplacementPaths;
  /** Whether this window still holds the lock (withLockFolder), while run() runs. */
  private held: (() => Promise<boolean>) | undefined;

  constructor(private readonly deps: VmReplacementDeps) {
    this.paths = vmReplacementPaths(deps.root);
  }

  /** The release of Debian of the image of the pin, or undefined without a version. */
  get targetRelease(): number | undefined {
    return imageRelease(this.deps.pinVersion);
  }

  /**
   * Whether a check of the VM is due, without a call in the VM: the pin has a newer release of Debian than the VM had at
   * the last check, or no check found the release of the VM yet.
   */
  async due(): Promise<boolean> {
    const to = this.targetRelease;
    if (to === undefined) return false;
    const record = await this.readRecord();
    return record.release === undefined || record.release < to;
  }

  /** The time of the last check at a time of the schedule, or undefined before the first one. */
  async lastCheck(): Promise<number | undefined> {
    return (await this.readRecord()).checkedAt;
  }

  /** Notes the time of a check at a time of the schedule. A failure is logged. */
  async noteCheck(at: number): Promise<void> {
    await this.writeRecord({ checkedAt: at });
  }

  /** Whether the VM of Devspaces is set up on this computer (no call in the VM). */
  async vmExists(): Promise<boolean> {
    return this.deps.platform.exists();
  }

  /** The unfinished replacement whose data is saved: the next try sets up the new VM with it. */
  async pending(): Promise<ReplacementState | undefined> {
    const state = await this.readState();
    return state?.phase === 'saved' && (await exists(this.paths.data)) ? state : undefined;
  }

  /**
   * `running` while a window of this computer replaces the VM now (it holds the lock and marks its run, from its check
   * on), `pending` while the saved data of an unfinished replacement waits for its next try, else `none`. While it is not
   * `none`, no other flow of Devspaces uses, sets up or stops the VM; a removal of the VM waits only while it is
   * `running`. Never throws.
   */
  async status(): Promise<VmReplacementStatus> {
    // A removal of the user holds the lock too, without the mark of a run (whileNoReplacement removes one that a window
    // left): no replacement runs then.
    if (await exists(this.paths.active)) {
      try {
        const stat = await fs.promises.stat(this.paths.lock);
        if (this.now() - stat.mtimeMs < LOCK_TIMINGS.staleMs) return 'running';
      } catch {
        // No lock: no replacement runs.
      }
    }
    // Also a file of the state that cannot be read or is damaged: nothing that asks no question removes its data, and
    // the next run of a window decides.
    return (await savedDataWaits(this.paths)) ? 'pending' : 'none';
  }

  /**
   * The replacement, under its lock for all windows: an unfinished one with saved data goes on (finish); else the check
   * in the VM (which starts the VM), and when the VM has an older release of Debian than the image of the pin, no devspace
   * runs there, and this computer has the space, the visible part with `progress`: the download of the image, the save
   * of the data, the removal of the old VM, the setup of the new one, and the restore of the data. Throws a
   * VmReplacementError when it failed, and an AbortError when the download was cancelled.
   */
  async run(progress: ReplacementProgress): Promise<VmReplacementOutcome> {
    let started = false;
    try {
      return await withLockFolder(
        this.paths.lock,
        async (held) => {
          started = true;
          this.held = held;
          // From the check on, the flows of the user wait (status): a Start that began now could still build when the save
          // stops Docker. The check is short when the VM has the release of the pin already.
          await fs.promises.mkdir(this.paths.folder, { recursive: true });
          await fs.promises.writeFile(this.paths.active, '');
          try {
            return await this.runLocked(progress);
          } finally {
            // A window that lost the lock leaves the mark to the window that holds it now.
            if (await held().catch(() => false)) {
              await fs.promises.rm(this.paths.active, { force: true }).catch(() => undefined);
              // Without a VM or an image, nothing stays (only an empty folder goes).
              await fs.promises.rmdir(this.paths.folder).catch(() => undefined);
            }
          }
        },
        LOCK_TIMINGS,
      );
    } catch (error) {
      if (!started && error instanceof LockTimeoutError) return { kind: 'busy' };
      if (error instanceof LockLostError) {
        this.deps.logger.info(`${error.message} This window stops its part.`);
        return { kind: 'busy' };
      }
      throw error;
    } finally {
      this.held = undefined;
    }
  }

  async whileNoReplacement<T>(task: () => Promise<T>): Promise<{ value: T } | undefined> {
    let started = false;
    try {
      return {
        value: await withLockFolder(
          this.paths.lock,
          async () => {
            started = true;
            // The mark of a run whose window ended: under this lock no run goes on, so the flows do not wait for it.
            await fs.promises.rm(this.paths.active, { force: true }).catch(() => undefined);
            return task();
          },
          LOCK_TIMINGS,
        ),
      };
    } catch (error) {
      if (!started && error instanceof LockTimeoutError) return undefined;
      throw error;
    }
  }

  /**
   * Removes the files of an unfinished replacement with the saved data, after the removal of the VM by the user (Remove
   * the VM…, Remove Devspaces from This Computer…), whose question said that every devspace of the VM goes. The record of
   * the release goes too; the kept data of an earlier VM (KEPT_FILE) stays. A failure is logged.
   */
  async discard(): Promise<void> {
    try {
      const kept = await keptFiles(this.paths.folder);
      if (kept.length === 0) {
        await fs.promises.rm(this.paths.folder, { recursive: true, force: true });
        return;
      }
      // The kept data of an earlier VM is not of this VM, so it stays (the user deletes it).
      for (const name of await fs.promises.readdir(this.paths.folder)) {
        if (!KEPT_FILE.test(name)) await fs.promises.rm(path.join(this.paths.folder, name), { recursive: true, force: true });
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') this.deps.logger.warn(`The files of the replacement of the VM in ${this.paths.folder} could not be removed: ${errorMessage(error)}`);
    }
  }

  private async runLocked(progress: ReplacementProgress): Promise<VmReplacementOutcome> {
    const { platform, logger } = this.deps;
    const file = await readStateFile(this.paths.state);
    if (file.kind === 'unreadable' && (await exists(this.paths.data))) {
      // Nothing is changed: the data stays for Try Again of the message (or for the next window).
      throw new VmReplacementError(true, `The state of the replacement of the VM (${this.paths.state}) cannot be read: ${errorMessage(file.error)}`, this.paths.data, false, true);
    }
    if (file.kind === 'damaged' && (await exists(this.paths.data))) {
      // Without its SHA-256, the data cannot go into a VM: it is kept, and the replacement ends. A VM that is there gets
      // its Docker back (a save stops it; `start` does no harm).
      if (await platform.exists().catch(() => false)) await this.startDocker();
      throw await this.keep(new VmReplacementError(true, `The state of the replacement of the VM (${this.paths.state}) is damaged, so the data cannot go into the VM.`, this.paths.data, true));
    }
    const state = file.kind === 'ok' ? file.state : undefined;
    if (state?.phase === 'saved') {
      if (await exists(this.paths.data)) {
        logger.info(`The replacement of the VM of Devspaces by Debian ${state.to} goes on: the data of the old VM is saved in ${this.paths.data}.`);
        return progress((report) => this.finish(state, report));
      }
      // Removed with the VM (discard), or by hand: nothing is left to put into a new VM.
      logger.warn(`The saved data of the replacement of the VM is gone (${this.paths.data}), so the replacement ends.`);
      await fs.promises.rm(this.paths.state, { force: true });
    } else if (state !== undefined) {
      // The save may have ended in the VM before its window wrote the state: Docker there starts again (`start` does no harm).
      await this.dropSave('A save of the data of the VM of Devspaces did not end (its window closed)', true);
    } else if (file.kind === 'none' && (await exists(this.paths.data))) {
      // The file of a replacement that ended, whose removal failed (done). Only without a file of the state: a state that
      // cannot be read now (a virus scanner holds it) may still be the only copy of the devspaces.
      await fs.promises.rm(this.paths.data, { force: true }).catch((error: unknown) => logger.warn(`The file ${this.paths.data} could not be removed: ${errorMessage(error)}`));
    }
    const to = this.targetRelease;
    if (to === undefined || (await platform.imageSize()) === undefined) return { kind: 'noImage' };
    const download = await platform.downloadFile();
    if (!(await platform.exists())) {
      await this.removeDownloads(undefined);
      return { kind: 'notSetUp' };
    }
    // A download of an earlier pin, or a part of one, is of no use any more.
    await this.removeDownloads(download);
    const check = await this.check(to);
    await this.writeRecord({ release: check.release });
    if (check.release >= to) {
      await this.removeDownloads(undefined);
      return { kind: 'current', release: check.release };
    }
    const from = check.release;
    if ((check.devspaces ?? 0) > 0) {
      logger.info(`The VM of Devspaces runs Debian ${from}, and the image of this version of Devspaces has Debian ${to}. A devspace runs in the VM, so the VM is replaced at a later time of the update schedule.`);
      return { kind: 'devspacesRun', from, to };
    }
    if ((check.monitor ?? 0) > 0) {
      logger.info(`The VM of Devspaces runs Debian ${from}, and the image of this version of Devspaces has Debian ${to}. The Monitor works in the VM, so the replacement waits until it has ended.`);
      return { kind: 'monitorRuns', from, to };
    }
    // A download of an earlier try is on the disk already: it needs no more space.
    const downloaded = download === undefined ? 0 : await fileSize(download);
    const needed = (check.bytes ?? 0) + Math.max(0, ((await platform.imageSize()) ?? 0) - downloaded) + REPLACEMENT_RESERVE_BYTES;
    const free = await (this.deps.freeSpace ?? statfsFreeSpace)(this.deps.root);
    if (free !== undefined && free < needed) {
      logger.warn(`The VM of Devspaces stays on Debian ${from}: its replacement by Debian ${to} needs ${needed} bytes of free space in ${this.deps.root} (the Docker data of the VM, the image and 1 GiB), and ${free} bytes are free.`);
      return { kind: 'noSpace', from, to, needed, free };
    }
    logger.info(`The VM of Devspaces runs Debian ${from}, and the image of this version of Devspaces has Debian ${to}: Devspaces replaces the VM and keeps its Docker data (${check.bytes ?? 0} bytes).`);
    return progress(async (report, signal) => {
      await this.download(report, signal);
      const saved = await this.save(from, to, check.bytes, report);
      if (saved === 'busy') return { kind: 'devspacesRun', from, to } as const;
      if (saved === 'monitor') return { kind: 'monitorRuns', from, to } as const;
      return this.finish(saved, report);
    });
  }

  /** `check <release>` in the VM; throws a VmReplacementError (`saved` false) when it fails. */
  private async check(to: number): Promise<VmCheck> {
    const result = await this.script(['check', String(to)], CHECK_TIMEOUT_MS);
    const check = result.exitCode === 0 ? parseVmCheck(result.stdout) : undefined;
    if (check === undefined) throw new VmReplacementError(false, `The check of ${this.deps.platform.name} failed (${endOf(result)}): ${outputOf(result)}`);
    if (check.release < to && (check.devspaces === undefined || (check.devspaces === 0 && (check.monitor ?? 0) === 0 && check.bytes === undefined))) {
      throw new VmReplacementError(false, `The check of ${this.deps.platform.name} gave no size of its Docker data: ${outputOf(result)}`);
    }
    return check;
  }

  /** The download of the image of the pin; throws a VmReplacementError (`saved` false), or an AbortError at a cancel. */
  private async download(report: (step: VmReplacementStep) => void, signal: AbortSignal): Promise<void> {
    report({ kind: 'download', received: 0, total: await this.deps.platform.imageSize() });
    try {
      await this.deps.platform.download((received, total) => report({ kind: 'download', received, total }), signal);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      throw new VmReplacementError(false, `The image of the VM could not be downloaded: ${errorMessage(error)}`);
    }
  }

  /**
   * `save` in the VM, into the file of the data, with its SHA-256 here and in the VM. Returns the state `saved`, or
   * `busy` when a devspace started meanwhile, `monitor` when the Monitor did. Throws a VmReplacementError (`saved` false) after the files of the save
   * went and Docker in the old VM started again.
   */
  private async save(from: number, to: number, total: number | undefined, report: (step: VmReplacementStep) => void): Promise<ReplacementState | 'busy' | 'monitor'> {
    const { logger } = this.deps;
    const version = this.deps.pinVersion ?? '';
    const token = crypto.randomBytes(16).toString('hex');
    await fs.promises.mkdir(this.paths.folder, { recursive: true });
    await this.writeState({ phase: 'save', from, to, version, startedAt: this.now(), token });
    report({ kind: 'save', bytes: 0, total });
    let outcome: { exitCode: number | null; stderr: string; bytes: number; sha256: string };
    try {
      await this.writeScript();
      outcome = await this.receive(['save', token], this.paths.data, (bytes) => report({ kind: 'save', bytes, total }));
    } catch (error) {
      await this.dropSave(`The save of the data of ${this.deps.platform.name} failed`, true);
      throw new VmReplacementError(false, `The data of ${this.deps.platform.name} could not be saved: ${errorMessage(error)}`);
    }
    const result = parseMoveResult(outcome.stderr);
    if (result?.kind === 'busy' && outcome.exitCode === MOVE_BUSY_EXIT_CODE) {
      if (result.monitor) {
        await this.dropSave('The Monitor started in the VM before its data was saved', false);
        logger.info('The Monitor works in the VM of Devspaces, so the replacement waits until it has ended.');
        return 'monitor';
      }
      await this.dropSave('A devspace started in the VM before its data was saved', false);
      logger.info('A devspace started in the VM of Devspaces, so the VM is replaced at a later time of the update schedule.');
      return 'busy';
    }
    if (result?.kind !== 'saved' || outcome.exitCode !== 0 || result.digest !== outcome.sha256 || outcome.bytes === 0) {
      const why =
        result?.kind === 'saved' && result.digest !== outcome.sha256
          ? `the VM made the SHA-256 ${result.digest}, and this computer received the SHA-256 ${outcome.sha256}`
          : `exit code ${outcome.exitCode}: ${tail(outcome.stderr) || '(no output)'}`;
      await this.dropSave(`The save of the data of ${this.deps.platform.name} failed`, true);
      throw new VmReplacementError(false, `The data of ${this.deps.platform.name} could not be saved (${why}).`);
    }
    // Another window may have taken the lock during a long save (a sleep of the computer) and dropped this save.
    await this.ensureHeld();
    const state: ReplacementState = {
      phase: 'saved',
      from,
      to,
      version,
      startedAt: this.now(),
      token,
      bytes: outcome.bytes,
      sha256: outcome.sha256,
      fingerprint: result.fingerprint,
      volumes: result.volumes,
      containers: result.containers,
    };
    try {
      await retryTransient(() => this.writeState(state));
    } catch (error) {
      // Without the state `saved`, the file is no copy of the devspaces: the old VM stays the VM, with its Docker again.
      await this.dropSave(`The state of the save of the data of ${this.deps.platform.name} could not be written`, true);
      throw new VmReplacementError(false, `The state of the replacement could not be written: ${errorMessage(error)}`);
    }
    logger.info(
      `The Docker data of ${this.deps.platform.name} is saved in ${this.paths.data}: ${outcome.bytes} bytes, SHA-256 ${outcome.sha256}, ${result.volumes} named volumes and ${result.containers} devspace containers.`,
    );
    return state;
  }

  /**
   * After the save: the old VM goes (when it is still there), a new VM is set up from the image of the pin and marked,
   * and gets the data; then the files of the replacement go. A failure keeps the data for the next try (VmReplacementError
   * `saved` true), except a failed removal of the old VM, which stays the VM then (`saved` false). A VM that is neither the
   * old VM (its token) nor the new one (its mark, or the setup of this replacement that did not end) was set up by the
   * user meanwhile: it stays, the data is kept in a file of its own, and the replacement ends (keep).
   */
  private async finish(saved: ReplacementState, report: (step: VmReplacementStep) => void): Promise<VmReplacementOutcome> {
    const { platform, logger } = this.deps;
    const name = capitalized(platform.name);
    let state = saved;
    try {
      if (await platform.exists()) {
        const vm = await this.release().catch(async (error: unknown) => {
          // A new VM whose setup was cut (its window ended), or the old VM whose removal broke it halfway, may not start at
          // all. It holds nothing that the file does not hold (the flows of the user wait), so it goes, and the new VM is
          // set up; any other VM that does not answer stays.
          if (state.creating !== true && state.removing !== true) throw error;
          logger.warn(`${name} does not answer (${errorMessage(error)}). It is the ${state.creating === true ? 'new VM of the replacement, whose setup did not end' : 'old VM, whose removal did not end'}; Devspaces removes it.`);
          await this.ensureHeld();
          report({ kind: 'remove' });
          await this.removeUnfinished();
          return undefined;
        });
        if (vm === undefined) {
          // Removed above: set up below.
        } else if (vm.release < state.to) {
          if (state.token === undefined || vm.source !== state.token) {
            throw new VmReplacementError(true, `${name} has Debian ${vm.release}, but it is not the old VM whose data is saved: it was set up meanwhile.`, this.paths.data, true);
          }
          await this.ensureHeld();
          report({ kind: 'remove' });
          // From now on, this VM is the old VM also when its removal breaks it so that it does not answer any more.
          state = { ...state, removing: true };
          await this.writeState(state);
          await this.removeOld(state);
        } else if (state.sha256 !== undefined && vm.restored === state.sha256) {
          // The restore ended in the VM, but its window did not see the end (it closed, or the transport broke).
          logger.info(`${name} has the saved data already: its restore ended before its window did.`);
          return await this.done(state);
        } else if (vm.target) {
          logger.info(`${name} is the new VM of the replacement; it gets the saved data again.`);
        } else if (state.creating === true && vm.empty === true) {
          logger.info(`${name} is the new VM of the replacement, whose setup did not end; Devspaces removes it and sets it up again.`);
          await this.ensureHeld();
          report({ kind: 'remove' });
          await this.removeUnfinished();
        } else {
          throw new VmReplacementError(true, `${name} has Debian ${vm.release}, but it is not the new VM of the replacement: it was set up meanwhile.`, this.paths.data, true);
        }
      } else {
        const taken = await platform.occupied();
        if (taken === 'user') throw new VmReplacementError(true, `Something that Devspaces did not set up has the name of ${platform.name} now.`, this.paths.data, true);
        if (taken === 'unclear') {
          const why = `Something has the name of ${platform.name}, but Devspaces cannot tell what it is (a registration or a removal that did not end)`;
          // It may end by itself; after MAX_AUTOMATIC_TRIES tries that found it (its own count), the data is kept, so that
          // the flows of Devspaces are free again.
          const unclear = (state.unclear ?? 0) + 1;
          if (unclear >= MAX_AUTOMATIC_TRIES) throw new VmReplacementError(true, `${why}.`, this.paths.data, true);
          await this.ensureHeld();
          await this.writeState({ ...state, unclear });
          throw new UnclearNameError(`${why}; Devspaces tries again.`, this.paths.data);
        }
      }
      if (state.unclear !== undefined || state.keepFailures !== undefined) {
        // The name is clear now, and the data may go into the VM: a later unclear name, or a later failed move of the data,
        // counts from the start (also written with the next state).
        state = { ...state, unclear: undefined, keepFailures: undefined };
        await this.ensureHeld();
        await this.writeState(state).catch((writeError: unknown) => logger.warn(`The state of the replacement could not be written: ${errorMessage(writeError)}`));
      }
      if (!(await platform.exists())) {
        report({ kind: 'create' });
        logger.info(`Devspaces sets up the new VM of Devspaces from the image ${state.version}.`);
        await this.ensureHeld();
        state = { ...state, creating: true };
        await this.writeState(state);
        await platform.setUp();
        await this.mark();
      }
      await this.ensureHeld();
      report({ kind: 'restore', bytes: 0, total: state.bytes ?? 0 });
      await this.restore(state, (bytes) => report({ kind: 'restore', bytes, total: state.bytes ?? 0 }));
      await this.ensureHeld();
    } catch (error) {
      if (error instanceof LockLostError) throw error;
      // Its own count is written: it is no failure of the replacement, so the automatic tries go on until it keeps the data.
      if (error instanceof UnclearNameError) throw error;
      let failed = error;
      if (failed instanceof VmReplacementError && !failed.saved) throw failed;
      // A window that lost the lock leaves the data and the state to the window that holds it now (run: busy). A lock
      // whose token cannot be read counts as held here, so that the failure counts.
      if (!(await this.isHeld(true))) throw new LockLostError();
      if (failed instanceof VmReplacementError && failed.notTarget) {
        const kept = await this.keep(failed);
        // Kept: the replacement has ended.
        if (kept.notTarget) throw kept;
        // The retries of the move can take minutes: a window that lost the lock meanwhile writes no state.
        if (!(await this.isHeld(true))) throw new LockLostError();
        failed = kept;
        // Not moved (a virus scanner holds it): no VM changes, so the next tries keep it again, quietly, and only from
        // the MAX_AUTOMATIC_TRIES-th on it counts as a failed try with its message.
        const keepFailures = (state.keepFailures ?? 0) + 1;
        if (keepFailures < MAX_AUTOMATIC_TRIES) {
          // Quiet only with its count written: else the tries would never end; then it counts as a failed try.
          const written = await this.writeState({ ...state, keepFailures }).then(
            () => true,
            (writeError: unknown) => {
              logger.warn(`The state of the replacement could not be written: ${errorMessage(writeError)}`);
              return false;
            },
          );
          if (written) throw new NotKeptError(kept.message, this.paths.data, true);
        }
        state = { ...state, keepFailures };
      }
      const failures = (state.failures ?? 0) + 1;
      await this.writeState({ ...state, failures }).catch((writeError: unknown) => logger.warn(`The state of the replacement could not be written: ${errorMessage(writeError)}`));
      if (failed instanceof VmReplacementError) throw failed;
      throw new VmReplacementError(true, `The new VM of Devspaces could not get the saved data: ${errorMessage(failed)}`, this.paths.data);
    }
    return this.done(state);
  }

  /** The end of a replacement whose new VM has the data: the files go, and the record notes the new release. */
  private async done(state: ReplacementState): Promise<VmReplacementOutcome> {
    const { logger } = this.deps;
    // The new VM has the data. A file that stays (a virus scanner holds it longer than the retries) is only logged, and
    // the record keeps the earlier release: so the replacement stays due, and its next run at a time of the schedule
    // removes a data.tar without a state, or ends a state without its data, and then notes the release (`current`).
    let removed = true;
    for (const file of [this.paths.data, this.paths.state]) {
      await retryTransient(() => fs.promises.rm(file, { force: true })).catch((error: unknown) => {
        removed = false;
        logger.warn(`The file ${file} could not be removed: ${errorMessage(error)}`);
      });
    }
    // The setup moved the download to its place; one that it could not move is of no use any more.
    await this.removeDownloads(undefined);
    if (removed) await this.writeRecord({ release: state.to });
    this.deps.logger.info(`The VM of Devspaces runs Debian ${state.to} now, with the Docker data of the old VM (${state.volumes ?? 0} named volumes, ${state.containers ?? 0} devspace containers).`);
    return { kind: 'replaced', from: state.from, to: state.to };
  }

  /**
   * The end of a replacement whose data cannot go into the VM (`error`, notTarget): the data moves to a kept file, which
   * the user deletes, and the state goes, so that the flows of Devspaces use the VM again. Returns the error to throw,
   * with the kept file (or the file of the data, when the move failed).
   */
  private async keep(error: VmReplacementError): Promise<VmReplacementError> {
    const { logger } = this.deps;
    const kept = keptFile(this.paths.folder, this.now());
    try {
      await retryTransient(() => fs.promises.rename(this.paths.data, kept));
    } catch (renameError) {
      // Not kept: the state stays, and the replacement is still pending (Try Again, or the next check, keeps it).
      logger.warn(`The saved data in ${this.paths.data} could not be kept as ${kept}: ${errorMessage(renameError)}`);
      return new NotKeptError(`${error.message} The saved data could not be moved to a file of its own: ${errorMessage(renameError)}`, this.paths.data);
    }
    // A state without its data ends at the next run, and the flows do not wait for it (status).
    await retryTransient(() => fs.promises.rm(this.paths.state, { force: true })).catch((rmError: unknown) => logger.warn(`The file ${this.paths.state} could not be removed: ${errorMessage(rmError)}`));
    logger.warn(`${error.message} Devspaces does not put the saved data into it; the data of the old VM stays in ${kept}.`);
    return new VmReplacementError(true, error.message, kept, true);
  }

  /**
   * Removes the old VM. When that fails and the old VM still answers with the token of the save, it stays the VM: Docker
   * there starts again, and the files of the save go (VmReplacementError `saved` false). When it does not answer so, the
   * data stays for the next try (`saved` true).
   */
  private async removeOld(state: ReplacementState): Promise<void> {
    const { platform, logger } = this.deps;
    this.deps.beforeRemove?.();
    logger.info(`Devspaces removes the old VM of Devspaces (Debian ${state.from}); its data is saved in ${this.paths.data}.`);
    try {
      await platform.remove();
    } catch (error) {
      if (!(await platform.exists().catch(() => true))) {
        logger.warn(`The removal of the old VM reported a failure, but the VM is gone: ${errorMessage(error)}`);
        return;
      }
      // Only an old VM that still answers with the token of the save stays the VM; one that the removal broke halfway
      // may have lost its disk, so the saved data stays for the next try.
      const intact = await this.release().then(
        (vm) => vm.source !== undefined && vm.source === state.token,
        () => false,
      );
      if (!intact) throw new VmReplacementError(true, `The old VM of Devspaces could not be removed completely, so the saved data stays for the next try: ${errorMessage(error)}`, this.paths.data);
      await this.dropSave(`The old VM could not be removed (${errorMessage(error)})`, true);
      throw new VmReplacementError(false, `The old VM of Devspaces could not be removed, so it stays the VM: ${errorMessage(error)}`);
    }
  }

  /** Removes a new VM whose setup did not end, for a new setup; throws when it stays. */
  private async removeUnfinished(): Promise<void> {
    const { platform, logger } = this.deps;
    this.deps.beforeRemove?.();
    try {
      await platform.remove();
    } catch (error) {
      if (await platform.exists().catch(() => true)) throw error;
      logger.warn(`The removal of the unfinished new VM reported a failure, but the VM is gone: ${errorMessage(error)}`);
    }
  }

  /** Throws a LockLostError when another window took the lock (before each step that changes the VM or the files). */
  private async ensureHeld(): Promise<void> {
    if (!(await this.isHeld(false))) throw new LockLostError();
  }

  /**
   * Whether this window still holds the lock of the replacement (true outside of run); `whenUnknown` when its token
   * cannot be read (before a change: false, so nothing changes).
   */
  private async isHeld(whenUnknown: boolean): Promise<boolean> {
    return this.held === undefined || (await this.held().catch(() => whenUnknown));
  }

  /** `restore` in the new VM from the file of the data; throws when it failed. */
  private async restore(state: ReplacementState, onBytes: (bytes: number) => void): Promise<void> {
    if (state.sha256 === undefined || state.fingerprint === undefined) throw new Error('The state of the replacement names no SHA-256 or fingerprint of the saved data.');
    await this.writeScript();
    const outcome = await this.send(['restore', state.sha256, state.fingerprint], this.paths.data, onBytes);
    const result = parseMoveResult(outcome.stderr);
    if (result?.kind === 'notTarget' && outcome.exitCode === MOVE_NOT_TARGET_EXIT_CODE) {
      throw new VmReplacementError(true, `${capitalized(this.deps.platform.name)} is not the new VM of the replacement: it has no mark of the replacement.`, this.paths.data, true);
    }
    if (result?.kind !== 'restored' || outcome.exitCode !== 0 || result.digest !== state.sha256 || result.fingerprint !== state.fingerprint) {
      throw new Error(`the restore ended with exit code ${outcome.exitCode}: ${tail(outcome.stderr) || '(no output)'}`);
    }
  }

  /** `release` in the VM: its release of Debian and its mark, without Docker. */
  private async release(): Promise<VmCheck> {
    const result = await this.script(['release'], SHORT_TIMEOUT_MS);
    const check = result.exitCode === 0 ? parseVmCheck(result.stdout) : undefined;
    if (check === undefined) throw new Error(`The release of ${this.deps.platform.name} could not be read (${endOf(result)}): ${outputOf(result)}`);
    return check;
  }

  /** `mark` in the new VM. */
  private async mark(): Promise<void> {
    const result = await this.script(['mark'], SHORT_TIMEOUT_MS);
    if (result.exitCode !== 0) throw new Error(`The new VM could not be marked (${endOf(result)}): ${outputOf(result)}`);
  }

  /** Writes the script into the VM, then runs it with `args`. */
  private async script(args: readonly string[], timeoutMs: number): Promise<RunResult> {
    await this.writeScript();
    return this.deps.platform.run(['sh', VM_MOVE_SCRIPT_PATH, ...args], { timeoutMs });
  }

  /** Writes the script into the VM (`tee`, as root, so that no word needs quotes on any transport). */
  private async writeScript(): Promise<void> {
    const result = await this.deps.platform.run(['tee', VM_MOVE_SCRIPT_PATH], { input: VM_MOVE_SCRIPT, timeoutMs: SHORT_TIMEOUT_MS });
    // A plain error: before the save it changes nothing, after the removal of the old VM it counts as a failed try.
    if (result.exitCode !== 0) throw new Error(`The script of the replacement could not be written into ${this.deps.platform.name} (${endOf(result)}): ${outputOf(result)}`);
  }

  /**
   * Runs the script with `args` and writes its standard output into `file` (written anew, synced to the disk at its end),
   * with its SHA-256. `onBytes` gets the bytes so far.
   */
  private async receive(args: readonly string[], file: string, onBytes: (bytes: number) => void): Promise<{ exitCode: number | null; stderr: string; bytes: number; sha256: string }> {
    const handle = await fs.promises.open(file, 'w');
    let closed = false;
    try {
      const process = await this.deps.platform.startBytes(['sh', VM_MOVE_SCRIPT_PATH, ...args]);
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      let stderr = '';
      let writing: Promise<unknown> = Promise.resolve();
      let writeError: unknown;
      let finished = false;
      const stall = this.stallWatch(() => process.kill());
      process.onStderr((text) => {
        // The script writes "still working" while it waits for the lock or for Docker.
        stall.touch();
        stderr = (stderr + text).slice(-MAX_STDERR);
      });
      const ended = new Promise<void>((resolve) => {
        process.onStdout(
          (chunk) => {
            // Output after the end of the wait below (a process that the script left) does not count.
            if (finished) return;
            stall.touch();
            hash.update(chunk);
            bytes += chunk.length;
            onBytes(bytes);
            // One write at a time: the program waits while the file is behind (the pipe fills).
            process.pauseStdout();
            writing = writing
              .then(() => handle.write(chunk))
              .then(
                () => process.resumeStdout(),
                (error: unknown) => {
                  writeError = error;
                  process.kill();
                },
              );
          },
          () => resolve(),
        );
      });
      process.end();
      const exited = await stall.orStall(process.exited);
      // The end of the program comes after the end of its output; a program that could not start has no end of its output.
      if (exited.error === undefined && !stall.fired) await ended;
      finished = true;
      process.kill();
      await writing;
      stall.stop();
      if (exited.error !== undefined) throw exited.error;
      if (writeError !== undefined) throw new Error(`The file ${file} could not be written: ${errorMessage(writeError)}`);
      if (stall.fired) throw new Error(`no byte came for ${Math.round(this.stalledAfterMs() / 60_000)} minutes`);
      await handle.sync();
      await handle.close();
      closed = true;
      return { exitCode: exited.exitCode, stderr, bytes, sha256: hash.digest('hex') };
    } finally {
      if (!closed) await handle.close().catch(() => undefined);
    }
  }

  /** Runs the script with `args` and gives it the content of `file` on its standard input. `onBytes` gets the bytes so far. */
  private async send(args: readonly string[], file: string, onBytes: (bytes: number) => void): Promise<{ exitCode: number | null; stderr: string }> {
    const process = await this.deps.platform.startBytes(['sh', VM_MOVE_SCRIPT_PATH, ...args]);
    let stderr = '';
    let done = false;
    const stall = this.stallWatch(() => process.kill());
    process.onStderr((text) => {
      // The script writes "still working" while it waits for the lock, for the removal of the old data or for Docker.
      stall.touch();
      stderr = (stderr + text).slice(-MAX_STDERR);
    });
    process.onStdout(
      () => undefined,
      () => undefined,
    );
    const exited = stall.orStall(process.exited).then((value) => {
      done = true;
      return value;
    });
    let sent = 0;
    try {
      const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
      try {
        for await (const chunk of stream) {
          if (done) break;
          const buffer = chunk as Buffer;
          stall.touch();
          if (!process.write(buffer)) {
            // The program holds more than it wants: wait until it wants more, or until it ended.
            await Promise.race([new Promise<void>((resolve) => process.onDrain(resolve)), exited]);
          }
          sent += buffer.length;
          onBytes(sent);
        }
      } finally {
        stream.destroy();
      }
    } catch (error) {
      process.kill();
      await exited;
      stall.stop();
      throw new Error(`The file ${file} could not be read: ${errorMessage(error)}`, { cause: error });
    }
    process.end();
    const result = await exited;
    stall.stop();
    if (result.error !== undefined) throw result.error;
    if (stall.fired) throw new Error(`the VM took no byte for ${Math.round(this.stalledAfterMs() / 60_000)} minutes`);
    return { exitCode: result.exitCode, stderr };
  }

  /**
   * A watch that calls `onStall` when `touch` was not called for stalledAfterMs. `orStall` ends a wait for the end of a
   * program then too: its end comes only with the end of its output, which a process that it left can hold open, and a
   * stop of a program that ended reaches no such process.
   */
  private stallWatch(onStall: () => void): {
    touch: () => void;
    stop: () => void;
    orStall: (exited: Promise<{ exitCode: number | null; error?: Error }>) => Promise<{ exitCode: number | null; error?: Error }>;
    readonly fired: boolean;
  } {
    let fired = false;
    let timer: NodeJS.Timeout | undefined;
    let stalled!: () => void;
    const stall = new Promise<{ exitCode: null }>((resolve) => {
      stalled = () => resolve({ exitCode: null });
    });
    const ms = this.stalledAfterMs();
    const touch = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fired = true;
        onStall();
        stalled();
      }, ms);
    };
    touch();
    return {
      touch,
      stop: () => clearTimeout(timer),
      orStall: (exited) => Promise.race([exited, stall]),
      get fired() {
        return fired;
      },
    };
  }

  /**
   * Removes the files of a save that did not end well (`why`, for the log), while the old VM is still the VM; with
   * `startDocker`, Docker in the old VM starts again (the script stopped it). Never throws.
   */
  private async dropSave(why: string, startDocker: boolean): Promise<void> {
    const { logger } = this.deps;
    logger.info(`${why}: the old VM stays the VM, and the files of the save are removed.`);
    await fs.promises.rm(this.paths.data, { force: true }).catch((error: unknown) => logger.warn(`The file ${this.paths.data} could not be removed: ${errorMessage(error)}`));
    await fs.promises.rm(this.paths.state, { force: true }).catch((error: unknown) => logger.warn(`The file ${this.paths.state} could not be removed: ${errorMessage(error)}`));
    if (startDocker) await this.startDocker();
  }

  /** `start` of the script: Docker in the VM starts again, and the idle check goes on. Never throws. */
  private async startDocker(): Promise<void> {
    const { logger } = this.deps;
    try {
      const result = await this.script(['start'], SHORT_TIMEOUT_MS);
      if (result.exitCode !== 0) logger.warn(`Docker in ${this.deps.platform.name} did not start again (${endOf(result)}): ${outputOf(result)}. It starts with the next start of the VM.`);
    } catch (error) {
      logger.warn(`Docker in ${this.deps.platform.name} did not start again: ${errorMessage(error)}. It starts with the next start of the VM.`);
    }
  }

  /**
   * Removes the files of earlier downloads from the folder of the replacement: everything but the state, the record, the
   * data, the kept data, and `keep` (the download of the pin). Never throws.
   */
  private async removeDownloads(keep: string | undefined): Promise<void> {
    const names = await fs.promises.readdir(this.paths.folder).catch((): string[] => []);
    const stays = new Set([path.basename(this.paths.state), path.basename(this.paths.record), path.basename(this.paths.data), path.basename(this.paths.active), ...(keep !== undefined ? [path.basename(keep)] : [])]);
    for (const name of names) {
      if (stays.has(name) || KEPT_FILE.test(name)) continue;
      // `.record.json.<pid>.<hex>.tmp`: a write of another window (writeJsonAtomic) that is not renamed yet; one that is
      // a minute old was left by a write that ended without its rename.
      if (/^\.(record|state)\.json\..*\.tmp$/.test(name)) {
        const stat = await fs.promises.stat(path.join(this.paths.folder, name)).catch(() => undefined);
        if (stat === undefined || this.now() - stat.mtimeMs < 60_000) continue;
      }
      await fs.promises.rm(path.join(this.paths.folder, name), { recursive: true, force: true }).then(
        () => this.deps.logger.info(`The earlier download ${name} in ${this.paths.folder} was removed.`),
        (error: unknown) => this.deps.logger.warn(`The file ${name} in ${this.paths.folder} could not be removed: ${errorMessage(error)}`),
      );
    }
  }

  private async readState(): Promise<ReplacementState | undefined> {
    const file = await readStateFile(this.paths.state);
    return file.kind === 'ok' ? file.state : undefined;
  }

  private async writeState(state: ReplacementState): Promise<void> {
    await writeJsonAtomic(this.paths.state, state);
  }

  private async readRecord(): Promise<ReplacementRecord> {
    const record = await readJson<ReplacementRecord>(this.paths.record);
    if (record === undefined || typeof record !== 'object' || record === null) return {};
    return {
      ...(typeof record.release === 'number' ? { release: record.release } : {}),
      ...(typeof record.checkedAt === 'number' ? { checkedAt: record.checkedAt } : {}),
    };
  }

  /** Changes the record with `change`. A failure is logged. */
  private async writeRecord(change: ReplacementRecord): Promise<void> {
    try {
      await writeJsonAtomic(this.paths.record, { ...(await this.readRecord()), ...change });
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') this.deps.logger.warn(`The record of the replacement of the VM could not be written: ${errorMessage(error)}`);
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private stalledAfterMs(): number {
    return this.deps.stalledAfterMs ?? STALLED_AFTER_MS;
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.promises.access(file).then(
    () => true,
    () => false,
  );
}

async function fileSize(file: string): Promise<number> {
  return fs.promises.stat(file).then(
    (stat) => stat.size,
    () => 0,
  );
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function tail(text: string): string {
  return text.trim().slice(-2000);
}

function endOf(result: RunResult): string {
  return result.timedOut ? 'no answer in time' : `exit code ${result.exitCode}`;
}

function outputOf(result: RunResult): string {
  return tail(result.stderr || result.stdout) || '(no output)';
}
