// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The Docker pipes of the Docker calls of Devspaces itself (docs/architecture.md "The Docker pipe"): one pipe per remote
// host in this extension host, at a random address (pipeAddress.ts), served until the window closes. For an SSH host,
// from the first time that a connection of the relay to the host passed its checks (RelayConnections.use); while a
// connection of the relay to the host is open, the Docker CLI of Devspaces gets the pipe as DOCKER_HOST
// (BootstrapDocker), so its calls need no SSH login of their own. Each connection of the pipe becomes a Docker stream of
// that connection (relayDockerDial); when it ended meanwhile, the connection runs its own `ssh … docker system
// dial-stdio`. For the VM of Devspaces (isVmHost: its WSL distribution, or its Lima VM), from the first Docker call of
// an operation there (BootstrapDocker, servePipe), and every Docker call of the extension there uses it: each
// connection runs its own `wsl.exe … docker system dial-stdio`, or `ssh … lima-devspaces sudo -n docker system
// dial-stdio`, which needs no login, so the pipe never depends on a connection of the relay. The pipe
// lets through only the requests that the Docker calls of the extension need (extensionPipeRule, dockerPipeRules.ts), the log
// of a container only while the setting allowContainerLogs is on. It ends the input of an attach after its tar archive
// (`endTarInput`, tarEnd.ts): the build context of the build container, whose end the Docker CLI on Windows cannot send.
// No `vscode`.
import { randomBytes } from 'crypto';
import type { Duplex } from 'stream';
import { hostAccessOf, isVmHost, transportProgramOf } from '../docker/dockerHost';
import { errorMessage } from '../errors';
import { abortError, type Logger, type StartedByteProcess } from '../ports';
import type { RelayConnection } from './connection';
import { DockerPipe, processDockerDial, relayDockerDial } from './dockerPipe';
import { extensionPipeRule } from './dockerPipeRules';
import { dockerPipeAddress } from './pipeAddress';

/**
 * The wait before the pipe of the VM of Devspaces tries to listen again after it could not: every Docker
 * call of an operation there asks for it (BootstrapDocker), and each try would log the same warning. Short, because the
 * calls there that change something have no other way meanwhile.
 */
export const WSL_PIPE_RETRY_MS = 10_000;

export interface HostPipesDeps {
  logger: Logger;
  platform: NodeJS.Platform;
  /** The folder for the folders of the Unix sockets (dockerPipeBase); not used on Windows. */
  base(): string;
  /** The open connection of the relay to `host` for a Docker stream (RelayConnections.get), or undefined. */
  relayConnection(host: string): RelayConnection | undefined;
  /**
   * `ssh … docker system dial-stdio` on `host`, or `wsl.exe … docker system dial-stdio` for a WSL distribution;
   * undefined without the program of the transport or for a host that has none (hostAccessOf).
   */
  dialStdio(host: string): StartedByteProcess | undefined;
  /** The setting allowContainerLogs now: the pipes let through the log of a container only while it is on. */
  allowContainerLogs(): boolean;
  /** Only for the tests: the id of the next pipe (16 hexadecimal digits). */
  randomId?: () => string;
  /** Only for the tests: the clock of WSL_PIPE_RETRY_MS (default Date.now). */
  now?: () => number;
}

/** The Docker pipes of this extension host for the Docker calls of Devspaces, by the Docker host (DockerTarget.host). */
export class HostPipes {
  /** The pipe of each host that is served, or that is starting to listen (`pipe` undefined, until `listening` ends). */
  private readonly pipes = new Map<string, { pipe?: DockerPipe; listening?: Promise<void> }>();
  /** When the pipe of the VM of Devspaces could not listen the last time (WSL_PIPE_RETRY_MS). */
  private readonly vmFailedAt = new Map<string, number>();
  /** The waits for the pipe of each host (whenDockerHost): each one checks dockerHost again after a `serve`. */
  private readonly waits = new Map<string, Set<() => void>>();
  private disposed = false;

  constructor(private readonly deps: HostPipesDeps) {}

  /**
   * DOCKER_HOST for a Docker call of Devspaces to the engine on `host`: the address of the pipe of the host while it
   * serves its address (DockerPipe.isServing: a socket that a cleanup of temporary folders removed, until the pipe
   * listens again at its next refresh, or that another file replaced, does not) and, for an SSH host, a connection of
   * the relay to the host is open; undefined otherwise (the call logs in itself, as before). Never throws.
   */
  dockerHost(host: string): string | undefined {
    const pipe = this.pipes.get(host)?.pipe;
    if (pipe === undefined || !pipe.isServing()) return undefined;
    if (!isVmHost(host) && this.deps.relayConnection(host) === undefined) return undefined;
    return pipe.address.dockerHost;
  }

