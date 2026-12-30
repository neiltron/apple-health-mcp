import { expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { runStdio } from './stdio';

function request(id: number) {
  return JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'test' } }) + '\n';
}

test('a stop during startup prevents connecting to already buffered input', async () => {
  const server = new Server({ name: 'test', version: '1' });
  const connectSpy = spyOn(server, 'connect');
  const io = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const startup = Promise.withResolvers<void>();
  const finished = runStdio(server, async connect => {
    await startup.promise;
    await connect();
  }, io);
  io.stdin.write(request(1));
  io.emit('SIGINT');
  expect(io.listenerCount('SIGINT')).toBe(0);
  expect(io.listenerCount('SIGTERM')).toBe(0);
  startup.resolve();
  await finished;
  expect(connectSpy).not.toHaveBeenCalled();
  expect(io.stdin.destroyed).toBe(true);
  expect(io.listenerCount('SIGINT')).toBe(0);
  expect(io.listenerCount('SIGTERM')).toBe(0);
  expect(io.stdout.listenerCount('error')).toBe(0);
});

for (const reader of ['slow', 'disconnected']) {
  test(`SIGTERM with accepted requests, immediate cleanup and a ${reader} reader`, async () => {
    const server = new Server({ name: 'test', version: '1' }, { capabilities: { tools: {} } });
    const accepted = Promise.withResolvers<void>();
    const work = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const replies: string[] = [];
    let started = 0;
    server.setRequestHandler(CallToolRequestSchema, async (_, { requestId }) => {
      if (++started === 2) accepted.resolve();
      await work.promise;
      if (requestId === 2) throw new Error('test failure');
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const stdout = new Writable({
      highWaterMark: 1,
      write(chunk, _, done) {
        writing.resolve();
        resume.promise.then(() => {
          replies.push(String(chunk));
          done();
        });
      }
    });
    const io = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout });
    const finished = runStdio(server, async connect => {
      await connect();
      // No native DB close callback to give SDK reply dispatch an extra turn.
      work.resolve();
    }, io);
    io.stdin.write(request(1) + request(2));
    await accepted.promise;
    io.emit('SIGTERM');
    expect(io.listenerCount('SIGINT')).toBe(0);
    expect(io.listenerCount('SIGTERM')).toBe(0);
    await Promise.race([writing.promise, finished]);
    await setImmediate();
    expect(server.transport).toBeDefined();
    if (reader === 'disconnected') {
      stdout.destroy(new Error('EPIPE'));
      await expect(finished).rejects.toThrow('transport failed');
    } else {
      resume.resolve();
      await finished;
      const lines = replies.join('').trim().split('\n').map(line => JSON.parse(line));
      expect(lines).toHaveLength(2);
      expect(lines.find(line => line.id === 1).result.content[0].text).toBe('ok');
      expect(lines.find(line => line.id === 2).error.message).toContain('test failure');
    }
    expect(server.transport).toBeUndefined();
  });
}
