// SPDX-License-Identifier: MIT
// © 2026 Hannes Stauss (scalarion@nimblescape.com)
// Licensed under the MIT License. See LICENSE in the repository root for details.

// The build of an image in the build container (buildxImage.ts) through the Docker pipe of the extension, against the
// real Docker engine, from a Docker CLI whose connection cannot end its input: the Docker CLI on Windows reaches the
// pipe through a named pipe of Node.js, which has no half-close, so the end of the input of `docker run -i` (the tar
// archive of the build context) never comes. Here a socket in front of the pipe drops that end. The pipe ends the
// input itself after the archive (tarEnd.ts), so the build does not wait at "load remote build context" forever.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { BootstrapDocker } from '../../src/core/docker/bootstrapDocker';
import { NodeProcessRunner } from '../../src/core/process';
import { DockerPipe, processDockerDial } from '../../src/core/relay/dockerPipe';
import { extensionPipeRule } from '../../src/core/relay/dockerPipeRules';
import { dockerPipeAddress } from '../../src/core/relay/pipeAddress';
import { TEST_BASE_IMAGE, TEST_RUN_LABEL, removeRunObjects } from './dockerRun';
import { dockerTestContext } from './harness';

/** The longest time of the build here: without the end of its input, it would wait forever. */
const BUILD_TIMEOUT_MS = 4 * 60_000;

/**
 * A Unix socket at `listenPath` in front of the socket `target` that drops the half-close of its clients, as a named
 * pipe of Node.js on Windows does: every byte goes on in both directions, the end of the engine's direction too.
 */
async function withoutHalfClose(listenPath: string, target: string): Promise<{ close(): void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ path: target, allowHalfOpen: true });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    }
    client.on('data', (chunk: Buffer) => upstream.write(chunk));
    // No `end` of the client goes on: the Docker CLI on Windows cannot send it (CloseWrite needs a message-mode pipe).
    upstream.on('data', (chunk: Buffer) => client.write(chunk));
    upstream.on('end', () => client.end());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(listenPath, resolve));
  return {
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

describe('the build in the build container through the Docker pipe of the extension', () => {
  const { run, env, cli, log } = dockerTestContext('buildPipe');
  const runner = new NodeProcessRunner();
  const closes: Array<() => void> = [];
  const tag = `devspaces-test-pipe-build:${run.runId}`;

  afterAll(() => {
    for (const close of closes.splice(0).reverse()) close();
    removeRunObjects(cli, run.runId);
    expect(cli.image(tag)).toBeUndefined();
  });

  it(
    'ends, also when the Docker CLI cannot end its input (the Docker CLI on Windows)',
    async () => {
      const folder = fs.mkdtempSync(path.join(run.runDir, 'build-pipe-'));
      const address = dockerPipeAddress(crypto.randomBytes(8).toString('hex'), 'linux', folder);
      // Each connection of the pipe: its own `docker system dial-stdio`, as the pipe of the VM of Devspaces does.
      const dial = processDockerDial(() => runner.startBytes(run.dockerPath, ['system', 'dial-stdio'], { env }), log, 'the test engine');
      const pipe = await DockerPipe.listen({ address, connect: dial, requests: extensionPipeRule(() => false), endTarInput: true, logger: log, name: 'the extension on the test engine' });
      closes.push(() => pipe.close());
      const front = path.join(folder, 'front.sock');
      const shim = await withoutHalfClose(front, address.path);
      closes.push(() => shim.close());

      const context = path.join(folder, 'context');
      fs.mkdirSync(context);
      const dockerfile = path.join(context, 'Dockerfile');
      fs.writeFileSync(dockerfile, [`FROM ${TEST_BASE_IMAGE}`, `LABEL ${TEST_RUN_LABEL}=${run.runId}`, ''].join('\n'));
      const output: string[] = [];
      const docker = new BootstrapDocker(runner, run.dockerPath, { ...env, DOCKER_HOST: `unix://${front}` }, log);
      const id = await docker.buildImage({
        tag,
        dockerfile,
        context,
        labels: { [TEST_RUN_LABEL]: run.runId },
        onOutput: (text) => output.push(text),
      });
      expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(cli.image(tag)).toBeDefined();
      // The build ran in the build container (not with `docker build`), and read its whole context.
      const text = output.join('');
      expect(text).toContain('load remote build context');
      expect(text).not.toContain('CANCELED');
      expect(log.tail(400)).toMatch(/Building image devspaces-test-pipe-build:\S+ in the container devspaces-build-[0-9a-f]{16} with buildx/);
      expect(log.tail(400)).toMatch(/The Docker pipe of the extension on the test engine ended the input of an attach after its tar archive of \d+ bytes\./);
    },
    BUILD_TIMEOUT_MS + 30_000,
  );
});