  /**
   * Resolves when dockerHost gives the pipe of `host`: at once when it does, else at the end of the first `serve` of the
   * host after which it does (for an SSH host, `serve` follows each connection of the relay to it that passed its checks,
   * RelayConnections.use). No time limit: the work in the background on an SSH host waits for the connection of this
   * window to it, and runs only through it (docs/requirements.md R-ENG-002). Rejects with an AbortError when `signal`
   * aborts or the window closes.
   */
  whenDockerHost(host: string, signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted) return Promise.reject(abortError());
    if (this.dockerHost(host) !== undefined) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waits = this.waits.get(host) ?? new Set<() => void>();
      this.waits.set(host, waits);
      const end = (): void => {
        waits.delete(check);
        if (waits.size === 0 && this.waits.get(host) === waits) this.waits.delete(host);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        end();
        reject(abortError());
      };
      const check = (): void => {
        if (this.disposed) onAbort();
        else if (this.dockerHost(host) !== undefined) {
          end();
          resolve();
        }
      };
      waits.add(check);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Serves the pipe of `host` (a host with a transport, hostAccessOf) when it does not listen yet: for an SSH host, a
   * connection of the relay to it passed its checks; for a WSL distribution, a Docker call of an operation there comes.
   * A pipe that does not serve its address anymore (DockerPipe.isServing) is closed, and a new one at a new address
   * takes its place. A pipe that cannot listen is logged; the next call of `serve` tries again, for a WSL distribution
   * only after WSL_PIPE_RETRY_MS. Resolves when the pipe listens or could not, also for a call while another one starts
   * it; never rejects. Then the waits of whenDockerHost for the host check the pipe again.
   */
  async serve(host: string): Promise<void> {
    try {
      await this.listenFor(host);
    } finally {
      this.wake(host);
    }
  }

  /** The waits of whenDockerHost for `host` check the pipe again. */
  private wake(host: string): void {
    for (const check of [...(this.waits.get(host) ?? [])]) check();
  }

  private async listenFor(host: string): Promise<void> {
    const access = hostAccessOf(host);
    if (this.disposed || access === undefined) return;
    const { logger, platform } = this.deps;
    const now = this.deps.now ?? Date.now;
    const failedAt = this.vmFailedAt.get(host);
    if (failedAt !== undefined && Math.abs(now() - failedAt) < WSL_PIPE_RETRY_MS) return;
    const name = `the extension on ${host}`;
    const served = this.pipes.get(host);
    if (served !== undefined) {
      // Starts to listen (this call waits for the same start), or listens.
      if (served.pipe === undefined) return served.listening;
      if (served.pipe.isServing()) return;
      logger.info(`The Docker pipe of ${name} does not serve ${served.pipe.address.dockerHost} anymore, so a new pipe takes its place.`);
      served.pipe.close();
      this.pipes.delete(host);
    }
    const entry: { pipe?: DockerPipe; listening?: Promise<void> } = {};
    this.pipes.set(host, entry);
    const direct = processDockerDial(
      () => {
        const process = this.deps.dialStdio(host);
        // Only a host with a transport gets a pipe (see serve).
        if (process === undefined) throw new Error(`${transportProgramOf(host)} was not found`);
        return process;
      },
      logger,
      host,
    );
    const connect = async (socket: Duplex): Promise<void> => {
      // The VM of Devspaces: always its own `dial-stdio`, so that the calls never depend on a connection of the relay.
      const connection = isVmHost(host) ? undefined : this.deps.relayConnection(host);
      if (connection !== undefined) {
        try {
          relayDockerDial(connection, socket);
          return;
        } catch (error) {
          // The connection ended meanwhile, or has no stream left: this connection only.
          logger.info(`A Docker connection of ${name} goes without the connection of the relay: ${errorMessage(error)}`);
        }
      }
      return direct(socket);
    };
    const listen = async (): Promise<void> => {
      try {
        // A new random address for each pipe: no other window and no other user knows it beforehand.
        const address = dockerPipeAddress((this.deps.randomId ?? (() => randomBytes(8).toString('hex')))(), platform, platform === 'win32' ? '' : this.deps.base());
        const pipe = await DockerPipe.listen({
          address,
          connect,
          requests: extensionPipeRule(() => this.deps.allowContainerLogs()),
          // The build context of the build container: the Docker CLI on Windows cannot end it through the pipe (tarEnd.ts).
          endTarInput: true,
          logger,
          name,
          platform,
          inUseWaitMs: 0,
        });
        this.vmFailedAt.delete(host);
        if (this.disposed) pipe.close();
        else entry.pipe = pipe;
      } catch (error) {
        if (this.pipes.get(host) === entry) this.pipes.delete(host);
        if (isVmHost(host)) this.vmFailedAt.set(host, now());
        logger.warn(
          isVmHost(host)
            ? `The Docker pipe of ${name} cannot listen, so the Docker calls of the extension cannot reach ${host}; it tries again in ${WSL_PIPE_RETRY_MS / 1000} seconds: ${errorMessage(error)}`
            : `The Docker pipe of ${name} cannot listen, so the Docker calls of the extension log in to ${host} each time: ${errorMessage(error)}`,
        );
      }
    };
    entry.listening = listen();
    return entry.listening;
  }

  /** Closes every pipe; their sockets and folders are removed (the window closes). */
  dispose(): void {
    this.disposed = true;
    for (const entry of this.pipes.values()) entry.pipe?.close();
    this.pipes.clear();
    // The waits of whenDockerHost end with an AbortError.
    for (const host of [...this.waits.keys()]) this.wake(host);
  }
}
