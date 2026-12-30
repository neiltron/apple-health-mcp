import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

type Stdio = Pick<EventEmitter, 'on' | 'off'> & { stdin: Readable; stdout: Writable };

// A final write callback runs behind all queued replies, even those for which
// write() returned true. A disconnected reader may never emit drain.
async function flush(output: Writable): Promise<void> {
  if (output.destroyed || output.errored || !output.writableLength) return;
  await new Promise<void>(resolve => {
    const done = () => {
      output.off('error', done);
      output.off('close', done);
      resolve();
    };
    output.once('error', done);
    output.once('close', done);
    output.write('', error => {
      if (!error) done(); // on failure wait for the stream's error event
    });
  });
}

export async function runStdio(
  server: Server,
  runSession: (connect: () => Promise<void>) => Promise<void>,
  io: Stdio = process
): Promise<void> {
  const { stdin, stdout } = io;
  const { promise: stopped, resolve } = Promise.withResolvers<void>();
  let stopping = false;
  let failed = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // This executable owns stdin. Pausing is not enough to release an open
    // pipe after the SDK has removed its data listener on a framing error.
    stdin.destroy();
    resolve();
  };
  const fail = () => {
    failed = true;
    stop();
  };
  function restoreSignals() {
    io.off('SIGINT', interrupt);
    io.off('SIGTERM', interrupt);
  }
  function interrupt() {
    // Even after EOF, the first signal is graceful. A second can terminate
    // a process stuck flushing to a connected client that stopped reading.
    restoreSignals();
    stop();
  }
  // A spontaneous SDK close is fatal. Ordinary parse errors don't close it.
  server.onclose = fail;
  stdin.on('end', stop);
  stdin.on('close', stop);
  stdin.on('error', fail);
  stdout.on('error', fail);
  stdout.on('close', fail);
  io.on('SIGINT', interrupt);
  io.on('SIGTERM', interrupt);

  try {
    await runSession(async () => {
      if (stopping || stdin.destroyed || stdin.readableEnded) return;
      await server.connect(new StdioServerTransport(stdin, stdout));
      await stopped;
      // Let the SDK dispatch already-read messages before session teardown.
      await setImmediate();
    });
  } finally {
    stop();
    try {
      // Session operations have settled, but the SDK still validates results
      // and dispatches success/error replies in microtasks. close() aborts them.
      await setImmediate();
      await flush(stdout);
    } finally {
      server.onclose = undefined;
      stdin.off('end', stop);
      stdin.off('close', stop);
      stdin.off('error', fail);
      stdout.off('error', fail);
      stdout.off('close', fail);
      restoreSignals();
      await server.close();
    }
  }
  if (failed) throw new Error('MCP stdio transport failed');
}
